import { chmodSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { KeyValueStore } from "@colibri-social/sdk";
import { FileStore } from "@colibri-social/sdk/file-store";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  type CoordinatorStore,
  type EscalationRecord,
  EscalationRecordSchema,
  type InboundResponseRecord,
  InboundResponseRecordSchema,
  type ListResponsesFilter,
  type ReplyAliasRecord,
  ReplyAliasRecordSchema,
  type StatusAnchorRecord,
  StatusAnchorRecordSchema,
  type ThreadBinding,
} from "../core/index.js";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;
type Row = Record<string, unknown>;

/** The SDK keeps ATProto session tokens under these keys. */
const SESSION_KEY_PREFIX = "colibri.session.v1:";
/** And how far it has received each channel under these. */
const CATCH_UP_KEY_PREFIX = "colibri.catchup.v1:";

/** Append only: BB refuses changed or reordered statements. */
export const MIGRATIONS = [
  `CREATE TABLE sdk_kv (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE project_bindings (
    project_id TEXT PRIMARY KEY,
    channel_ref TEXT NOT NULL,
    channel_name TEXT NOT NULL,
    escalation_users_json TEXT NOT NULL,
    escalation_roles_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE status_anchors (
    anchor_rkey TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL,
    channel_ref TEXT NOT NULL,
    channel_name TEXT NOT NULL,
    thread_space_ref TEXT,
    thread_title TEXT,
    last_thread_placement TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE INDEX status_anchors_scope ON status_anchors (scope_key, created_at)`,
  `CREATE INDEX status_anchors_thread ON status_anchors (thread_space_ref)`,
  `CREATE INDEX status_anchors_updated ON status_anchors (updated_at)`,
  `CREATE TABLE escalations (
    escalation_rkey TEXT PRIMARY KEY,
    scope_key TEXT NOT NULL,
    channel_ref TEXT NOT NULL,
    channel_name TEXT NOT NULL,
    project_channel_ref TEXT,
    project_channel_name TEXT,
    thread_space_ref TEXT,
    last_thread_placement TEXT,
    kind TEXT NOT NULL,
    interaction_id TEXT,
    status TEXT NOT NULL,
    tagged_dids_json TEXT NOT NULL,
    metadata_json TEXT,
    created_at INTEGER NOT NULL,
    resolved_at INTEGER
  )`,
  `CREATE INDEX escalations_scope ON escalations (scope_key)`,
  `CREATE INDEX escalations_thread ON escalations (thread_space_ref)`,
  `CREATE INDEX escalations_open ON escalations (status, interaction_id)`,
  `CREATE TABLE reply_aliases (
    reply_rkey TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL,
    target_rkey TEXT NOT NULL,
    channel_ref TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE processed_replies (
    reply_key TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `ALTER TABLE project_bindings ADD COLUMN escalate_channel_ref TEXT`,
  `ALTER TABLE project_bindings ADD COLUMN escalate_channel_name TEXT`,
  `CREATE TABLE inbound_responses (
    uri TEXT PRIMARY KEY,
    response_id TEXT NOT NULL,
    rkey TEXT NOT NULL,
    scope_key TEXT NOT NULL,
    channel_ref TEXT NOT NULL,
    channel_name TEXT NOT NULL,
    in_thread INTEGER NOT NULL,
    author_did TEXT NOT NULL,
    author_handle TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    received_at INTEGER NOT NULL,
    target_kind TEXT NOT NULL,
    target_rkey TEXT NOT NULL,
    parent_rkey TEXT,
    attachment_count INTEGER NOT NULL
  )`,
  `CREATE INDEX inbound_responses_scope ON inbound_responses (scope_key, received_at, rkey)`,
  `CREATE INDEX inbound_responses_msg ON inbound_responses (channel_ref, author_did, rkey)`,
];

export interface ProjectBinding {
  projectId: string;
  /** Where updates go. Empty, like the name, when only something else was bound. */
  channelRef: string;
  channelName: string;
  escalateChannelRef: string | null;
  escalateChannelName: string | null;
  escalationUsers: string[];
  escalationRoles: string[];
  updatedAt: number;
}

/** Everything the plugin keeps. All methods are synchronous. */
export class BbStorage {
  readonly coordinator: SqliteCoordinatorStore;
  readonly #db: Database;
  readonly #sessionFile: string;
  /** Counts sign-outs, so stores from before the last one can tell. */
  #signOuts = 0;

  constructor(bb: Pick<BbPluginApi, "storage">, now: () => number = Date.now) {
    this.#db = bb.storage.database();
    bb.storage.migrate(this.#db, MIGRATIONS);
    this.coordinator = new SqliteCoordinatorStore(this.#db, now);

    // BB deletes this directory on uninstall but keeps data.db, so tokens only go here.
    const directory = bb.storage.experimental_directory();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    this.#sessionFile = join(directory, "session.json");
    if (existsSync(this.#sessionFile)) chmodSync(this.#sessionFile, 0o600);
  }

  /**
   * A store for one Colibri connection: session tokens go to a private file and
   * everything else to the database. Ask for a new one for each connection, since
   * the one before may have refreshed the tokens. After `clearSessionKeys`, stores handed out
   * earlier can no longer read or write sessions, so a connection that is still
   * closing can't bring its tokens back.
   *
   * The SDK moves a catch-up cursor when it receives a message, which is before the
   * agent has it. While `holdCursors` returns true, the saved one stays back, so the
   * message comes again after a restart. Replies that did get through are recognized
   * and skipped.
   */
  sdkStore({ holdCursors = () => false }: { holdCursors?: () => boolean } = {}): KeyValueStore {
    const sessions = new FileStore(this.#sessionFile);
    const signOuts = this.#signOuts;
    const kv = this.#sdkKv();
    const storeFor = (key: string): KeyValueStore | undefined => {
      if (!key.startsWith(SESSION_KEY_PREFIX)) return kv;
      return signOuts === this.#signOuts ? sessions : undefined;
    };
    return {
      get: (key) => storeFor(key)?.get(key),
      set: (key, value) => {
        if (key.startsWith(CATCH_UP_KEY_PREFIX) && holdCursors()) return;
        return storeFor(key)?.set(key, value);
      },
      delete: (key) => storeFor(key)?.delete(key),
    };
  }

  /** Signs out: the next connection has to use the password. */
  clearSessionKeys(): void {
    this.#signOuts++;
    rmSync(this.#sessionFile, { force: true });
  }

  listProjectBindings(): ProjectBinding[] {
    const rows = this.#db.prepare("SELECT * FROM project_bindings ORDER BY project_id").all();
    return (rows as Row[]).map((row) => ({
      projectId: String(row.project_id),
      channelRef: String(row.channel_ref),
      channelName: String(row.channel_name),
      escalateChannelRef: textOrNull(row.escalate_channel_ref),
      escalateChannelName: textOrNull(row.escalate_channel_name),
      escalationUsers: JSON.parse(String(row.escalation_users_json)) as string[],
      escalationRoles: JSON.parse(String(row.escalation_roles_json)) as string[],
      updatedAt: Number(row.updated_at),
    }));
  }

  upsertProjectBinding(binding: ProjectBinding): void {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO project_bindings
          (project_id, channel_ref, channel_name, escalate_channel_ref, escalate_channel_name,
           escalation_users_json, escalation_roles_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        binding.projectId,
        binding.channelRef,
        binding.channelName,
        binding.escalateChannelRef,
        binding.escalateChannelName,
        JSON.stringify(binding.escalationUsers),
        JSON.stringify(binding.escalationRoles),
        binding.updatedAt,
      );
  }

  #sdkKv(): KeyValueStore {
    const get = this.#db.prepare("SELECT value FROM sdk_kv WHERE key = ?");
    const set = this.#db.prepare("INSERT OR REPLACE INTO sdk_kv (key, value) VALUES (?, ?)");
    const remove = this.#db.prepare("DELETE FROM sdk_kv WHERE key = ?");
    return {
      get: (key) => (get.get(key) as { value: string } | undefined)?.value,
      set: (key, value) => void set.run(key, value),
      delete: (key) => void remove.run(key),
    };
  }
}

/** Matches `InMemoryCoordinatorStore`, but survives restarts. */
export class SqliteCoordinatorStore implements CoordinatorStore {
  readonly #db: Database;
  readonly #now: () => number;

  constructor(db: Database, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /**
   * Forgets replies that were claimed but never delivered, so they are delivered
   * again. Only call this while no coordinator is running. Opening the store is too
   * early: BB loads a new version of the plugin while the old one still delivers.
   */
  dropUndeliveredClaims(): void {
    this.#run("DELETE FROM processed_replies WHERE status = 'claimed'");
  }

  /** Whether a thread has ever posted a status update or an escalation. */
  hasActivity(scopeKey: string): boolean {
    return (
      this.#get(
        `SELECT 1 FROM status_anchors WHERE scope_key = @scopeKey
         UNION ALL SELECT 1 FROM escalations WHERE scope_key = @scopeKey LIMIT 1`,
        { scopeKey },
      ) !== undefined
    );
  }

  saveAnchor(anchor: StatusAnchorRecord): void {
    this.#save("status_anchors", StatusAnchorRecordSchema.parse(anchor));
  }

  getAnchor(anchorRkey: string): StatusAnchorRecord | null {
    return this.#anchor("anchor_rkey = @anchorRkey", { anchorRkey });
  }

  getLatestAnchorForScope(scopeKey: string): StatusAnchorRecord | null {
    return this.#anchor("scope_key = @scopeKey ORDER BY created_at DESC, anchor_rkey DESC", {
      scopeKey,
    });
  }

  findAnchorByThread(threadSpaceRef: string): StatusAnchorRecord | null {
    return this.#anchor("thread_space_ref = @threadSpaceRef", { threadSpaceRef });
  }

  listOpenAnchorsWithThreads(updatedSince: number): StatusAnchorRecord[] {
    return this.#anchors("thread_space_ref IS NOT NULL AND updated_at >= @updatedSince", {
      updatedSince,
    });
  }

  listAnchorsWithoutThreads(updatedSince: number): StatusAnchorRecord[] {
    return this.#anchors("thread_space_ref IS NULL AND updated_at >= @updatedSince", {
      updatedSince,
    });
  }

  bindAnchorThread(anchorRkey: string, thread: ThreadBinding | null, at: number): void {
    this.#run(
      `UPDATE status_anchors SET thread_space_ref = @space, thread_title = coalesce(@title, thread_title),
        last_thread_placement = NULL, updated_at = @at WHERE anchor_rkey = @anchorRkey`,
      { anchorRkey, space: thread?.space ?? null, title: thread?.title ?? null, at },
    );
  }

  updateAnchorThreadCursor(anchorRkey: string, placement: string, at: number): void {
    this.#run(
      `UPDATE status_anchors SET last_thread_placement = @placement, updated_at = @at
       WHERE anchor_rkey = @anchorRkey`,
      { anchorRkey, placement, at },
    );
  }

  saveEscalation(escalation: EscalationRecord): void {
    const { taggedDids, ...rest } = EscalationRecordSchema.parse(escalation);
    this.#save("escalations", { ...rest, taggedDidsJson: JSON.stringify(taggedDids) });
  }

  getEscalation(escalationRkey: string): EscalationRecord | null {
    return this.#escalation("escalation_rkey = @escalationRkey", { escalationRkey });
  }

  getOpenEscalationByInteraction(interactionId: string): EscalationRecord | null {
    return this.#escalation("status = 'open' AND interaction_id = @interactionId", {
      interactionId,
    });
  }

  findEscalationByThread(threadSpaceRef: string): EscalationRecord | null {
    return this.#escalation("thread_space_ref = @threadSpaceRef", { threadSpaceRef });
  }

  listOpenEscalations(): EscalationRecord[] {
    return this.#all("SELECT * FROM escalations WHERE status = 'open' ORDER BY created_at").map(
      toEscalation,
    );
  }

  bindEscalationThread(escalationRkey: string, threadSpaceRef: string | null): void {
    this.#run(
      `UPDATE escalations SET thread_space_ref = @threadSpaceRef, last_thread_placement = NULL
       WHERE escalation_rkey = @escalationRkey`,
      { escalationRkey, threadSpaceRef },
    );
  }

  updateEscalationThreadCursor(escalationRkey: string, placement: string): void {
    this.#run(
      "UPDATE escalations SET last_thread_placement = @placement WHERE escalation_rkey = @escalationRkey",
      { escalationRkey, placement },
    );
  }

  resolveEscalation(escalationRkey: string, resolvedAt: number): boolean {
    return (
      this.#run(
        `UPDATE escalations SET status = 'resolved', resolved_at = @resolvedAt
         WHERE escalation_rkey = @escalationRkey AND status = 'open'`,
        { escalationRkey, resolvedAt },
      ) === 1
    );
  }

  saveReplyAlias(alias: ReplyAliasRecord): void {
    this.#save("reply_aliases", ReplyAliasRecordSchema.parse(alias));
  }

  getReplyAlias(replyRkey: string): ReplyAliasRecord | null {
    const row = this.#get("SELECT * FROM reply_aliases WHERE reply_rkey = @replyRkey", {
      replyRkey,
    });
    return row ? ReplyAliasRecordSchema.parse(toCamelCase(row)) : null;
  }

  saveResponse(response: InboundResponseRecord): void {
    const { inThread, ...rest } = InboundResponseRecordSchema.parse(response);
    this.#save("inbound_responses", { ...rest, inThread: inThread ? 1 : 0 });
  }

  deleteResponse(uri: string): void {
    this.#run("DELETE FROM inbound_responses WHERE uri = @uri", { uri });
  }

  getResponse(scopeKey: string, id: string): InboundResponseRecord | null {
    const find = (column: "response_id" | "uri" | "rkey") =>
      this.#responses(`scope_key = @scopeKey AND ${column} = @id LIMIT 2`, { scopeKey, id });
    const [exact] = [...find("response_id"), ...find("uri")];
    if (exact) return exact;

    const sharing = find("rkey");
    if (sharing.length > 1) {
      throw new Error(
        `Multiple responses share key "${id}"; use the full response ID from kinglet_list_responses.`,
      );
    }
    return sharing[0] ?? null;
  }

  findResponseByMessage(
    channelRef: string,
    authorDid: string,
    rkey: string,
  ): InboundResponseRecord | null {
    const where = "channel_ref = @channelRef AND author_did = @authorDid AND rkey = @rkey LIMIT 1";
    return this.#responses(where, { channelRef, authorDid, rkey })[0] ?? null;
  }

  listResponses(
    scopeKey: string,
    { targetRkey, limit }: ListResponsesFilter = {},
  ): InboundResponseRecord[] {
    return this.#responses(
      `scope_key = @scopeKey AND (@targetRkey IS NULL OR target_rkey = @targetRkey)
       ORDER BY received_at DESC, rkey DESC LIMIT @limit`,
      { scopeKey, targetRkey: targetRkey ?? null, limit: limit ?? -1 },
    ).reverse();
  }

  claimReply(replyKey: string): boolean {
    return (
      this.#run("INSERT OR IGNORE INTO processed_replies VALUES (@replyKey, 'claimed', @at)", {
        replyKey,
        at: this.#now(),
      }) === 1
    );
  }

  markReplyDelivered(replyKey: string): void {
    this.#run("INSERT OR REPLACE INTO processed_replies VALUES (@replyKey, 'delivered', @at)", {
      replyKey,
      at: this.#now(),
    });
  }

  releaseReplyClaim(replyKey: string): void {
    this.#run("DELETE FROM processed_replies WHERE reply_key = @replyKey AND status = 'claimed'", {
      replyKey,
    });
  }

  #anchor(where: string, params: Row): StatusAnchorRecord | null {
    return this.#anchors(`${where} LIMIT 1`, params)[0] ?? null;
  }

  #anchors(where: string, params: Row): StatusAnchorRecord[] {
    return this.#all(`SELECT * FROM status_anchors WHERE ${where}`, params).map((row) =>
      StatusAnchorRecordSchema.parse(toCamelCase(row)),
    );
  }

  #responses(where: string, params: Row): InboundResponseRecord[] {
    return this.#all(`SELECT * FROM inbound_responses WHERE ${where}`, params).map((row) => {
      const { inThread, ...rest } = toCamelCase(row);
      return InboundResponseRecordSchema.parse({ ...rest, inThread: inThread === 1 });
    });
  }

  #escalation(where: string, params: Row): EscalationRecord | null {
    const row = this.#get(`SELECT * FROM escalations WHERE ${where} LIMIT 1`, params);
    return row ? toEscalation(row) : null;
  }

  /** Writes a record whose fields are the table's columns in camel case. */
  #save(table: string, record: Row): void {
    const fields = Object.keys(record);
    this.#run(
      `INSERT OR REPLACE INTO ${table} (${fields.map(toSnakeCase).join(", ")})
       VALUES (${fields.map((field) => `@${field}`).join(", ")})`,
      record,
    );
  }

  #run(sql: string, params: Row = {}): number {
    return this.#db.prepare(sql).run(params).changes;
  }

  #get(sql: string, params: Row = {}): Row | undefined {
    return this.#db.prepare(sql).get(params) as Row | undefined;
  }

  #all(sql: string, params: Row = {}): Row[] {
    return this.#db.prepare(sql).all(params) as Row[];
  }
}

const textOrNull = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

const toSnakeCase = (field: string): string =>
  field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

const toCamelCase = (row: Row): Row =>
  Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()),
      value,
    ]),
  );

function toEscalation(row: Row): EscalationRecord {
  const { taggedDidsJson, ...rest } = toCamelCase(row);
  return EscalationRecordSchema.parse({ ...rest, taggedDids: JSON.parse(String(taggedDidsJson)) });
}
