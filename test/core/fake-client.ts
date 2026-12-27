import { isThreadSpace, threadSpace } from "@colibri-social/lib";
import type {
  ChannelInfo,
  ColibriClientLike,
  CoordinatorLiveEvent,
  CoreLogger,
  DownloadAttachmentOptions,
  DownloadedAttachment,
  IncomingAttachment,
  IncomingMessage,
  MemberInfo,
  MessageAnchor,
  OutgoingMessage,
  RoleInfo,
  ThreadInfo,
} from "../../src/core/index.js";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_INBOUND_FILE_BYTES,
  detectMimeType,
  formatByteSize,
  sanitizeFilename,
} from "../../src/core/index.js";

export const SPACE = "did:plc:space";
export const BOT = "did:plc:bot";
export const ALICE = "did:plc:alice";
export const BOB = "did:plc:bob";
export const MALLORY = "did:plc:mallory";

const TEXT_CHANNEL = "social.colibri.beta.channel.text";
export const channelRef = (skey: string) => `at:space/${SPACE}/${TEXT_CHANNEL}/${skey}`;
export const PROJECT = channelRef("project");
export const ESCALATIONS = channelRef("escalations");

export const channel = (skey: string, name: string, permissions: string[] = []): ChannelInfo => ({
  space: channelRef(skey),
  type: TEXT_CHANNEL,
  name,
  viewer: { permissions },
});

export const member = (
  did: string,
  handle: string,
  extra: Partial<MemberInfo> & { displayName?: string } = {},
): MemberInfo => ({
  actor: { did, handle, displayName: extra.displayName ?? handle },
  roles: extra.roles ?? [],
  ...(extra.nickname ? { nickname: extra.nickname } : {}),
});

const bytes = (text: string) => Buffer.byteLength(text, "utf8");

/**
 * An in-memory Space that enforces the AppView limits the core has to respect:
 * text, title and name sizes, page sizes, newest-first paging by placement, and
 * no channel views for threads.
 */
export class FakeColibri implements ColibriClientLike {
  readonly did = BOT;

  channels: ChannelInfo[] = [channel("project", "proj-foo"), channel("escalations", "escalations")];
  members: MemberInfo[] = [];
  roles: RoleInfo[] = [];
  threads: ThreadInfo[] = [];
  /** Threads `listThreadsInSpace` leaves out while reporting an incomplete list. */
  hiddenFromSpaceListing = new Set<string>();

  readonly sent: (OutgoingMessage & { rkey: string })[] = [];
  readonly reactions: { target: MessageAnchor; emoji: string }[] = [];
  readonly watched: string[] = [];
  readonly joined: string[] = [];
  joinStatus: "joined" | "pending" = "joined";
  readonly calls = { listMembers: 0, listChannels: 0, createThread: 0, createChannel: 0 };
  readonly pageCursors: (string | undefined)[] = [];
  /** Throws from the named method when set. */
  failures: Partial<Record<keyof ColibriClientLike, Error>> = {};
  /** Awaited inside `createThread`, to hold it open. */
  threadGate: Promise<void> = Promise.resolve();

  readonly #messages = new Map<string, IncomingMessage[]>();
  readonly #blobs = new Map<string, Uint8Array>();
  readonly #messageListeners = new Set<(message: IncomingMessage) => void>();
  readonly #liveListeners = new Set<(event: CoordinatorLiveEvent) => void>();
  readonly #epochListeners = new Set<(epoch: number) => void>();
  #clock = 0;
  #threadCount = 0;

  nextKey(): string {
    return `3k${String(++this.#clock).padStart(11, "0")}`;
  }

  // Test controls ------------------------------------------------------------

  /** Registers fake bytes downloadable for an attachment URL. */
  putBlob(url: string, data: Uint8Array): void {
    this.#blobs.set(url, data);
  }

  /** Writes a message as a person, without a live event. */
  say(
    where: string,
    authorDid: string,
    text: string,
    parent?: { did: string; rkey: string },
    attachments: IncomingAttachment[] = [],
  ): IncomingMessage {
    const rkey = this.nextKey();
    const message: IncomingMessage = {
      uri: `${where}/${authorDid}/social.colibri.beta.message/${rkey}`,
      rkey,
      channelRef: where,
      authorDid,
      authorHandle: `${authorDid.split(":").at(-1)}.test`,
      text,
      placement: rkey,
      createdAt: "2026-01-01T00:00:00.000Z",
      parentRkey: parent?.rkey ?? null,
      parentAuthorDid: parent?.did ?? null,
      attachmentCount: attachments.length,
      attachments,
      bridged: false,
    };
    this.#messages.set(where, [...(this.#messages.get(where) ?? []), message]);
    return message;
  }

  openThread(channelOf: string, anchorRkey: string, name = "Human thread"): ThreadInfo {
    const thread: ThreadInfo = {
      space: threadSpace(SPACE, `t${++this.#threadCount}`),
      channel: channelOf,
      name,
      anchor: { space: channelOf, did: BOT, rkey: anchorRkey },
    };
    this.threads.push(thread);
    return thread;
  }

  emitMessage(message: IncomingMessage): void {
    for (const listener of this.#messageListeners) listener(message);
  }

  emitLive(event: CoordinatorLiveEvent): void {
    for (const listener of this.#liveListeners) listener(event);
  }

  emitEpoch(epoch: number): void {
    for (const listener of this.#epochListeners) listener(epoch);
  }

  // ColibriClientLike ---------------------------------------------------------

  async sendViaOutbox(message: OutgoingMessage): Promise<{ rkey: string }> {
    this.#maybeFail("sendViaOutbox");
    const hasFiles = (message.files?.length ?? 0) > 0;
    if ((!hasFiles && message.text.trim() === "") || bytes(message.text) > 2048) {
      throw new Error("InvalidRequest: message text");
    }
    if ((message.files?.length ?? 0) > MAX_ATTACHMENTS_PER_MESSAGE) {
      throw new Error("InvalidRequest: too many attachments");
    }
    const { rkey } = this.say(message.channelRef, BOT, message.text, message.parent);
    this.sent.push({ ...message, rkey });
    return { rkey };
  }

  async downloadAttachment(
    attachment: IncomingAttachment,
    options: DownloadAttachmentOptions = {},
  ): Promise<DownloadedAttachment> {
    this.#maybeFail("downloadAttachment");
    const maxBytes = options.maxBytes ?? MAX_INBOUND_FILE_BYTES;
    const data = this.#blobs.get(attachment.url);
    if (!data) throw new Error(`attachment download failed (HTTP 404)`);
    if (data.byteLength > maxBytes) {
      throw new Error(`attachment exceeds ${formatByteSize(maxBytes)} limit`);
    }
    const mimeType = detectMimeType(data, attachment.name, attachment.mimeType);
    return { bytes: data, mimeType, name: sanitizeFilename(attachment.name, mimeType) };
  }

  async react(target: MessageAnchor, emoji: string): Promise<void> {
    this.#maybeFail("react");
    this.reactions.push({ target, emoji });
  }

  async joinSpace(invite: string): Promise<{ spaceDid: string; status: "joined" | "pending" }> {
    this.#maybeFail("joinSpace");
    this.joined.push(invite);
    return { spaceDid: SPACE, status: this.joinStatus };
  }

  async listChannels(): Promise<ChannelInfo[]> {
    this.calls.listChannels++;
    this.#maybeFail("listChannels");
    return [...this.channels];
  }

  async createChannel(
    _spaceDid: string,
    input: { name: string; description?: string; categoryRkey?: string },
  ): Promise<ChannelInfo> {
    this.calls.createChannel++;
    if (bytes(input.name) > 32 || bytes(input.description ?? "") > 256) {
      throw new Error("InvalidRequest: channel");
    }
    const created: ChannelInfo = {
      ...channel(input.name, input.name),
      ...(input.description ? { description: input.description } : {}),
      ...(input.categoryRkey ? { category: input.categoryRkey } : {}),
    };
    this.channels.push(created);
    return created;
  }

  async canInChannel(ref: string, permission: string): Promise<boolean> {
    if (isThreadSpace(ref)) throw new Error("ChannelNotFound");
    const view = this.channels.find((entry) => entry.space === ref);
    if (!view) throw new Error("ChannelNotFound");
    return view.viewer.permissions?.includes(permission) ?? false;
  }

  async listMembers(
    _spaceDid: string,
    { limit, cursor }: { limit: number; cursor?: string },
  ): Promise<{ items: MemberInfo[]; cursor?: string }> {
    this.calls.listMembers++;
    this.#maybeFail("listMembers");
    const start = Number(cursor ?? 0);
    const end = start + Math.min(limit, 100);
    const items = this.members.slice(start, end);
    return end < this.members.length ? { items, cursor: String(end) } : { items };
  }

  async listRoles(): Promise<RoleInfo[]> {
    return [...this.roles];
  }

  async listThreadsInSpace(): Promise<{ threads: ThreadInfo[]; complete: boolean }> {
    this.#maybeFail("listThreadsInSpace");
    const threads = this.threads.filter((entry) => !this.hiddenFromSpaceListing.has(entry.space));
    return { threads, complete: threads.length === this.threads.length };
  }

  async listThreads(ref: string): Promise<ThreadInfo[]> {
    return this.threads.filter((entry) => entry.channel === ref);
  }

  async getThread(ref: string): Promise<ThreadInfo> {
    const thread = this.threads.find((entry) => entry.space === ref);
    if (!thread) throw new Error("ThreadNotFound");
    return thread;
  }

  async createThread(input: {
    channelRef: string;
    name: string;
    anchor: MessageAnchor;
  }): Promise<ThreadInfo> {
    this.calls.createThread++;
    await this.threadGate;
    this.#maybeFail("createThread");
    if (input.name === "" || bytes(input.name) > 128) throw new Error("InvalidRequest: name");
    return this.openThread(input.channelRef, input.anchor.rkey, input.name);
  }

  async listMessages(params: {
    channelRef: string;
    limit: number;
    cursor?: string;
    reverse: boolean;
  }): Promise<{ items: IncomingMessage[]; cursor?: string }> {
    this.#maybeFail("listMessages");
    if (params.limit < 1 || params.limit > 100) throw new Error("InvalidRequest: limit");
    this.pageCursors.push(params.cursor);

    const all = [...(this.#messages.get(params.channelRef) ?? [])];
    if (!params.reverse) all.reverse();
    const from = params.cursor
      ? all.findIndex((message) => message.placement === params.cursor) + 1
      : 0;
    const items = all.slice(from, from + params.limit);
    const last = items.at(-1);
    return last && from + items.length < all.length ? { items, cursor: last.placement } : { items };
  }

  onMessage(listener: (message: IncomingMessage) => void): () => void {
    return subscribe(this.#messageListeners, listener);
  }

  subscribeLive(listener: (event: CoordinatorLiveEvent) => void): () => void {
    return subscribe(this.#liveListeners, listener);
  }

  onLiveEpoch(listener: (epoch: number) => void): () => void {
    return subscribe(this.#epochListeners, listener);
  }

  watchChannel(ref: string): () => void {
    this.watched.push(ref);
    return () => {
      const at = this.watched.indexOf(ref);
      if (at !== -1) this.watched.splice(at, 1);
    };
  }

  async drainOutbox(): Promise<boolean> {
    return true;
  }

  close(): void {}

  #maybeFail(method: keyof ColibriClientLike): void {
    const failure = this.failures[method];
    if (failure) throw failure;
  }
}

function subscribe<T>(listeners: Set<T>, listener: T): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export interface LogEntry {
  level: keyof CoreLogger;
  message: string;
  fields?: Record<string, unknown>;
}

export function recordingLogger(): CoreLogger & { entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const at = (level: keyof CoreLogger) => (message: string, fields?: Record<string, unknown>) => {
    entries.push({ level, message, ...(fields ? { fields } : {}) });
  };
  return { entries, debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}
