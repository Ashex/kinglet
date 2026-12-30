import { renameSync, rmSync } from "node:fs";
import {
  type CoordinatorStore,
  type EscalationRecord,
  EscalationRecordSchema,
  InMemoryCoordinatorStore,
  type InboundResponseRecord,
  InboundResponseRecordSchema,
  type ReplyAliasRecord,
  ReplyAliasRecordSchema,
  type StatusAnchorRecord,
  StatusAnchorRecordSchema,
} from "../core/index.js";
import { isRecord, readOptional, writePrivateFile } from "./files.js";

type ReplyStatus = "claimed" | "delivered";

/** The content of a `<sessionId>.state.json` file. */
interface StateFile {
  anchors: StatusAnchorRecord[];
  escalations: EscalationRecord[];
  reply_aliases: ReplyAliasRecord[];
  /** Missing in files from older versions. */
  inbound_responses: InboundResponseRecord[];
  processed_replies: { reply_key: string; status: ReplyStatus }[];
}

/**
 * An `InMemoryCoordinatorStore` that writes every change to a file. Only one
 * process may have a file open, which the session's lock makes sure of.
 */
export class FileCoordinatorStore extends InMemoryCoordinatorStore implements CoordinatorStore {
  readonly #anchorKeys = new Set<string>();
  readonly #escalationKeys = new Set<string>();
  readonly #aliasKeys = new Set<string>();
  /** By URI. */
  readonly #responses = new Map<string, InboundResponseRecord>();
  readonly #replies = new Map<string, ReplyStatus>();
  #file: string;
  #writable = false;

  constructor(file: string, warn: (message: string) => void = () => {}) {
    super();
    this.#file = file;
    this.#load(warn);
    this.#writable = true;
  }

  // The base class routes its own updates through `saveAnchor` and `saveEscalation`.
  override saveAnchor(anchor: StatusAnchorRecord): void {
    super.saveAnchor(anchor);
    this.#anchorKeys.add(anchor.anchorRkey);
    this.#write();
  }

  override saveEscalation(escalation: EscalationRecord): void {
    super.saveEscalation(escalation);
    this.#escalationKeys.add(escalation.escalationRkey);
    this.#write();
  }

  override saveReplyAlias(alias: ReplyAliasRecord): void {
    super.saveReplyAlias(alias);
    this.#aliasKeys.add(alias.replyRkey);
    this.#write();
  }

  override saveResponse(response: InboundResponseRecord): void {
    super.saveResponse(response);
    this.#responses.set(response.uri, { ...response });
    this.#write();
  }

  override deleteResponse(uri: string): void {
    super.deleteResponse(uri);
    if (this.#responses.delete(uri)) this.#write();
  }

  override claimReply(replyKey: string): boolean {
    if (!super.claimReply(replyKey)) return false;
    this.#replies.set(replyKey, "claimed");
    this.#write();
    return true;
  }

  override markReplyDelivered(replyKey: string): void {
    super.markReplyDelivered(replyKey);
    this.#replies.set(replyKey, "delivered");
    this.#write();
  }

  override releaseReplyClaim(replyKey: string): void {
    super.releaseReplyClaim(replyKey);
    if (this.#replies.get(replyKey) !== "claimed") return;
    this.#replies.delete(replyKey);
    this.#write();
  }

  /** Carries the state over to a session that continues this one. */
  moveTo(file: string): void {
    const previous = this.#file;
    this.#file = file;
    this.#write();
    if (previous !== file) rmSync(previous, { force: true });
  }

  /** Stops writing. Call it before the session's lock is released. */
  close(): void {
    this.#writable = false;
  }

  #load(warn: (message: string) => void): void {
    const text = readOptional(this.#file);
    if (text === undefined) return;
    let state: unknown;
    try {
      state = JSON.parse(text);
    } catch {
      // Kept for a look, since the next change replaces the file.
      renameSync(this.#file, `${this.#file}.corrupt`);
      warn(`set aside an unreadable state file: ${this.#file}.corrupt`);
      return;
    }
    if (!isRecord(state)) return;

    for (const anchor of parsed(state.anchors, StatusAnchorRecordSchema)) this.saveAnchor(anchor);
    for (const entry of parsed(state.escalations, EscalationRecordSchema)) {
      this.saveEscalation(entry);
    }
    for (const alias of parsed(state.reply_aliases, ReplyAliasRecordSchema)) {
      this.saveReplyAlias(alias);
    }
    for (const response of parsed(state.inbound_responses, InboundResponseRecordSchema)) {
      this.saveResponse(response);
    }
    for (const reply of list(state.processed_replies)) {
      // A claim without a delivery is from a crash. Forgetting it delivers the reply again.
      if (isRecord(reply) && typeof reply.reply_key === "string" && reply.status === "delivered") {
        this.markReplyDelivered(reply.reply_key);
      }
    }
  }

  #write(): void {
    if (!this.#writable) return;
    const state: StateFile = {
      anchors: records(this.#anchorKeys, (key) => this.getAnchor(key)),
      escalations: records(this.#escalationKeys, (key) => this.getEscalation(key)),
      reply_aliases: records(this.#aliasKeys, (key) => this.getReplyAlias(key)),
      inbound_responses: [...this.#responses.values()],
      processed_replies: [...this.#replies].map(([reply_key, status]) => ({ reply_key, status })),
    };
    writePrivateFile(this.#file, JSON.stringify(state));
  }
}

/** How many escalations a state file has open. Undefined when it can't be read. */
export function countOpenEscalations(file: string): number | undefined {
  try {
    const text = readOptional(file);
    if (text === undefined) return 0;
    const state: unknown = JSON.parse(text);
    if (!isRecord(state)) return undefined;
    return list(state.escalations).filter((entry) => !isRecord(entry) || entry.status !== "resolved")
      .length;
  } catch {
    return undefined;
  }
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The valid records. One that a newer version wrote doesn't cost the others. */
const parsed = <T>(
  value: unknown,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
): T[] =>
  list(value).flatMap((entry) => {
    const result = schema.safeParse(entry);
    return result.success ? [result.data] : [];
  });

const records = <T>(keys: Iterable<string>, get: (key: string) => T | null): T[] =>
  [...keys].map(get).filter((record) => record !== null);
