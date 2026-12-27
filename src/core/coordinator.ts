import { isThreadSpace, parseSpace } from "@colibri-social/lib";
import type { ResolvedChannel, SpaceDirectory } from "./directory.js";
import {
  type RichMessage,
  type RichPart,
  chunkMarkdownMessages,
  truncateUtf8,
} from "./facets.js";
import type {
  ColibriClientLike,
  CoordinatorLiveEvent,
  CoordinatorStore,
  CoreLogger,
  EscalationKind,
  EscalationRecord,
  InboundMatch,
  IncomingMessage,
  MatchVia,
  ReplyAliasRecord,
  StatusAnchorRecord,
  ThreadInfo,
} from "./types.js";

const MAX_THREAD_TITLE_BYTES = 128;
const THREAD_PAGE_SIZE = 100;
const MAX_THREAD_PAGES = 50;
const DEFAULT_ANCHOR_WINDOW_MS = 14 * 24 * 60 * 60_000;
const DEFAULT_THREAD_TITLE = "Status follow-up";
const MENTION_ROLES = "mention.roles";
const DONE_EMOJI = "✅";

/** What the host did with a reply. Throw instead when delivery should be tried again. */
export type InboundReplyResult =
  | { outcome: "delivered" }
  | { outcome: "validation_error"; hint: string };

export interface ColibriCoordinatorOptions {
  client: ColibriClientLike;
  directory: SpaceDirectory;
  store: CoordinatorStore;
  logger: CoreLogger;
  onInboundReply: (
    match: InboundMatch,
    message: IncomingMessage,
  ) => Promise<InboundReplyResult | void>;
  /** Called when a reply couldn't be delivered. `reconcileOpenThreads` tries it again. */
  onDeliveryFailed?: () => void;
  /** How long after its last activity a status update still accepts replies in a thread. */
  anchorWindowMs?: number;
  now?: () => number;
}

export interface PostStatusInput {
  /** The thread or session the update belongs to. Replies are routed by it. */
  scopeKey: string;
  /** Channel name or reference. Follow-ups go to their anchor's channel instead. */
  projectChannel: string;
  markdown: string;
  header?: readonly RichPart[];
  /** Posts into the thread of the scope's latest update. Without one, posts flat. */
  followUp?: boolean;
  /** Posts into the thread of this update. */
  followUpTo?: string;
  threadTitle?: string;
  files?: File[];
}

export interface PostStatusResult {
  kind: "anchor" | "follow_up";
  anchorRkey: string;
  /** Every message sent, in order. */
  rkeys: string[];
  channelRef: string;
  threadSpaceRef: string | null;
}

export type EscalationSeverity = "info" | "warning" | "critical";

export interface EscalateInput {
  scopeKey: string;
  kind: EscalationKind;
  /** Escalating an interaction that is already open returns the open escalation. */
  interactionId?: string;
  escalationsChannel: string;
  projectChannel?: string;
  severity: EscalationSeverity;
  reason: string;
  question?: string;
  mentionUsers?: readonly string[];
  mentionRoles?: readonly string[];
  /** Link to the agent's thread. Loopback URLs are left out. */
  threadUrl?: string | null;
  metadata?: unknown;
}

export interface EscalateResult {
  escalation: EscalationRecord;
  created: boolean;
  warnings: string[];
}

/** What became of an incoming message. */
export type IncomingResult =
  | "ignored"
  | "unauthorized"
  | "duplicate"
  | "delivered"
  | "rejected"
  | "failed";

type Target =
  | { kind: "escalation"; record: EscalationRecord }
  | { kind: "status"; record: StatusAnchorRecord };

type UnlocatedMatch = InboundMatch extends infer Match
  ? Match extends InboundMatch
    ? Omit<Match, "displayLocation">
    : never
  : never;

interface Unsettled {
  message: IncomingMessage;
  failed: boolean;
}

const SEVERITY_BADGES: Record<EscalationSeverity, string> = {
  info: "ℹ️ **Input needed**",
  warning: "⚠️ **Escalation**",
  critical: "🚨 **Critical escalation**",
};

/** Posts status updates and escalations, and routes human replies back to the host. */
export class ColibriCoordinator {
  readonly #client: ColibriClientLike;
  readonly #directory: SpaceDirectory;
  readonly #store: CoordinatorStore;
  readonly #logger: CoreLogger;
  readonly #onInboundReply: ColibriCoordinatorOptions["onInboundReply"];
  readonly #onDeliveryFailed: () => void;
  readonly #anchorWindowMs: number;
  readonly #now: () => number;

  readonly #threadWatchers = new Map<string, () => void>();
  readonly #threadTitles = new Map<string, string>();
  readonly #creatingThreads = new Map<string, Promise<string>>();
  readonly #escalating = new Map<string, Promise<EscalateResult>>();
  /** Replies claimed or failed but not delivered. Thread cursors never move past them. */
  readonly #unsettled = new Map<string, Unsettled>();
  readonly #handling = new Set<Promise<IncomingResult>>();
  #subscriptions: (() => void)[] = [];
  #reconciling: Promise<void> | undefined;
  #reconcileAgain = false;
  #disposed = false;

  constructor(options: ColibriCoordinatorOptions) {
    this.#client = options.client;
    this.#directory = options.directory;
    this.#store = options.store;
    this.#logger = options.logger;
    this.#onInboundReply = options.onInboundReply;
    this.#onDeliveryFailed = options.onDeliveryFailed ?? (() => {});
    this.#anchorWindowMs = options.anchorWindowMs ?? DEFAULT_ANCHOR_WINDOW_MS;
    this.#now = options.now ?? Date.now;
  }

  /** Starts listening, then picks up what happened while the bot was offline. */
  async start(): Promise<void> {
    if (this.#disposed) throw new Error("the coordinator is disposed");
    if (this.#subscriptions.length > 0) return;

    this.#subscriptions = [
      this.#client.onMessage((message) => {
        this.#background("handle a message", this.handleIncomingMessage(message));
      }),
      this.#client.subscribeLive((event) => {
        this.#background("handle a live event", this.handleLiveEvent(event));
      }),
      this.#client.onLiveEpoch(() => {
        // Member and role changes may have been missed while disconnected.
        this.#directory.invalidateMembers();
        this.#directory.invalidateRoles();
        this.#directory.invalidateChannels();
        this.#background("reconcile threads", this.reconcileOpenThreads());
      }),
    ];
    await this.reconcileOpenThreads();
  }

  /** Stops listening. The client stays open, because the host owns it. */
  dispose(): void {
    this.#disposed = true;
    for (const stop of this.#subscriptions) stop();
    this.#subscriptions = [];
    for (const threadRef of [...this.#threadWatchers.keys()]) this.#unwatchThread(threadRef);
  }

  /** Whether a restart now could lose a reply, unless its message is received again. */
  get hasUnsettledReplies(): boolean {
    return this.#handling.size > 0 || this.#unsettled.size > 0;
  }

  /** Resolves once no message is being handled, also after `dispose`. */
  async drained(): Promise<void> {
    while (this.#handling.size > 0) await Promise.allSettled([...this.#handling]);
  }

  // Outbound -----------------------------------------------------------------

  /**
   * Sends one message and returns the key it landed under. The outbox can give a
   * delayed message a new key, so only the settled key is safe to store.
   */
  async sendDirect(
    channelRef: string,
    message: RichMessage,
    options: { parent?: { did: string; rkey: string }; files?: File[] } = {},
  ): Promise<string> {
    const { rkey } = await this.#client.sendViaOutbox({
      channelRef,
      text: message.text,
      ...(message.facets.length > 0 ? { facets: message.facets } : {}),
      ...(message.suppressedEmbeds.length > 0
        ? { suppressedEmbeds: message.suppressedEmbeds }
        : {}),
      ...(options.parent ? { parent: options.parent } : {}),
      ...(options.files?.length ? { files: options.files } : {}),
    });
    return rkey;
  }

  async postStatus(input: PostStatusInput): Promise<PostStatusResult> {
    const messages = chunkMarkdownMessages(input.markdown, undefined, { header: input.header });
    const [first, ...overflow] = messages;
    if (!first) throw new Error("a status update needs some text");

    const anchor = this.#followUpAnchor(input);
    if (anchor) {
      const threadSpaceRef = await this.#ensureAnchorThread(anchor, input.threadTitle);
      const rkeys = await this.#sendAll(threadSpaceRef, messages, { files: input.files });
      this.#touchAnchor(anchor.anchorRkey);
      return {
        kind: "follow_up",
        anchorRkey: anchor.anchorRkey,
        rkeys,
        channelRef: anchor.channelRef,
        threadSpaceRef,
      };
    }

    const channel = await this.#requireChannel(input.projectChannel);
    const anchorRkey = await this.sendDirect(channel.ref, first, { files: input.files });
    const at = this.#now();
    const record: StatusAnchorRecord = {
      anchorRkey,
      scopeKey: input.scopeKey,
      channelRef: channel.ref,
      channelName: channel.name,
      threadSpaceRef: null,
      threadTitle: threadTitle(input.threadTitle ?? first.text),
      lastThreadPlacement: null,
      createdAt: at,
      updatedAt: at,
    };
    this.#store.saveAnchor(record);

    const rest = await this.#sendOverflow(record, overflow);
    return {
      kind: "anchor",
      anchorRkey,
      rkeys: [anchorRkey, ...rest.rkeys],
      channelRef: channel.ref,
      threadSpaceRef: rest.threadSpaceRef,
    };
  }

  async escalate(input: EscalateInput): Promise<EscalateResult> {
    const { interactionId } = input;
    if (!interactionId) return this.#escalate(input);

    const open = this.#store.getOpenEscalationByInteraction(interactionId);
    if (open) return { escalation: open, created: false, warnings: [] };
    const pending = this.#escalating.get(interactionId);
    if (pending) return { ...(await pending), created: false };

    const started = this.#escalate(input).finally(() => this.#escalating.delete(interactionId));
    this.#escalating.set(interactionId, started);
    return started;
  }

  /** Returns `false` when the escalation is unknown or already resolved. */
  async resolveEscalation(
    escalationRkey: string,
    options: { note?: string; react?: boolean } = {},
  ): Promise<boolean> {
    if (!this.#store.resolveEscalation(escalationRkey, this.#now())) return false;
    const escalation = this.#store.getEscalation(escalationRkey);
    if (!escalation) return false;

    const { channelRef, threadSpaceRef } = escalation;
    if (threadSpaceRef) this.#unwatchThread(threadSpaceRef);

    const own = { did: this.#client.did, rkey: escalationRkey };
    if (options.react ?? true) this.#react({ space: channelRef, ...own });
    if (options.note) {
      const note = chunkMarkdownMessages(options.note);
      // The escalation is resolved either way, so a lost note is only logged.
      await (
        threadSpaceRef
          ? this.#sendAll(threadSpaceRef, note)
          : this.#sendAll(channelRef, note, { parent: own })
      ).catch((error: unknown) => {
        this.#logger.error("couldn't post a resolution note", fields(error, { escalationRkey }));
      });
    }
    return true;
  }

  async #escalate(input: EscalateInput): Promise<EscalateResult> {
    const channel = await this.#requireChannel(input.escalationsChannel);
    const project = input.projectChannel
      ? await this.#directory.resolveChannel(input.projectChannel)
      : null;
    const wantsRoles = (input.mentionRoles?.length ?? 0) > 0;
    const { users, roles, warnings } = await this.#directory.resolveMentionTargets({
      users: input.mentionUsers ?? [],
      roles: input.mentionRoles ?? [],
      escalationsChannelCanMentionRoles:
        wantsRoles && (await this.#canMentionRoles(channel.ref)),
    });
    if (input.projectChannel && !project) {
      warnings.push(`Project channel "${input.projectChannel}" doesn't exist and was not linked.`);
    }

    const header: RichPart[] = [SEVERITY_BADGES[input.severity]];
    if (project) {
      header.push(" in ", { kind: "channel", channel: project.skey, label: `#${project.name}` });
    }
    const targets = [...users, ...roles];
    if (targets.length > 0) {
      header.push("\n", ...targets.flatMap((target, i) => (i === 0 ? [target] : [" ", target])));
    }

    const url = externalUrl(input.threadUrl);
    const body = [
      `**Reason**\n${input.reason}`,
      ...(input.question ? [`**Question**\n${input.question}`] : []),
      // The angle brackets keep the link from growing a preview.
      ...(url ? [`[Open the agent thread](<${url}>)`] : []),
    ].join("\n\n");

    const [first, ...rest] = chunkMarkdownMessages(body, undefined, { header });
    if (!first) throw new Error("an escalation needs a reason");
    const escalationRkey = await this.sendDirect(channel.ref, first);

    const escalation: EscalationRecord = {
      escalationRkey,
      scopeKey: input.scopeKey,
      channelRef: channel.ref,
      channelName: channel.name,
      projectChannelRef: project?.ref ?? null,
      projectChannelName: project?.name ?? null,
      threadSpaceRef: null,
      lastThreadPlacement: null,
      kind: input.kind,
      interactionId: input.interactionId ?? null,
      status: "open",
      taggedDids: users.map((user) => user.did),
      metadataJson: input.metadata === undefined ? null : JSON.stringify(input.metadata),
      createdAt: this.#now(),
      resolvedAt: null,
    };
    this.#store.saveEscalation(escalation);

    try {
      await this.#sendAliased({ kind: "escalation", record: escalation }, channel.ref, rest, {
        did: this.#client.did,
        rkey: escalationRkey,
      });
    } catch (error) {
      // The escalation itself is out and can be answered.
      this.#logger.error("couldn't post all of an escalation", fields(error, { escalationRkey }));
      warnings.push("The end of the escalation could not be posted.");
    }
    return { escalation, created: true, warnings };
  }

  /** Only decides whether to warn, so a failed lookup must not stop an escalation. */
  async #canMentionRoles(channelRef: string): Promise<boolean> {
    try {
      return await this.#client.canInChannel(channelRef, MENTION_ROLES);
    } catch (error) {
      this.#logger.warn("couldn't check the bot's permissions", fields(error, { channelRef }));
      return false;
    }
  }

  #followUpAnchor(input: PostStatusInput): StatusAnchorRecord | null {
    if (input.followUpTo) {
      const anchor = this.#store.getAnchor(input.followUpTo);
      if (!anchor) throw new Error(`no status update with key ${input.followUpTo} is tracked`);
      if (anchor.scopeKey !== input.scopeKey) {
        throw new Error(`status update ${input.followUpTo} belongs to another agent's thread`);
      }
      return anchor;
    }
    return input.followUp ? this.#store.getLatestAnchorForScope(input.scopeKey) : null;
  }

  /** Counts as activity, so an old update keeps accepting replies. */
  #touchAnchor(anchorRkey: string): void {
    const anchor = this.#store.getAnchor(anchorRkey);
    if (anchor) this.#store.saveAnchor({ ...anchor, updatedAt: this.#now() });
  }

  /** Puts the rest of a long update into its thread, or into replies if it can't have one. */
  async #sendOverflow(
    anchor: StatusAnchorRecord,
    messages: readonly RichMessage[],
  ): Promise<{ rkeys: string[]; threadSpaceRef: string | null }> {
    if (messages.length === 0) return { rkeys: [], threadSpaceRef: null };

    let threadSpaceRef: string;
    try {
      threadSpaceRef = await this.#ensureAnchorThread(anchor);
    } catch (error) {
      this.#logger.warn("couldn't open a thread for a long update, using replies", fields(error));
      const parent = { did: this.#client.did, rkey: anchor.anchorRkey };
      const target: Target = { kind: "status", record: anchor };
      return {
        rkeys: await this.#sendAliased(target, anchor.channelRef, messages, parent),
        threadSpaceRef: null,
      };
    }
    return { rkeys: await this.#sendAll(threadSpaceRef, messages), threadSpaceRef };
  }

  async #sendAll(
    channelRef: string,
    messages: readonly RichMessage[],
    options: { parent?: { did: string; rkey: string }; files?: File[] } = {},
  ): Promise<string[]> {
    const rkeys: string[] = [];
    for (const [index, message] of messages.entries()) {
      rkeys.push(
        await this.sendDirect(channelRef, message, {
          parent: options.parent,
          ...(index === 0 ? { files: options.files } : {}),
        }),
      );
    }
    return rkeys;
  }

  /** Sends replies that stand in for `target`, so that answers to them reach it. */
  async #sendAliased(
    target: Target,
    channelRef: string,
    messages: readonly RichMessage[],
    parent: { did: string; rkey: string },
  ): Promise<string[]> {
    const rkeys: string[] = [];
    for (const message of messages) {
      const replyRkey = await this.sendDirect(channelRef, message, { parent });
      this.#store.saveReplyAlias({
        replyRkey,
        targetKind: target.kind === "escalation" ? "escalation" : "anchor",
        targetRkey: keyOf(target),
        channelRef,
        createdAt: this.#now(),
      });
      rkeys.push(replyRkey);
    }
    return rkeys;
  }

  async #requireChannel(nameOrRef: string): Promise<ResolvedChannel> {
    const channel = await this.#directory.resolveChannel(nameOrRef);
    if (!channel) throw new Error(`channel "${nameOrRef}" doesn't exist or isn't visible`);
    return channel;
  }

  // Threads --------------------------------------------------------------------

  /** Returns the update's thread, opening one if needed. Concurrent calls share one thread. */
  #ensureAnchorThread(anchor: StatusAnchorRecord, title?: string): Promise<string> {
    const { anchorRkey } = anchor;
    const pending = this.#creatingThreads.get(anchorRkey);
    if (pending) return pending;

    const ensured = this.#openAnchorThread(anchorRkey, title).finally(() =>
      this.#creatingThreads.delete(anchorRkey),
    );
    this.#creatingThreads.set(anchorRkey, ensured);
    return ensured;
  }

  async #openAnchorThread(anchorRkey: string, title: string | undefined): Promise<string> {
    const anchor = this.#store.getAnchor(anchorRkey);
    if (!anchor) throw new Error(`no status update with key ${anchorRkey} is tracked`);
    if (anchor.threadSpaceRef) {
      this.#watchThread(anchor.threadSpaceRef);
      return anchor.threadSpaceRef;
    }

    // Someone may have opened a thread that no live event told us about.
    const listed = await this.#client.listThreads(anchor.channelRef);
    const existing = listed.find((thread) => {
      const target = this.#targetOfThread(thread);
      return target?.kind === "status" && keyOf(target) === anchorRkey;
    });
    if (existing) {
      // Replies are delivered on the side: a host that answers one with a
      // follow-up would otherwise wait for this very call.
      this.#background("deliver a thread's messages", this.#adoptThread(existing));
      return existing.space;
    }

    const created = await this.#client.createThread({
      spaceDid: this.#directory.spaceDid,
      channelRef: anchor.channelRef,
      name: threadTitle(title ?? anchor.threadTitle ?? DEFAULT_THREAD_TITLE),
      anchor: { space: anchor.channelRef, did: this.#client.did, rkey: anchorRkey },
    });
    this.#bindThread(created);
    return this.#store.getAnchor(anchorRkey)?.threadSpaceRef ?? created.space;
  }

  /** Binds a thread, and delivers what people already wrote in it. */
  async #adoptThread(thread: ThreadInfo): Promise<void> {
    if (this.#bindThread(thread)) await this.#backfill(thread.space, null);
  }

  /** Links a thread to the message it hangs under. Returns whether the link is new. */
  #bindThread(thread: ThreadInfo): boolean {
    const target = this.#targetOfThread(thread);
    if (!target || !this.#isActive(target)) return false;
    this.#threadTitles.set(thread.space, thread.name);

    const bound = target.record.threadSpaceRef;
    if (bound !== null) {
      // The first thread wins. Its later updates only need the watch.
      if (bound === thread.space) this.#watchThread(bound);
      return false;
    }

    if (target.kind === "escalation") {
      this.#store.bindEscalationThread(keyOf(target), thread.space);
    } else {
      const binding = { space: thread.space, title: thread.name };
      this.#store.bindAnchorThread(keyOf(target), binding, this.#now());
    }
    this.#watchThread(thread.space);
    return true;
  }

  #forgetThread(threadRef: string): void {
    this.#unwatchThread(threadRef);
    this.#threadTitles.delete(threadRef);
    const escalation = this.#store.findEscalationByThread(threadRef);
    if (escalation) this.#store.bindEscalationThread(escalation.escalationRkey, null);
    const anchor = this.#store.findAnchorByThread(threadRef);
    if (anchor) this.#store.bindAnchorThread(anchor.anchorRkey, null, this.#now());
  }

  #targetOfThread({ anchor }: ThreadInfo): Target | null {
    return anchor?.did === this.#client.did ? this.#targetByKey(anchor.rkey) : null;
  }

  /** Finds what one of the bot's messages is, or stands in for. */
  #targetByKey(messageRkey: string): Target | null {
    const rkey = this.#store.getReplyAlias(messageRkey)?.targetRkey ?? messageRkey;
    const escalation = this.#store.getEscalation(rkey);
    if (escalation) return { kind: "escalation", record: escalation };
    const anchor = this.#store.getAnchor(rkey);
    return anchor ? { kind: "status", record: anchor } : null;
  }

  #isActive(target: Target): boolean {
    return target.kind === "status" || target.record.status === "open";
  }

  #watchThread(threadRef: string): void {
    if (this.#disposed || this.#threadWatchers.has(threadRef)) return;
    this.#threadWatchers.set(threadRef, this.#client.watchChannel(threadRef));
  }

  #unwatchThread(threadRef: string): void {
    this.#threadWatchers.get(threadRef)?.();
    this.#threadWatchers.delete(threadRef);
  }

  // Reconciliation --------------------------------------------------------------

  /**
   * Catches up after a start or reconnect: retries failed deliveries, finds
   * threads people opened meanwhile, and delivers missed messages. Also worth
   * calling once a host that failed to take a reply works again.
   */
  reconcileOpenThreads(): Promise<void> {
    if (this.#reconciling) {
      this.#reconcileAgain = true;
      return this.#reconciling;
    }
    this.#reconciling = this.#reconcileUntilCurrent().finally(() => {
      this.#reconciling = undefined;
    });
    return this.#reconciling;
  }

  async #reconcileUntilCurrent(): Promise<void> {
    do {
      this.#reconcileAgain = false;
      for (const { message, failed } of [...this.#unsettled.values()]) {
        if (failed) await this.handleIncomingMessage(message);
      }
      await this.#discoverThreads();
      this.#releaseInactiveWatchers();
      for (const record of this.#activeThreads()) {
        const { threadSpaceRef, lastThreadPlacement } = record;
        if (this.#disposed) return;
        if (!threadSpaceRef) continue;
        this.#watchThread(threadSpaceRef);
        await this.#backfill(threadSpaceRef, lastThreadPlacement);
      }
    } while (this.#reconcileAgain && !this.#disposed);
  }

  #activeThreads(): (EscalationRecord | StatusAnchorRecord)[] {
    return [
      ...this.#store.listOpenEscalations().filter((entry) => entry.threadSpaceRef !== null),
      ...this.#store.listOpenAnchorsWithThreads(this.#anchorsSince()),
    ];
  }

  #anchorsSince(): number {
    return Math.max(0, this.#now() - this.#anchorWindowMs);
  }

  #releaseInactiveWatchers(): void {
    const active = new Set(this.#activeThreads().map((record) => record.threadSpaceRef));
    for (const threadRef of [...this.#threadWatchers.keys()]) {
      if (!active.has(threadRef)) this.#unwatchThread(threadRef);
    }
  }

  async #discoverThreads(): Promise<void> {
    const unbound = [
      ...this.#store.listOpenEscalations().filter((entry) => entry.threadSpaceRef === null),
      ...this.#store.listAnchorsWithoutThreads(this.#anchorsSince()),
    ];
    if (unbound.length === 0) return;

    for (const thread of await this.#listThreads(unbound.map((record) => record.channelRef))) {
      try {
        await this.#adoptThread(thread);
      } catch (error) {
        this.#logger.error("couldn't pick up a thread", fields(error, { thread: thread.space }));
      }
    }
  }

  async #listThreads(channelRefs: readonly string[]): Promise<ThreadInfo[]> {
    const found = new Map<string, ThreadInfo>();
    try {
      const listing = await this.#client.listThreadsInSpace(this.#directory.spaceDid);
      for (const thread of listing.threads) found.set(thread.space, thread);
      if (listing.complete) return [...found.values()];
    } catch (error) {
      this.#logger.warn("couldn't list the Space's threads, trying its channels", fields(error));
    }

    for (const channelRef of new Set(channelRefs)) {
      try {
        const threads = await this.#client.listThreads(channelRef);
        for (const thread of threads) found.set(thread.space, thread);
      } catch (error) {
        this.#logger.error("couldn't list a channel's threads", fields(error, { channelRef }));
      }
    }
    return [...found.values()];
  }

  /** Delivers a thread's messages newer than `after`, oldest first. */
  async #backfill(threadRef: string, after: string | null): Promise<void> {
    let missed: IncomingMessage[];
    try {
      missed = await this.#messagesAfter(threadRef, after ?? "");
    } catch (error) {
      this.#logger.error("couldn't read a thread", fields(error, { thread: threadRef }));
      return;
    }

    for (const message of missed) {
      if (this.#disposed) return;
      const result = await this.handleIncomingMessage(message);
      // Keep the order: later messages wait until this one gets through.
      if (result === "failed") return;
    }
    const newest = missed.at(-1);
    if (newest) this.#advanceCursor(threadRef, newest.placement);
  }

  async #messagesAfter(threadRef: string, after: string): Promise<IncomingMessage[]> {
    const missed: IncomingMessage[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_THREAD_PAGES; page++) {
      const { items, cursor: next } = await this.#client.listMessages({
        channelRef: threadRef,
        limit: THREAD_PAGE_SIZE,
        reverse: false,
        ...(cursor ? { cursor } : {}),
      });
      const newer = items.filter((message) => message.placement > after);
      missed.push(...newer);
      cursor = next;
      if (!cursor || newer.length < items.length) return missed.sort(byPlacement);
    }

    this.#logger.warn("a thread has more missed messages than are read", { thread: threadRef });
    return missed.sort(byPlacement);
  }

  #advanceCursor(threadRef: string, placement: string): void {
    for (const { message } of this.#unsettled.values()) {
      if (message.channelRef === threadRef && message.placement <= placement) return;
    }

    const escalation = this.#store.findEscalationByThread(threadRef);
    if (escalation && placement > (escalation.lastThreadPlacement ?? "")) {
      this.#store.updateEscalationThreadCursor(escalation.escalationRkey, placement);
    }
    const anchor = this.#store.findAnchorByThread(threadRef);
    if (anchor && placement > (anchor.lastThreadPlacement ?? "")) {
      this.#store.updateAnchorThreadCursor(anchor.anchorRkey, placement, this.#now());
    }
  }

  // Inbound ----------------------------------------------------------------------

  async handleLiveEvent(event: CoordinatorLiveEvent): Promise<void> {
    if (this.#disposed) return;
    switch (event.$type) {
      case "threadEvent":
        if (event.event === "delete") this.#forgetThread(event.thread.space);
        else if (parseSpace(event.thread.space)?.authority === this.#directory.spaceDid) {
          await this.#adoptThread(event.thread);
        }
        return;
      case "threadRemovedEvent":
        this.#forgetThread(event.space);
        return;
      default:
        if (event.community === this.#directory.spaceDid) this.#updateDirectory(event);
    }
  }

  #updateDirectory(event: Extract<CoordinatorLiveEvent, { community: string }>): void {
    switch (event.$type) {
      case "memberJoinEvent":
      case "memberUpdateEvent":
        this.#directory.invalidateMembers({ member: event.member });
        return;
      case "memberLeaveEvent":
        this.#directory.invalidateMembers({ did: event.subject, removed: true });
        return;
      case "memberRolesEvent":
        this.#directory.invalidateMembers({ did: event.subject, roles: event.roles });
        return;
      case "roleEvent":
      case "roleRemovedEvent":
      case "rolesInvalidatedEvent":
        this.#directory.invalidateRoles();
        return;
      case "channelEvent":
      case "channelRemovedEvent":
        this.#directory.invalidateChannels();
    }
  }

  /** Routes a message to the host if it answers something the bot tracks. */
  handleIncomingMessage(message: IncomingMessage): Promise<IncomingResult> {
    const handled = this.#handle(message);
    this.#handling.add(handled);
    const done = () => void this.#handling.delete(handled);
    handled.then(done, done);
    return handled;
  }

  async #handle(message: IncomingMessage): Promise<IncomingResult> {
    if (this.#disposed || message.authorDid === this.#client.did) return "ignored";
    const found = this.#match(message);
    if (!found) {
      this.#unsettled.delete(replyKeyOf(message));
      return "ignored";
    }

    const replyKey = replyKeyOf(message);
    // A bridge can post under an account that may respond, for someone who may not.
    if (message.bridged) {
      this.#logger.info("ignored a reply that a bridge brought in", { author: message.authorDid });
      return "unauthorized";
    }
    try {
      if (!(await this.#directory.isAuthorizedResponder(message.authorDid))) {
        this.#unsettled.delete(replyKey);
        this.#logger.info("ignored a reply from an account that may not respond", {
          author: message.authorDid,
        });
        return "unauthorized";
      }
    } catch (error) {
      this.#keepForRetry(replyKey, message);
      this.#logger.error("couldn't check who sent a reply", fields(error, { replyKey }));
      return "failed";
    }

    if (!this.#store.claimReply(replyKey)) return "duplicate";
    this.#unsettled.set(replyKey, { message, failed: false });

    let rejected = false;
    try {
      const match = { ...found, displayLocation: await this.#displayLocation(found, message) };
      const result = await this.#onInboundReply(match, message);
      if (result?.outcome === "validation_error") {
        rejected = true;
        await this.#sendAliased(
          targetOf(found),
          message.channelRef,
          chunkMarkdownMessages(result.hint),
          { did: message.authorDid, rkey: message.rkey },
        );
      }
    } catch (error) {
      this.#store.releaseReplyClaim(replyKey);
      this.#keepForRetry(replyKey, message);
      this.#logger.error("couldn't deliver a reply", fields(error, { replyKey }));
      return "failed";
    }

    this.#store.markReplyDelivered(replyKey);
    this.#unsettled.delete(replyKey);
    if (isThreadSpace(message.channelRef)) {
      this.#advanceCursor(message.channelRef, message.placement);
    }
    if (rejected) return "rejected";
    this.#react({ space: message.channelRef, did: message.authorDid, rkey: message.rkey });
    return "delivered";
  }

  #keepForRetry(replyKey: string, message: IncomingMessage): void {
    this.#unsettled.set(replyKey, { message, failed: true });
    this.#onDeliveryFailed();
  }

  /** Finds what a message answers. Open escalations come before status updates. */
  #match(message: IncomingMessage): UnlocatedMatch | null {
    const { channelRef, parentRkey } = message;
    const parentKey = message.parentAuthorDid === this.#client.did ? parentRkey : null;
    const alias = parentKey ? this.#store.getReplyAlias(parentKey) : null;
    const aliased = (kind: ReplyAliasRecord["targetKind"]) =>
      alias?.targetKind === kind ? alias.targetRkey : null;

    const escalationKey = aliased("escalation");
    const escalations: [MatchVia, EscalationRecord | null][] = [
      ["thread", this.#store.findEscalationByThread(channelRef)],
      ["direct_reply", parentKey ? this.#store.getEscalation(parentKey) : null],
      ["alias_reply", escalationKey ? this.#store.getEscalation(escalationKey) : null],
    ];
    for (const [via, escalation] of escalations) {
      if (escalation?.status === "open") return { kind: "escalation", escalation, via };
    }

    const anchorKey = aliased("anchor");
    const anchors: [MatchVia, StatusAnchorRecord | null][] = [
      ["thread", this.#store.findAnchorByThread(channelRef)],
      ["direct_reply", parentKey ? this.#store.getAnchor(parentKey) : null],
      ["alias_reply", anchorKey ? this.#store.getAnchor(anchorKey) : null],
    ];
    for (const [via, anchor] of anchors) {
      if (anchor) return { kind: "status", anchor, via };
    }
    return null;
  }

  /** Never looks up a thread as a channel: the AppView has no channel view for it. */
  async #displayLocation(match: UnlocatedMatch, message: IncomingMessage): Promise<string> {
    const { channelRef } = message;
    const record = match.kind === "escalation" ? match.escalation : match.anchor;
    if (!isThreadSpace(channelRef)) return `#${record.channelName}`;

    let title = this.#threadTitles.get(channelRef);
    if (title === undefined && match.kind === "status") title = match.anchor.threadTitle ?? undefined;
    if (title === undefined) {
      try {
        title = (await this.#client.getThread(channelRef)).name;
        this.#threadTitles.set(channelRef, title);
      } catch (error) {
        this.#logger.warn("couldn't read a thread's title", fields(error, { thread: channelRef }));
      }
    }
    return `#${record.channelName} › ${title ?? "thread"}`;
  }

  /** Reactions are a courtesy. They neither delay nor fail what they acknowledge. */
  #react(target: { space: string; did: string; rkey: string }): void {
    this.#background("add a reaction", this.#client.react(target, DONE_EMOJI));
  }

  #background(what: string, work: Promise<unknown>): void {
    work.catch((error: unknown) => {
      this.#logger.error(`couldn't ${what}`, fields(error));
    });
  }
}

const byPlacement = (a: IncomingMessage, b: IncomingMessage): number =>
  a.placement < b.placement ? -1 : a.placement > b.placement ? 1 : 0;

const replyKeyOf = (message: IncomingMessage): string =>
  message.uri || `${message.channelRef}/${message.authorDid}/${message.rkey}`;

const keyOf = (target: Target): string =>
  target.kind === "escalation" ? target.record.escalationRkey : target.record.anchorRkey;

const targetOf = (match: UnlocatedMatch): Target =>
  match.kind === "escalation"
    ? { kind: "escalation", record: match.escalation }
    : { kind: "status", record: match.anchor };

const threadTitle = (text: string): string => {
  const firstLine = text.trim().split("\n")[0]?.trim();
  return truncateUtf8(firstLine || DEFAULT_THREAD_TITLE, MAX_THREAD_TITLE_BYTES).trim();
};

const fields = (error: unknown, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...more,
  error: error instanceof Error ? error.message : String(error),
});

/** Returns the URL if someone on another machine could open it. */
export function externalUrl(value: string | null | undefined): string | null {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  const host = url.hostname.replace(/\.$/, "");
  const loopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "0.0.0.0" ||
    host.startsWith("127.") ||
    host === "[::]" ||
    host === "[::1]" ||
    host.startsWith("[::ffff:7f");
  return /^https?:$/.test(url.protocol) && !loopback ? url.href : null;
}
