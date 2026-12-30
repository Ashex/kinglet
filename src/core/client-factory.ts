import {
  appViewServiceRef,
  asSpaceRef,
  canonicalSpaceUri,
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
import {
  MAX_INBOUND_FILE_BYTES,
  detectMimeType,
  formatByteSize,
  readBoundedResponse,
  sanitizeFilename,
} from "./media.js";
import type {
  ColibriClientLike,
  CoordinatorLiveEvent,
  DownloadAttachmentOptions,
  DownloadedAttachment,
  InboundMatch,
  IncomingAttachment,
  IncomingMessage,
} from "./types.js";

const DEFAULT_APPVIEW_ORIGIN = "https://api.colibri.social";
const BLOB_GET_NSID = "social.colibri.beta.blob.get";
const BLOB_GET_PATH = `/xrpc/${BLOB_GET_NSID}`;
const DOWNLOAD_TIMEOUT_MS = 30_000;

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
export function adaptColibriClient(
  client: ColibriClient,
  deps: { fetch?: typeof fetch } = {},
): ColibriClientLike {
  const httpFetch = deps.fetch ?? globalThis.fetch;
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
        files: (files ?? []).map(({ file, alt, spoiler }) => ({
          file,
          ...(alt ? { alt } : {}),
          ...(spoiler ? { spoiler: true } : {}),
        })),
      });
      // A send that turns out to have landed earlier settles without a message.
      return { rkey: result.message?.rkey ?? rekeyed ?? rkey };
    },

    async downloadAttachment(
      attachment: IncomingAttachment,
      options: DownloadAttachmentOptions = {},
    ): Promise<DownloadedAttachment> {
      const maxBytes = options.maxBytes ?? MAX_INBOUND_FILE_BYTES;
      if (attachment.size !== null && attachment.size > maxBytes) {
        throw new Error(`attachment exceeds ${formatByteSize(maxBytes)} limit`);
      }

      const appView = new URL(client.transport?.appView ?? DEFAULT_APPVIEW_ORIGIN);
      let target: URL;
      try {
        target = new URL(attachment.url, appView);
      } catch {
        throw new Error("attachment has an invalid URL");
      }
      if (target.origin !== appView.origin) {
        throw new Error("refused attachment from an untrusted origin");
      }

      const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;

      const did = target.searchParams.get("did");
      const cid = target.searchParams.get("cid");
      const space = target.searchParams.get("space");
      const isBlobProxy = target.pathname === BLOB_GET_PATH && Boolean(did && cid);
      const canFetchDirectly = !isBlobProxy || target.searchParams.has("sig");

      let bytes: Uint8Array | undefined;
      let responseMime: string | null = null;

      if (canFetchDirectly) {
        const response = await httpFetch(target, { redirect: "error", signal });
        if (response.ok) {
          responseMime = response.headers.get("content-type");
          bytes = await readBoundedResponse(response, maxBytes);
        } else if (isBlobProxy && (response.status === 401 || response.status === 403)) {
          void response.body?.cancel();
        } else {
          void response.body?.cancel();
          throw new Error(`attachment download failed (HTTP ${response.status})`);
        }
      }

      if (!bytes) {
        if (!isBlobProxy || !did || !cid) {
          throw new Error("attachment download failed");
        }
        const session = client.transport?.session;
        if (typeof session?.fetchHandler !== "function") {
          throw new Error("authenticated attachment download is unavailable");
        }
        const query = new URLSearchParams({ did, cid });
        if (space) query.set("space", canonicalSpaceUri(space));
        const appViewDid =
          client.transport.appViewDid ?? `did:web:${appView.host}`;
        const response = await session.fetchHandler(`${BLOB_GET_PATH}?${query}`, {
          method: "GET",
          headers: new Headers({ "atproto-proxy": appViewServiceRef(appViewDid) }),
          signal,
        });
        if (!response.ok) {
          void response.body?.cancel();
          throw new Error(`attachment download failed (HTTP ${response.status})`);
        }
        responseMime = response.headers.get("content-type");
        bytes = await readBoundedResponse(response, maxBytes);
      }

      const mimeType = detectMimeType(bytes, attachment.name, attachment.mimeType || responseMime);
      return { bytes, mimeType, name: sanitizeFilename(attachment.name, mimeType) };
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
  const attachments: IncomingAttachment[] = (view.attachments ?? []).map((item) => ({
    url: item.url,
    name: item.name ?? null,
    mimeType: item.mimeType ?? "application/octet-stream",
    size: typeof item.size === "number" ? item.size : null,
    width: typeof item.width === "number" ? item.width : null,
    height: typeof item.height === "number" ? item.height : null,
    spoiler: Boolean(item.spoiler),
    alt: item.alt ?? null,
  }));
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
    attachmentCount: attachments.length,
    attachments,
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

/** Frames a human's reply for an agent with minimal context. */
export function formatInboundPrompt(
  match: InboundMatch,
  message: IncomingMessage,
  options: { attachmentNotes?: readonly string[] } = {},
): string {
  const handle = message.authorHandle;
  const author = handle && handle !== "handle.invalid" ? `@${handle}` : message.authorDid;
  const id = inFrame(match.responseId ?? message.rkey);
  const subject =
    match.kind === "escalation"
      ? `escalation ${match.escalation.escalationRkey}`
      : `update ${match.anchor.anchorRkey}`;
  const notes =
    options.attachmentNotes !== undefined
      ? options.attachmentNotes
      : message.attachmentCount > 0
        ? [`(${message.attachmentCount} attachment${message.attachmentCount === 1 ? "" : "s"}, not included here)`]
        : [];

  return [
    `[Colibri reply ${id} from ${inFrame(author)} in ${inFrame(match.displayLocation)}] Re: ${subject}`,
    message.text.trim(),
    ...notes,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Anyone who can name a thread controls this text, so it must not close the frame. */
const inFrame = (value: string): string => value.replace(/[\s\p{C}]+/gu, " ").replace(/[[\]]/g, "");
