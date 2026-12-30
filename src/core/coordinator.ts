import { createHash } from "node:crypto";
import { isThreadSpace, parseSpace } from "@colibri-social/lib";
import type { ResolvedChannel, SpaceDirectory } from "./directory.js";
import { type RichMessage, chunkMarkdownMessages, truncateUtf8 } from "./facets.js";
import type {
  ColibriClientLike,
  CoordinatorLiveEvent,
  CoordinatorStore,
  CoreLogger,
  EscalationKind,
  EscalationRecord,
  InboundMatch,
  InboundResponseRecord,
  IncomingMessage,
  MatchVia,
  MessageAnchor,
  OutgoingFile,
  ReplyAliasRecord,
  StatusAnchorRecord,
  ThreadInfo,
} from "./types.js";

const THREAD_PAGE_SIZE = 100;
const MAX_THREAD_PAGES = 50;
const DEFAULT_ANCHOR_WINDOW_MS = 14 * 24 * 60 * 60_000;
const MENTION_ROLES = "mention.roles";
const MAX_THREAD_TITLE_BYTES = 128;
const DEFAULT_THREAD_TITLE = "Status follow-up";
const DEFAULT_ESCALATION_THREAD_TITLE = "Escalation follow-up";
const DONE_EMOJI = "✅";
const DEFAULT_LISTED_RESPONSES = 20;
const MAX_LISTED_RESPONSES = 100;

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
  /** Channel name or reference. */
  projectChannel: string;
  markdown: string;
  files?: OutgoingFile[];
}

export interface PostStatusResult {
  anchorRkey: string;
  /** Every message sent, in order. */
  rkeys: string[];
  channelRef: string;
  channelName: string;
}

export interface EscalateInput {
  scopeKey: string;
  kind: EscalationKind;
  /** Escalating an interaction that is already open returns the open escalation. */
  interactionId?: string;
  escalationsChannel: string;
  markdown: string;
  mentionUsers?: readonly string[];
  mentionRoles?: readonly string[];
  metadata?: unknown;
  files?: OutgoingFile[];
}

export interface EscalateResult {
  escalation: EscalationRecord;
  created: boolean;
  warnings: string[];
}

export interface RespondInput {
  scopeKey: string;
  /** A response ID, or the key of an escalation, an update or one of the bot's replies. */
  target: string;
  markdown?: string;
  /** Closes the agent escalation the target belongs to, after sending any message. */
  resolve?: boolean;
  files?: OutgoingFile[];
  /** `false` replies inline below one of the bot's posts that has no thread yet. */
  openThread?: boolean;
}

export interface RespondResult {
  targetKind: "escalation" | "update";
  rootRkey: string;
  /** Every message sent, in order. */
  rkeys: string[];
  channelRef: string;
  inThread: boolean;
  /** `false` when it was already resolved. */
  resolved: boolean;
}

export interface ReactInput {
  scopeKey: string;
  target: string;
  emoji: string;
}

export interface ReactResult {
  targetKind: "response" | "escalation" | "update" | "reply";
  rkey: string;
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

interface MessageKey {
  did: string;
  rkey: string;
}

interface ReplyPlace {
  channelRef: string;
  /** Left out for a thread as a whole. */
  parent?: MessageKey;
}

/** What a reply answers, and which escalation or update it belongs to. */
type Destination = { root: Target } & (
  | { place: ReplyPlace }
  /** One of the bot's posts in a channel. The reply goes in a thread. */
  | { threadOn: { space: string; rkey: string } }
);

type UnlocatedMatch = InboundMatch extends infer Match
  ? Match extends InboundMatch
    ? Omit<Match, "displayLocation">
    : never
  : never;

interface Unsettled {
  message: IncomingMessage;
  failed: boolean;
}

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
  readonly #escalating = new Map<string, Promise<EscalateResult>>();
  /** Threads being opened, by the key of their escalation or update. */
  readonly #creatingThreads = new Map<string, Promise<string>>();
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
    options: { parent?: MessageKey; files?: OutgoingFile[] } = {},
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

  /** Posts an update flat in the channel. What doesn't fit in one message follows as replies. */
  async postStatus(input: PostStatusInput): Promise<PostStatusResult> {
    const [first, ...overflow] = chunkMarkdownMessages(input.markdown);
    if (!first) throw new Error("an update needs some text");

    const channel = await this.#requireChannel(input.projectChannel);
    const anchorRkey = await this.sendDirect(channel.ref, first, { files: input.files });
    const at = this.#now();
    const record: StatusAnchorRecord = {
      anchorRkey,
      scopeKey: input.scopeKey,
      channelRef: channel.ref,
      channelName: channel.name,
      threadSpaceRef: null,
      threadTitle: makeThreadTitle(first.text),
      lastThreadPlacement: null,
      createdAt: at,
      updatedAt: at,
    };
    this.#store.saveAnchor(record);

    const rest = await this.#sendAliased(
      { kind: "status", record },
      channel.ref,
      overflow,
      this.#own(anchorRkey),
    );
    return {
      anchorRkey,
      rkeys: [anchorRkey, ...rest],
      channelRef: channel.ref,
      channelName: channel.name,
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

    const own = this.#own(escalationRkey);
    if (options.react ?? true) this.#react({ space: channelRef, ...own });
    if (options.note) {
      const note = chunkMarkdownMessages(options.note);
      // The escalation is resolved either way, so a lost note is only logged.
      await (
        threadSpaceRef
          ? this.#sendAll(threadSpaceRef, note)
          : this.#sendAll(channelRef, note, own)
      ).catch((error: unknown) => {
        this.#logger.error("couldn't post a resolution note", fields(error, { escalationRkey }));
      });
    }
    return true;
  }

  /**
   * Replies next to a person's message, wherever that is, or in the thread of one
   * of the bot's own posts, which this opens if there is none yet and it may.
   */
  async respond(input: RespondInput): Promise<RespondResult> {
    const destination = this.#destinationOf(input.scopeKey, input.target);
    const { root } = destination;

    const messages = chunkMarkdownMessages(input.markdown ?? "");
    if (messages.length === 0 && input.files?.length) {
      messages.push({ text: "", facets: [], suppressedEmbeds: [] });
    }
    if (messages.length === 0 && !input.resolve) {
      throw new Error("A response needs a message or resolve: true.");
    }
    if (input.resolve) {
      if (root.kind === "status") throw new Error("Only escalations can be resolved.");
      if (root.record.kind !== "agent_escalation") {
        throw new Error("Host prompts close automatically once answered.");
      }
    }

    const { channelRef, parent } = await this.#placeFor(
      destination,
      messages[0],
      input.openThread ?? true,
    );
    const rkeys = await this.#sendAliased(root, channelRef, messages, parent, input.files);
    if (rkeys.length > 0) {
      if (root.kind === "status") this.#touchAnchor(keyOf(root));
      // An update that went quiet is no longer watched, but may now get an answer.
      if (channelRef === root.record.threadSpaceRef && this.#isActive(root)) {
        this.#watchThread(channelRef);
      }
    }

    const resolved = input.resolve ? await this.resolveEscalation(keyOf(root)) : false;
    return {
      targetKind: root.kind === "escalation" ? "escalation" : "update",
      rootRkey: keyOf(root),
      rkeys,
      channelRef,
      inThread: isThreadSpace(channelRef),
      resolved,
    };
  }

  /** The latest responses to a scope, or to one of its escalations or updates, oldest first. */
  listResponses(
    scopeKey: string,
    options: { target?: string; limit?: number } = {},
  ): InboundResponseRecord[] {
    const { target, limit = DEFAULT_LISTED_RESPONSES } = options;
    const filter = { limit: Math.min(MAX_LISTED_RESPONSES, Math.max(1, limit)) };
    if (!target) return this.#store.listResponses(scopeKey, filter);

    const root = this.#rootInScope(scopeKey, target) ?? this.#aliasInScope(scopeKey, target)?.root;
    const targetRkey = root
      ? keyOf(root)
      : this.#store.getResponse(scopeKey, target)?.targetRkey;
    if (!targetRkey) throw unknownTarget(target);
    return this.#store.listResponses(scopeKey, { ...filter, targetRkey });
  }

  /** Reacts to a response, or to one of the bot's own messages. */
  async reactToMessage(input: ReactInput): Promise<ReactResult> {
    const emoji = input.emoji.trim();
    if (!emoji) throw new Error("An emoji is required.");

    const { message, targetKind } = this.#reactable(input.scopeKey, input.target);
    await this.#client.react(message, emoji);
    return { targetKind, rkey: message.rkey };
  }

  #reactable(
    scopeKey: string,
    key: string,
  ): { message: MessageAnchor; targetKind: ReactResult["targetKind"] } {
    const response = this.#store.getResponse(scopeKey, key);
    if (response) {
      const { channelRef: space, authorDid: did, rkey } = response;
      return { message: { space, did, rkey }, targetKind: "response" };
    }
    const alias = this.#aliasInScope(scopeKey, key)?.alias;
    if (alias) {
      const message = { space: alias.channelRef, ...this.#own(alias.replyRkey) };
      return { message, targetKind: "reply" };
    }
    const root = this.#rootInScope(scopeKey, key);
    if (!root) throw new Error(`No message with key "${key}" belongs to this thread.`);
    return {
      message: { space: root.record.channelRef, ...this.#own(keyOf(root)) },
      targetKind: root.kind === "escalation" ? "escalation" : "update",
    };
  }

  #destinationOf(scopeKey: string, key: string): Destination {
    const response = this.#store.getResponse(scopeKey, key);
    const answered = response && this.#rootInScope(scopeKey, response.targetRkey);
    if (answered) {
      const { channelRef, authorDid: did, rkey } = response;
      return { root: answered, place: { channelRef, parent: { did, rkey } } };
    }

    const reply = this.#aliasInScope(scopeKey, key);
    if (reply) {
      const { root, alias } = reply;
      const { channelRef, replyRkey: rkey } = alias;
      return isThreadSpace(channelRef)
        ? { root, place: { channelRef, parent: this.#own(rkey) } }
        : { root, threadOn: { space: channelRef, rkey } };
    }

    const root = this.#rootInScope(scopeKey, key);
    if (!root) throw unknownTarget(key);
    return { root, threadOn: { space: root.record.channelRef, rkey: key } };
  }

  /** Settles where a reply goes. Opens a thread only when there is a message to put in it. */
  async #placeFor(
    destination: Destination,
    message: RichMessage | undefined,
    openThread: boolean,
  ): Promise<ReplyPlace> {
    if ("place" in destination) return destination.place;
    const { root, threadOn } = destination;
    const inline = { channelRef: threadOn.space, parent: this.#own(threadOn.rkey) };
    const { threadSpaceRef } = root.record;
    if (!message || !openThread) {
      return threadSpaceRef ? { channelRef: threadSpaceRef } : inline;
    }
    try {
      return { channelRef: await this.#ensureRootThread(root, threadOn, message.text) };
    } catch (error) {
      // The bot may lack `thread.create`. The reply matters more than where it is.
      this.#logger.warn("couldn't open a thread for a reply, using an inline reply", fields(error));
      return inline;
    }
  }

  /** Finds a scope's escalation or update. Another scope's counts as unknown. */
  #rootInScope(scopeKey: string, rkey: string): Target | null {
    const root = this.#rootByKey(rkey);
    return root?.record.scopeKey === scopeKey ? root : null;
  }

  #aliasInScope(scopeKey: string, rkey: string): { alias: ReplyAliasRecord; root: Target } | null {
    const alias = this.#store.getReplyAlias(rkey);
    const root = alias && this.#rootInScope(scopeKey, alias.targetRkey);
    return root ? { alias, root } : null;
  }

  #own(rkey: string): MessageKey {
    return { did: this.#client.did, rkey };
  }

  async #escalate(input: EscalateInput): Promise<EscalateResult> {
    // Checked without the mentions, which would otherwise go out on their own.
    if (chunkMarkdownMessages(input.markdown).length === 0) {
      throw new Error("an escalation needs some text");
    }
    const channel = await this.#requireChannel(input.escalationsChannel);
    const wantsRoles = (input.mentionRoles?.length ?? 0) > 0;
    const { users, roles, warnings } = await this.#directory.resolveMentionTargets({
      users: input.mentionUsers ?? [],
      roles: input.mentionRoles ?? [],
      escalationsChannelCanMentionRoles:
        wantsRoles && (await this.#canMentionRoles(channel.ref)),
    });

    const targets = [...users, ...roles];
    const header = targets.flatMap((target, i) => (i === 0 ? [target] : [" ", target]));
    const [first, ...rest] = chunkMarkdownMessages(input.markdown, undefined, { header });
    if (!first) throw new Error("an escalation needs some text");
    const escalationRkey = await this.sendDirect(channel.ref, first, { files: input.files });

    const escalation: EscalationRecord = {
      escalationRkey,
      scopeKey: input.scopeKey,
      channelRef: channel.ref,
      channelName: channel.name,
      projectChannelRef: null,
      projectChannelName: null,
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
      await this.#sendAliased(
        { kind: "escalation", record: escalation },
        channel.ref,
        rest,
        this.#own(escalationRkey),
      );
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

  /** Counts as activity, so an old update keeps accepting replies. */
  #touchAnchor(anchorRkey: string): void {
    const anchor = this.#store.getAnchor(anchorRkey);
    if (anchor) this.#store.saveAnchor({ ...anchor, updatedAt: this.#now() });
  }

  async #sendAll(
    channelRef: string,
    messages: readonly RichMessage[],
    parent?: MessageKey,
  ): Promise<void> {
    for (const message of messages) await this.sendDirect(channelRef, message, { parent });
  }

  /** Sends replies that stand in for `target`, so that answers to them reach it. */
  async #sendAliased(
    target: Target,
    channelRef: string,
    messages: readonly RichMessage[],
    parent?: MessageKey,
    files?: OutgoingFile[],
  ): Promise<string[]> {
    const rkeys: string[] = [];
    for (const [index, message] of messages.entries()) {
      const replyRkey = await this.sendDirect(channelRef, message, {
        parent,
        ...(index === 0 ? { files } : {}),
      });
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

  /** Returns the root's thread, opening one if needed. Concurrent calls share one thread. */
  #ensureRootThread(
    root: Target,
    anchor: { space: string; rkey: string },
    fallbackTitle: string,
  ): Promise<string> {
    const key = keyOf(root);
    const pending = this.#creatingThreads.get(key);
    if (pending) return pending;

    const ensured = this.#openRootThread(key, anchor, fallbackTitle).finally(() =>
      this.#creatingThreads.delete(key),
    );
    this.#creatingThreads.set(key, ensured);
    return ensured;
  }

  async #openRootThread(
    key: string,
    anchor: { space: string; rkey: string },
    fallbackTitle: string,
  ): Promise<string> {
    const root = this.#rootByKey(key);
    if (!root) throw unknownTarget(key);
    const { channelRef, threadSpaceRef } = root.record;
    if (threadSpaceRef !== null) {
      if (this.#isActive(root)) this.#watchThread(threadSpaceRef);
      return threadSpaceRef;
    }

    // Someone may have opened a thread that no live event told us about.
    const listed = await this.#client.listThreads(channelRef);
    const existing = listed.find((thread) => {
      const target = this.#targetOfThread(thread);
      return target?.kind === root.kind && keyOf(target) === key;
    });
    if (existing) {
      // Delivered on the side: a host that answers one of the messages with a
      // reply of its own would otherwise wait for this very call.
      this.#background("deliver a thread's messages", this.#adoptThread(existing));
      return existing.space;
    }

    const title =
      root.kind === "status"
        ? (root.record.threadTitle ?? fallbackTitle)
        : fallbackTitle.trim() || DEFAULT_ESCALATION_THREAD_TITLE;
    const created = await this.#client.createThread({
      spaceDid: this.#directory.spaceDid,
      channelRef: anchor.space,
      name: makeThreadTitle(title),
      anchor: { space: anchor.space, ...this.#own(anchor.rkey) },
    });
    this.#bindThread(created);
    // A thread that someone opened in the meantime wins, because that one is watched.
    return this.#rootByKey(key)?.record.threadSpaceRef ?? created.space;
  }

  /** Binds a thread, and delivers what people already wrote in it. */
  async #adoptThread(thread: ThreadInfo): Promise<void> {
    if (this.#bindThread(thread)) await this.#backfill(thread.space, null);
  }

  /** Links a thread to the message it hangs under. Returns whether the link is new. */
  #bindThread(thread: ThreadInfo): boolean {
    const target = this.#targetOfThread(thread);
    if (!target || !this.#isActive(target)) return false;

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
    return this.#rootByKey(this.#store.getReplyAlias(messageRkey)?.targetRkey ?? messageRkey);
  }

  #rootByKey(rkey: string): Target | null {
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

    let response: InboundResponseRecord | null = null;
    let rejected = false;
    try {
      if (isForAgent(found)) {
        response = this.#responseTo(found, message);
        // An agent in the middle of a turn can use the response before the host call returns.
        this.#storeResponse(response);
      }
      const match = {
        ...found,
        displayLocation: displayLocation(found),
        ...(response ? { responseId: response.responseId } : {}),
      };
      const result = await this.#onInboundReply(match, message);
      if (result?.outcome === "validation_error") {
        rejected = true;
        if (response) this.#discardResponse(response);
        await this.#sendAliased(
          targetOf(found),
          message.channelRef,
          chunkMarkdownMessages(result.hint),
          { did: message.authorDid, rkey: message.rkey },
        );
      }
    } catch (error) {
      if (response && !rejected) this.#discardResponse(response);
      this.#store.releaseReplyClaim(replyKey);
      this.#keepForRetry(replyKey, message);
      this.#logger.error("couldn't deliver a reply", fields(error, { replyKey }));
      return "failed";
    }

    if (response && !rejected) this.#countAsActivity(response);
    this.#store.markReplyDelivered(replyKey);
    this.#unsettled.delete(replyKey);
    if (isThreadSpace(message.channelRef)) {
      this.#advanceCursor(message.channelRef, message.placement);
    }
    if (rejected) return "rejected";
    this.#react({ space: message.channelRef, did: message.authorDid, rkey: message.rkey });
    return "delivered";
  }

  #responseTo(found: UnlocatedMatch, message: IncomingMessage): InboundResponseRecord {
    const root = targetOf(found);
    const { scopeKey, channelName } = root.record;
    return {
      responseId: this.#responseIdFor(scopeKey, message),
      uri: replyKeyOf(message),
      rkey: message.rkey,
      scopeKey,
      channelRef: message.channelRef,
      channelName,
      inThread: isThreadSpace(message.channelRef),
      authorDid: message.authorDid,
      authorHandle: message.authorHandle,
      text: message.text,
      createdAt: message.createdAt,
      receivedAt: this.#now(),
      targetKind: root.kind === "escalation" ? "escalation" : "update",
      targetRkey: keyOf(root),
      parentRkey: message.parentRkey,
      attachmentCount: message.attachmentCount,
    };
  }

  /** Record keys are only unique per author, so one that is taken gets a suffix. */
  #responseIdFor(scopeKey: string, message: IncomingMessage): string {
    const uri = replyKeyOf(message);
    const known = this.#store.getResponse(scopeKey, uri);
    if (known?.uri === uri) return known.responseId;

    const { rkey } = message;
    let taken = [...this.#unsettled].some(
      ([key, other]) => key !== uri && other.message.rkey === rkey,
    );
    try {
      taken ||= this.#store.getResponse(scopeKey, rkey) !== null;
    } catch {
      taken = true; // Several responses share the key already.
    }
    return taken ? `${rkey}-${createHash("sha256").update(uri).digest("hex").slice(0, 4)}` : rkey;
  }

  /** The agent should get a reply even when it can't be stored. */
  #storeResponse(response: InboundResponseRecord): void {
    try {
      this.#store.saveResponse(response);
    } catch (error) {
      this.#logger.error("couldn't store a response", fields(error, { uri: response.uri }));
    }
  }

  /** Takes back a response that the host failed to deliver or rejected. */
  #discardResponse(response: InboundResponseRecord): void {
    try {
      this.#store.deleteResponse(response.uri);
    } catch (error) {
      this.#logger.error("couldn't remove a response", fields(error, { uri: response.uri }));
    }
  }

  /** The agent has the reply by now, so a failure here must not deliver it again. */
  #countAsActivity(response: InboundResponseRecord): void {
    if (response.targetKind !== "update") return;
    try {
      this.#touchAnchor(response.targetRkey);
    } catch (error) {
      this.#logger.error("couldn't update an anchor", fields(error, { uri: response.uri }));
    }
  }

  #keepForRetry(replyKey: string, message: IncomingMessage): void {
    this.#unsettled.set(replyKey, { message, failed: true });
    this.#onDeliveryFailed();
  }

  /** Finds what a message answers. Open escalations come before status updates. */
  #match(message: IncomingMessage): UnlocatedMatch | null {
    const { channelRef, parentRkey, parentAuthorDid } = message;
    const toBot = parentAuthorDid === this.#client.did;
    const parentKey = toBot ? parentRkey : null;
    const alias = parentKey ? this.#store.getReplyAlias(parentKey) : null;
    const aliased = (kind: ReplyAliasRecord["targetKind"]) =>
      alias?.targetKind === kind ? alias.targetRkey : null;

    // A reply to an earlier response continues the same conversation.
    const answered =
      parentRkey && parentAuthorDid && !toBot
        ? this.#store.findResponseByMessage(channelRef, parentAuthorDid, parentRkey)
        : null;
    const continued = (kind: InboundResponseRecord["targetKind"]) =>
      answered?.targetKind === kind ? answered.targetRkey : null;

    const escalationKey = aliased("escalation") ?? continued("escalation");
    const escalations: [MatchVia, EscalationRecord | null][] = [
      ["thread", this.#store.findEscalationByThread(channelRef)],
      ["direct_reply", parentKey ? this.#store.getEscalation(parentKey) : null],
      ["alias_reply", escalationKey ? this.#store.getEscalation(escalationKey) : null],
    ];
    for (const [via, escalation] of escalations) {
      if (escalation?.status === "open") return { kind: "escalation", escalation, via };
    }

    const anchorKey = aliased("anchor") ?? continued("update");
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

  /** Reactions are a courtesy. They neither delay nor fail what they acknowledge. */
  #react(target: MessageAnchor): void {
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

const makeThreadTitle = (text: string): string => {
  const firstLine = text.trim().split("\n")[0]?.trim();
  return truncateUtf8(firstLine || DEFAULT_THREAD_TITLE, MAX_THREAD_TITLE_BYTES).trim();
};

/** Channel name only: omits thread titles so auto-titled Colibri threads don't bloat prompts. */
const displayLocation = (match: UnlocatedMatch): string =>
  `#${match.kind === "escalation" ? match.escalation.channelName : match.anchor.channelName}`;

/** Whether a reply is for the agent to read, rather than an answer to a host's prompt. */
const isForAgent = (match: UnlocatedMatch): boolean =>
  match.kind === "status" || match.escalation.kind === "agent_escalation";

const unknownTarget = (key: string): Error =>
  new Error(`No response, escalation, or update with key "${key}" belongs to this thread.`);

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
