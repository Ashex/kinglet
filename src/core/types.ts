import { type Facet, canonicalSpaceUri, parseSpace } from "@colibri-social/lib";
import { z } from "zod";

const DID_PATTERN = /^did:[a-z]+:[a-zA-Z0-9._:%-]+$/u;

export const DidSchema = z.string().regex(DID_PATTERN, "expected a DID such as did:plc:abc123");
export type Did = z.infer<typeof DidSchema>;

export const isDid = (value: string): boolean => DID_PATTERN.test(value);

/** A channel or thread, as `at:space/<did>/<type>/<key>`. Legacy spellings are canonicalized. */
export const SpaceRefSchema = z
  .string()
  .refine((value) => {
    const parsed = parseSpace(value);
    return parsed !== undefined && isDid(parsed.authority);
  }, "expected an at:space/... reference")
  .transform(canonicalSpaceUri);
export type SpaceRef = z.infer<typeof SpaceRefSchema>;

const RecordKeySchema = z.string().min(1);
const TimestampSchema = z.number().int().nonnegative();

export const StatusAnchorRecordSchema = z.strictObject({
  anchorRkey: RecordKeySchema,
  scopeKey: z.string().min(1),
  channelRef: SpaceRefSchema,
  channelName: z.string(),
  threadSpaceRef: SpaceRefSchema.nullable(),
  /** Name of the bound thread, or the one to give a thread that the bot opens. */
  threadTitle: z.string().nullable(),
  lastThreadPlacement: z.string().nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type StatusAnchorRecord = z.infer<typeof StatusAnchorRecordSchema>;

export const EscalationKindSchema = z.enum([
  "agent_escalation",
  "bb_approval",
  "bb_user_question",
  "bb_ui_only",
  "omp_approval",
  "omp_plan_review",
  "omp_ui_only",
]);
export type EscalationKind = z.infer<typeof EscalationKindSchema>;

export const EscalationRecordSchema = z.strictObject({
  escalationRkey: RecordKeySchema,
  scopeKey: z.string().min(1),
  channelRef: SpaceRefSchema,
  channelName: z.string(),
  projectChannelRef: SpaceRefSchema.nullable(),
  projectChannelName: z.string().nullable(),
  threadSpaceRef: SpaceRefSchema.nullable(),
  lastThreadPlacement: z.string().nullable(),
  kind: EscalationKindSchema,
  interactionId: z.string().min(1).nullable(),
  status: z.enum(["open", "resolved"]),
  taggedDids: z.array(DidSchema),
  metadataJson: z.string().nullable(),
  createdAt: TimestampSchema,
  resolvedAt: TimestampSchema.nullable(),
});
export type EscalationRecord = z.infer<typeof EscalationRecordSchema>;

export const ReplyAliasRecordSchema = z.strictObject({
  replyRkey: RecordKeySchema,
  targetKind: z.enum(["escalation", "anchor"]),
  targetRkey: RecordKeySchema,
  channelRef: SpaceRefSchema,
  createdAt: TimestampSchema,
});
export type ReplyAliasRecord = z.infer<typeof ReplyAliasRecordSchema>;

/** A reply from an allowed responder that was delivered to an agent. */
export const InboundResponseRecordSchema = z.strictObject({
  /** The message's record key, with a suffix if another author's message in the scope has it. */
  responseId: z.string().min(1),
  uri: z.string().min(1),
  rkey: RecordKeySchema,
  scopeKey: z.string().min(1),
  /** The channel or thread the message is in. */
  channelRef: SpaceRefSchema,
  channelName: z.string(),
  inThread: z.boolean(),
  authorDid: DidSchema,
  authorHandle: z.string(),
  text: z.string(),
  createdAt: z.string(),
  receivedAt: TimestampSchema,
  targetKind: z.enum(["escalation", "update"]),
  /** The escalation or update it answers, however indirectly. */
  targetRkey: RecordKeySchema,
  parentRkey: RecordKeySchema.nullable(),
  attachmentCount: z.number().int().nonnegative(),
});
export type InboundResponseRecord = z.infer<typeof InboundResponseRecordSchema>;

export type MatchVia = "direct_reply" | "thread" | "alias_reply";

interface MatchDetails {
  via: MatchVia;
  displayLocation: string;
  /** Set on replies meant for the agent, not on answers to host prompts. */
  responseId?: string;
}

export type InboundMatch =
  | ({ kind: "escalation"; escalation: EscalationRecord } & MatchDetails)
  | ({ kind: "status"; anchor: StatusAnchorRecord } & MatchDetails);

export interface CoreLogger {
  debug(message: string, fields?: Record<string, unknown>): void;
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
  error(message: string, fields?: Record<string, unknown>): void;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * Coordinator state. Methods are synchronous so `claimReply` can be atomic on
 * both SQLite and in-memory backends.
 */
export interface CoordinatorStore {
  saveAnchor(anchor: StatusAnchorRecord): void;
  getAnchor(anchorRkey: string): StatusAnchorRecord | null;
  getLatestAnchorForScope(scopeKey: string): StatusAnchorRecord | null;
  findAnchorByThread(threadSpaceRef: string): StatusAnchorRecord | null;
  /** Anchors with a thread that were touched at or after `updatedSince`. */
  listOpenAnchorsWithThreads(updatedSince: number): StatusAnchorRecord[];
  /** Anchors without a thread that were touched at or after `updatedSince`. */
  listAnchorsWithoutThreads(updatedSince: number): StatusAnchorRecord[];
  /** Binds a thread and clears the cursor. `null` unbinds a deleted thread. */
  bindAnchorThread(anchorRkey: string, thread: ThreadBinding | null, at: number): void;
  updateAnchorThreadCursor(anchorRkey: string, placement: string, at: number): void;

  saveEscalation(escalation: EscalationRecord): void;
  getEscalation(escalationRkey: string): EscalationRecord | null;
  getOpenEscalationByInteraction(interactionId: string): EscalationRecord | null;
  findEscalationByThread(threadSpaceRef: string): EscalationRecord | null;
  listOpenEscalations(): EscalationRecord[];
  /** Binds a thread and clears the cursor. `null` unbinds a deleted thread. */
  bindEscalationThread(escalationRkey: string, threadSpaceRef: string | null): void;
  updateEscalationThreadCursor(escalationRkey: string, placement: string): void;
  /** Returns `false` when the escalation is unknown or already resolved. */
  resolveEscalation(escalationRkey: string, resolvedAt: number): boolean;

  saveReplyAlias(alias: ReplyAliasRecord): void;
  getReplyAlias(replyRkey: string): ReplyAliasRecord | null;

  /** Stores a response, replacing the one with the same `uri`. */
  saveResponse(response: InboundResponseRecord): void;
  /** Removes a response. Does nothing when no response has the `uri`. */
  deleteResponse(uri: string): void;
  /**
   * Finds a scope's response by response ID, then URI, then record key. Throws
   * when a record key belongs to several responses.
   */
  getResponse(scopeKey: string, id: string): InboundResponseRecord | null;
  /** Finds the response a message was stored as, in any scope. */
  findResponseByMessage(
    channelRef: string,
    authorDid: string,
    rkey: string,
  ): InboundResponseRecord | null;
  /** The latest `limit` responses of a scope, oldest first. */
  listResponses(scopeKey: string, options?: ListResponsesFilter): InboundResponseRecord[];

  /**
   * Atomically claims a reply. Returns `false` when it is already claimed or
   * delivered. A persistent store must drop claims that were never marked
   * delivered before a new coordinator uses it, or a crash mid-delivery loses
   * the reply.
   */
  claimReply(replyKey: string): boolean;
  markReplyDelivered(replyKey: string): void;
  /** Frees an undelivered claim. Delivered replies stay claimed. */
  releaseReplyClaim(replyKey: string): void;
}

export interface ListResponsesFilter {
  targetRkey?: string;
  limit?: number;
}

export interface ThreadBinding {
  space: string;
  title: string;
}

const newestFirst = (a: StatusAnchorRecord, b: StatusAnchorRecord): number =>
  b.createdAt - a.createdAt || (a.anchorRkey < b.anchorRkey ? 1 : -1);

const oldestFirst = (a: InboundResponseRecord, b: InboundResponseRecord): number =>
  a.receivedAt - b.receivedAt || (a.rkey < b.rkey ? -1 : a.rkey > b.rkey ? 1 : 0);

/** Reference store, also used by sessions that must not persist anything. */
export class InMemoryCoordinatorStore implements CoordinatorStore {
  readonly #anchors = new Map<string, StatusAnchorRecord>();
  readonly #escalations = new Map<string, EscalationRecord>();
  readonly #aliases = new Map<string, ReplyAliasRecord>();
  /** By URI. */
  readonly #responses = new Map<string, InboundResponseRecord>();
  readonly #replies = new Map<string, "claimed" | "delivered">();

  saveAnchor(anchor: StatusAnchorRecord): void {
    this.#anchors.set(anchor.anchorRkey, StatusAnchorRecordSchema.parse(anchor));
  }

  getAnchor(anchorRkey: string): StatusAnchorRecord | null {
    return copy(this.#anchors.get(anchorRkey));
  }

  getLatestAnchorForScope(scopeKey: string): StatusAnchorRecord | null {
    const inScope = [...this.#anchors.values()].filter((anchor) => anchor.scopeKey === scopeKey);
    return copy(inScope.sort(newestFirst)[0]);
  }

  findAnchorByThread(threadSpaceRef: string): StatusAnchorRecord | null {
    return copy(find(this.#anchors, (anchor) => anchor.threadSpaceRef === threadSpaceRef));
  }

  listOpenAnchorsWithThreads(updatedSince: number): StatusAnchorRecord[] {
    return this.#listAnchors(updatedSince, true);
  }

  listAnchorsWithoutThreads(updatedSince: number): StatusAnchorRecord[] {
    return this.#listAnchors(updatedSince, false);
  }

  bindAnchorThread(anchorRkey: string, thread: ThreadBinding | null, at: number): void {
    this.#patchAnchor(anchorRkey, {
      threadSpaceRef: thread?.space ?? null,
      ...(thread ? { threadTitle: thread.title } : {}),
      lastThreadPlacement: null,
      updatedAt: at,
    });
  }

  updateAnchorThreadCursor(anchorRkey: string, placement: string, at: number): void {
    this.#patchAnchor(anchorRkey, { lastThreadPlacement: placement, updatedAt: at });
  }

  saveEscalation(escalation: EscalationRecord): void {
    this.#escalations.set(escalation.escalationRkey, EscalationRecordSchema.parse(escalation));
  }

  getEscalation(escalationRkey: string): EscalationRecord | null {
    return copy(this.#escalations.get(escalationRkey));
  }

  getOpenEscalationByInteraction(interactionId: string): EscalationRecord | null {
    return copy(
      find(
        this.#escalations,
        (entry) => entry.status === "open" && entry.interactionId === interactionId,
      ),
    );
  }

  findEscalationByThread(threadSpaceRef: string): EscalationRecord | null {
    return copy(find(this.#escalations, (entry) => entry.threadSpaceRef === threadSpaceRef));
  }

  listOpenEscalations(): EscalationRecord[] {
    return [...this.#escalations.values()]
      .filter((entry) => entry.status === "open")
      .map((entry) => structuredClone(entry));
  }

  bindEscalationThread(escalationRkey: string, threadSpaceRef: string | null): void {
    this.#patchEscalation(escalationRkey, { threadSpaceRef, lastThreadPlacement: null });
  }

  updateEscalationThreadCursor(escalationRkey: string, placement: string): void {
    this.#patchEscalation(escalationRkey, { lastThreadPlacement: placement });
  }

  resolveEscalation(escalationRkey: string, resolvedAt: number): boolean {
    if (this.#escalations.get(escalationRkey)?.status !== "open") return false;
    this.#patchEscalation(escalationRkey, { status: "resolved", resolvedAt });
    return true;
  }

  saveReplyAlias(alias: ReplyAliasRecord): void {
    this.#aliases.set(alias.replyRkey, ReplyAliasRecordSchema.parse(alias));
  }

  getReplyAlias(replyRkey: string): ReplyAliasRecord | null {
    return copy(this.#aliases.get(replyRkey));
  }

  saveResponse(response: InboundResponseRecord): void {
    this.#responses.set(response.uri, InboundResponseRecordSchema.parse(response));
  }

  deleteResponse(uri: string): void {
    this.#responses.delete(uri);
  }

  getResponse(scopeKey: string, id: string): InboundResponseRecord | null {
    const inScope = [...this.#responses.values()].filter((entry) => entry.scopeKey === scopeKey);
    const exact =
      inScope.find((entry) => entry.responseId === id) ?? inScope.find((entry) => entry.uri === id);
    if (exact) return copy(exact);

    const sharing = inScope.filter((entry) => entry.rkey === id);
    if (sharing.length > 1) {
      throw new Error(
        `Multiple responses share key "${id}"; use the full response ID from kinglet_list_responses.`,
      );
    }
    return copy(sharing[0]);
  }

  findResponseByMessage(
    channelRef: string,
    authorDid: string,
    rkey: string,
  ): InboundResponseRecord | null {
    return copy(
      find(
        this.#responses,
        (entry) =>
          entry.rkey === rkey && entry.authorDid === authorDid && entry.channelRef === channelRef,
      ),
    );
  }

  listResponses(scopeKey: string, options: ListResponsesFilter = {}): InboundResponseRecord[] {
    const { targetRkey, limit } = options;
    const found = [...this.#responses.values()]
      .filter((entry) => entry.scopeKey === scopeKey)
      .filter((entry) => targetRkey === undefined || entry.targetRkey === targetRkey)
      .sort(oldestFirst);
    const latest = limit === undefined ? found : found.slice(Math.max(0, found.length - limit));
    return latest.map((entry) => structuredClone(entry));
  }

  claimReply(replyKey: string): boolean {
    if (this.#replies.has(replyKey)) return false;
    this.#replies.set(replyKey, "claimed");
    return true;
  }

  markReplyDelivered(replyKey: string): void {
    this.#replies.set(replyKey, "delivered");
  }

  releaseReplyClaim(replyKey: string): void {
    if (this.#replies.get(replyKey) === "claimed") this.#replies.delete(replyKey);
  }

  #listAnchors(updatedSince: number, withThread: boolean): StatusAnchorRecord[] {
    return [...this.#anchors.values()]
      .filter((anchor) => anchor.updatedAt >= updatedSince)
      .filter((anchor) => (anchor.threadSpaceRef !== null) === withThread)
      .map((anchor) => structuredClone(anchor));
  }

  #patchAnchor(anchorRkey: string, patch: Partial<StatusAnchorRecord>): void {
    const current = this.#anchors.get(anchorRkey);
    if (current) this.saveAnchor({ ...current, ...patch });
  }

  #patchEscalation(escalationRkey: string, patch: Partial<EscalationRecord>): void {
    const current = this.#escalations.get(escalationRkey);
    if (current) this.saveEscalation({ ...current, ...patch });
  }
}

function copy<T>(value: T | undefined): T | null {
  return value === undefined ? null : structuredClone(value);
}

function find<T>(records: Map<string, T>, matches: (record: T) => boolean): T | undefined {
  for (const record of records.values()) if (matches(record)) return record;
  return undefined;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

// The view types below are structural subsets of the SDK's views, so the real
// client's values pass through unchanged and test fakes stay small.

export interface ChannelInfo {
  space: string;
  type: string;
  name: string;
  description?: string;
  category?: string;
  viewer: { permissions?: string[] };
}

export interface MemberInfo {
  actor: { did: string; handle: string; displayName: string };
  /** Role record keys. */
  roles: string[];
  nickname?: string;
}

export interface RoleInfo {
  rkey: string;
  name: string;
  mentionable?: boolean;
}

export interface MessageAnchor {
  space: string;
  did: string;
  rkey: string;
}

export interface ThreadInfo {
  space: string;
  channel: string;
  name: string;
  anchor?: MessageAnchor;
}

export interface IncomingAttachment {
  url: string;
  name: string | null;
  mimeType: string;
  size: number | null;
  width: number | null;
  height: number | null;
  spoiler: boolean;
  alt: string | null;
}

export interface IncomingMessage {
  uri: string;
  rkey: string;
  /** The channel or thread the message is in. */
  channelRef: string;
  authorDid: string;
  authorHandle: string;
  text: string;
  /** Sort key within the channel or thread. */
  placement: string;
  createdAt: string;
  parentRkey: string | null;
  parentAuthorDid: string | null;
  attachmentCount: number;
  attachments: IncomingAttachment[];
  /** Whether a bridge wrote it for someone on another platform, whatever account it is under. */
  bridged: boolean;
}

export interface OutgoingFile {
  file: File;
  alt?: string;
  spoiler?: boolean;
}

export interface OutgoingMessage {
  channelRef: string;
  text: string;
  facets?: Facet[];
  suppressedEmbeds?: string[];
  parent?: { did: string; rkey: string };
  files?: OutgoingFile[];
}

export interface DownloadAttachmentOptions {
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface DownloadedAttachment {
  bytes: Uint8Array;
  mimeType: string;
  name: string;
}

export interface CreateChannelInput {
  name: string;
  description?: string;
  categoryRkey?: string;
}

/** The live events the coordinator acts on. */
export type CoordinatorLiveEvent =
  | { $type: "threadEvent"; event: "create" | "update" | "delete"; thread: ThreadInfo }
  | { $type: "threadRemovedEvent"; space: string }
  | { $type: "memberJoinEvent"; community: string; member: MemberInfo }
  | { $type: "memberUpdateEvent"; community: string; member: MemberInfo }
  | { $type: "memberLeaveEvent"; community: string; subject: string }
  | { $type: "memberRolesEvent"; community: string; subject: string; roles: string[] }
  | { $type: "roleEvent"; community: string }
  | { $type: "roleRemovedEvent"; community: string }
  | { $type: "rolesInvalidatedEvent"; community: string }
  | { $type: "channelEvent"; community: string }
  | { $type: "channelRemovedEvent"; community: string };

/** The Colibri operations the core uses. `client-factory.ts` adapts the real SDK to it. */
export interface ColibriClientLike {
  readonly did: string;

  /** Sends through the outbox and returns the record key the message landed under. */
  sendViaOutbox(message: OutgoingMessage): Promise<{ rkey: string }>;
  /** Downloads an inbound attachment from the configured AppView with a size cap. */
  downloadAttachment(
    attachment: IncomingAttachment,
    options?: DownloadAttachmentOptions,
  ): Promise<DownloadedAttachment>;
  react(target: MessageAnchor, emoji: string): Promise<void>;

  /** Joins a Space with an invite code or link. `pending` means it reviews new members first. */
  joinSpace(invite: string): Promise<{ spaceDid: string; status: "joined" | "pending" }>;

  listChannels(spaceDid: string): Promise<ChannelInfo[]>;
  createChannel(spaceDid: string, input: CreateChannelInput): Promise<ChannelInfo>;
  canInChannel(channelRef: string, permission: string): Promise<boolean>;
  listMembers(
    spaceDid: string,
    paging: { limit: number; cursor?: string },
  ): Promise<{ items: MemberInfo[]; cursor?: string }>;
  listRoles(spaceDid: string): Promise<RoleInfo[]>;

  listThreadsInSpace(spaceDid: string): Promise<{ threads: ThreadInfo[]; complete: boolean }>;
  listThreads(channelRef: string): Promise<ThreadInfo[]>;
  getThread(threadSpaceRef: string): Promise<ThreadInfo>;
  createThread(input: {
    spaceDid: string;
    channelRef: string;
    name: string;
    anchor: MessageAnchor;
  }): Promise<ThreadInfo>;
  listMessages(params: {
    channelRef: string;
    limit: number;
    cursor?: string;
    reverse: boolean;
  }): Promise<{ items: IncomingMessage[]; cursor?: string }>;

  onMessage(listener: (message: IncomingMessage) => void): () => void;
  subscribeLive(listener: (event: CoordinatorLiveEvent) => void): () => void;
  /** Fires on every (re)subscription, when events may have been missed. */
  onLiveEpoch(listener: (epoch: number) => void): () => void;
  /** Subscribes to a channel or thread. Returns a function that ends the subscription. */
  watchChannel(channelRef: string): () => void;

  /** Returns `false` when writes are still queued at the deadline. */
  drainOutbox(deadlineMs: number): Promise<boolean>;
  close(): void;
}
