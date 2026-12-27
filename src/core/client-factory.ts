import {
  asSpaceRef,
  isThreadSpace,
  isVisibleParent,
  nextTid,
  parseSpaceRecordUri,
} from "@colibri-social/lib";
import {
  ColibriClient,
  type Did,
  type KeyValueStore,
  type LiveEvent,
  type LoginOptions,
  type MessageView,
  type Permission,
  TEXT_CHANNEL,
  placementOf,
} from "@colibri-social/sdk";
import type {
  ColibriClientLike,
  CoordinatorLiveEvent,
  InboundMatch,
  IncomingMessage,
} from "./types.js";

type OutboxOp = Parameters<ColibriClient["outbox"]["enqueue"]>[0];
type OutboxResult = Awaited<ReturnType<ColibriClient["outbox"]["enqueue"]>["settled"]>;

export interface ConnectOptions {
  identifier: string;
  /** The account main password — ATProto Spaces do not support app passwords. */
  password: string;
  /** The Space to receive events from. Leave it out to sign in without any, such as to join one. */
  spaceDid?: string;
  appView?: string;
  /** Keeps the session and catch-up cursors. Pass a persistent store to reuse them. */
  store?: KeyValueStore;
  /** Labels the profile as a bot. Pass `false` once that has been done. */
  bot?: boolean;
  timeoutMs?: number;
}

export async function connectColibri(options: ConnectOptions): Promise<ColibriClientLike> {
  const { spaceDid, timeoutMs, ...login } = options;
  const loginOptions: LoginOptions = {
    ...login,
    timeout: timeoutMs,
    watch: spaceDid ? [spaceDid] : "none",
    catchUp: true,
  };
  return adaptColibriClient(await ColibriClient.login(loginOptions));
}

const HANDLED_EVENTS: ReadonlySet<string> = new Set<CoordinatorLiveEvent["$type"]>([
  "threadEvent",
  "threadRemovedEvent",
  "memberJoinEvent",
  "memberUpdateEvent",
  "memberLeaveEvent",
  "memberRolesEvent",
  "roleEvent",
  "roleRemovedEvent",
  "rolesInvalidatedEvent",
  "channelEvent",
  "channelRemovedEvent",
]);

const isHandledEvent = (
  event: LiveEvent,
): event is Extract<LiveEvent, { $type: CoordinatorLiveEvent["$type"] }> =>
  HANDLED_EVENTS.has(event.$type);

/** Adapts a signed-in SDK client to what the core needs. */
export function adaptColibriClient(client: ColibriClient): ColibriClientLike {
  let markClosed: () => void = () => {};
  const closed = new Promise<never>((_resolve, reject) => {
    markClosed = () => reject(new Error("the Colibri client was closed"));
  });
  closed.catch(() => {});

  /** Runs a write through the outbox and reports the last key a send was given. */
  const write = async (op: OutboxOp): Promise<{ result: OutboxResult; rekeyed?: string }> => {
    const { outbox } = client;
    let rekeyed: string | undefined;
    const ticket = outbox.enqueue(op);
    const stop = outbox.subscribe((event) => {
      if (event.type !== "rekeyed" || event.entry.seq !== ticket.seq) return;
      if (event.entry.op.t === "send") rekeyed = event.entry.op.rkey;
    });

    try {
      // Tickets never settle once the outbox is disposed.
      return { result: await Promise.race([ticket.settled, closed]), rekeyed };
    } catch (error) {
      outbox.discard(ticket.seq);
      throw error;
    } finally {
      stop();
    }
  };

  return {
    did: client.did,

    async sendViaOutbox({ channelRef, text, facets, suppressedEmbeds, parent, files }) {
      const rkey = nextTid();
      const { result, rekeyed } = await write({
        t: "send",
        channel: asSpaceRef(channelRef),
        rkey,
        text,
        ...(facets?.length ? { facets } : {}),
        ...(suppressedEmbeds?.length ? { suppressedEmbeds } : {}),
        ...(parent ? { parent: parent.rkey, parentAuthor: parent.did as Did } : {}),
        files: (files ?? []).map((file) => ({ file })),
      });
      // A send that turns out to have landed earlier settles without a message.
      return { rkey: result.message?.rkey ?? rekeyed ?? rkey };
    },

    async react({ space, did, rkey }, emoji) {
      await write({
        t: "react",
        channel: asSpaceRef(space),
        rkey,
        emoji,
        add: true,
        author: did as Did,
      });
    },

    async joinSpace(invite) {
      const { space, status } = await client.join(invite);
      return { spaceDid: space.did, status };
    },

    listChannels: (spaceDid) => client.space(spaceDid).channels(),

    createChannel: (spaceDid, { name, description, categoryRkey }) =>
      client.space(spaceDid).createChannel({
        type: TEXT_CHANNEL,
        name,
        ...(description ? { description } : {}),
        ...(categoryRkey ? { category: categoryRkey } : {}),
      }),

    async canInChannel(channelRef, permission) {
      // The AppView has no channel view for a thread.
      if (isThreadSpace(channelRef)) {
        throw new TypeError(`permissions can't be checked in a thread: ${channelRef}`);
      }
      const channel = client.channel(channelRef);
      if (!channel.view) await channel.fetch();
      return channel.can(permission as Permission);
    },

    listMembers: (spaceDid, paging) => client.spaces.members.list(spaceDid as Did, paging),
    listRoles: (spaceDid) => client.space(spaceDid).roles(),

    listThreadsInSpace: (spaceDid) => client.spaces.threads.inSpace(spaceDid),
    listThreads: (channelRef) => client.spaces.threads.list(asSpaceRef(channelRef)),
    getThread: (threadSpaceRef) => client.spaces.threads.get(asSpaceRef(threadSpaceRef)),
    createThread: ({ spaceDid, channelRef, name, anchor }) =>
      client.spaces.threads.create({
        community: spaceDid as Did,
        channel: asSpaceRef(channelRef),
        name,
        anchor: {
          space: asSpaceRef(anchor.space),
          did: anchor.did as Did,
          rkey: anchor.rkey,
        },
      }),

    async listMessages({ channelRef, ...paging }) {
      const page = await client.messages.list({ channel: asSpaceRef(channelRef), ...paging });
      return {
        items: page.items.map((view) => toIncomingMessage(view)),
        ...(page.cursor ? { cursor: page.cursor } : {}),
      };
    },

    onMessage: (listener) =>
      client.on("message", (message) => listener(toIncomingMessage(message.view))),
    subscribeLive: (listener) =>
      client.live.subscribe((event) => {
        if (isHandledEvent(event)) listener(event);
      }),
    onLiveEpoch: (listener) =>
      client.live.on("epoch", (epoch) => {
        // The epoch is undefined while the socket is down.
        if (epoch !== undefined) listener(epoch);
      }),
    watchChannel: (channelRef) => client.live.watch({ channels: [channelRef] }),

    drainOutbox: (deadlineMs) => client.outbox.drain(deadlineMs),
    close() {
      client.close();
      markClosed();
    },
  };
}

export function toIncomingMessage(view: MessageView): IncomingMessage {
  const { author } = view;
  const parent = parentOf(view);
  return {
    uri: view.uri,
    rkey: view.rkey,
    channelRef: view.channel,
    authorDid: author.did,
    authorHandle: author.handle,
    text: view.text,
    placement: placementOf(view),
    createdAt: view.createdAt,
    parentRkey: parent?.rkey ?? null,
    parentAuthorDid: parent?.did ?? null,
    attachmentCount: view.attachments.length,
    bridged: isBridged(view),
  };
}

/**
 * The AppView marks the author when a bridge relays for them. `bridged` is what
 * the records themselves carry, in case a view ever passes that on instead.
 */
const isBridged = (view: MessageView & { bridged?: unknown }): boolean =>
  Boolean(view.author.bridge) || Boolean(view.bridged);

function parentOf({ parent }: MessageView): { did: string; rkey: string } | null {
  if (!parent) return null;
  if (isVisibleParent(parent)) return { did: parent.author.did, rkey: parent.rkey };
  // A deleted parent has no author, but its URI still names one.
  const record = "uri" in parent ? parseSpaceRecordUri(String(parent.uri)) : undefined;
  return record ? { did: record.author, rkey: record.rkey } : null;
}

/** Frames a human's reply for an agent, with where it came from. */
export function formatInboundPrompt(match: InboundMatch, message: IncomingMessage): string {
  const handle = message.authorHandle;
  const author = handle && handle !== "handle.invalid" ? `@${handle}` : message.authorDid;
  const subject =
    match.kind === "escalation"
      ? `escalation ${match.escalation.escalationRkey}`
      : `status update ${match.anchor.anchorRkey}`;
  const { attachmentCount: files } = message;

  return [
    `[Colibri reply from ${inFrame(author)} in ${inFrame(match.displayLocation)}] Re: ${subject}`,
    message.text.trim(),
    ...(files > 0 ? [`(${files} attachment${files === 1 ? "" : "s"}, not included here)`] : []),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Anyone who can name a thread controls this text, so it must not close the frame. */
const inFrame = (value: string): string => value.replace(/[\s\p{C}]+/gu, " ").replace(/[[\]]/g, "");
