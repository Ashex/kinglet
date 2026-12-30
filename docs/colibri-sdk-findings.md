# Colibri SDK findings

How the Colibri SDK packages behave where their types, comments or docs don't tell you, and what this repository does about it. Read it before you change `src/core/client-factory.ts`, `src/core/coordinator.ts` or anything that stores SDK state.

The findings apply to the exact versions in [Packages](#packages), checked on 2026-12-27. The SDK is experimental, so check them again when you upgrade: see [Recheck after an upgrade](#recheck-after-an-upgrade).

## How to read this document

- **Paths** that start with `@colibri-social/` are inside `node_modules`. Paths that start with `src/` belong to this repository.
- **Lexicon paths** are shortened: `lexicons:channel/defs.json` means `@colibri-social/lexicons/lexicons/social/colibri/beta/channel/defs.json`.
- **Evidence** is the published source, unless a finding is marked:
  - *Tested*: also confirmed by running the installed `dist/` code against stubs.
  - *Docs*: stated by Colibri's documentation or a lexicon description. The AppView (Colibri's server) enforces it, so the packages can't prove it.

Nothing here was tested against a live AppView.

## The findings that lose data

These fail without an error your code would see.

| Finding | What you lose | Details |
| --- | --- | --- |
| Watching a Space doesn't watch its threads | Every live message in a thread | [Threads need their own subscription](#threads-need-their-own-subscription) |
| Catch-up skips threads | Every thread message sent while offline | [Catch-up skips threads](#catch-up-skips-threads) |
| Catch-up moves its cursor before handlers finish | Messages in progress during a crash | [The cursor moves on receipt](#the-cursor-moves-on-receipt) |
| A failed or capped catch-up still moves the cursor | The older part of a channel backlog | [A partial catch-up leaves a gap](#a-partial-catch-up-leaves-a-gap) |
| `Channel.send()` can return an outdated key | The link between a message and its replies | [`send()` can return an outdated key](#send-can-return-an-outdated-key) |
| Two `FileStore` instances overwrite each other | The current refresh token | [`FileStore` can't be shared](#filestore-cant-be-shared) |

## Packages

| Package | Version | Source | Contents |
| --- | --- | --- | --- |
| `@colibri-social/sdk` | 0.2.0 | `colibri-social/colibri.social`, `packages/sdk` | `ColibriClient` and its layers: transport, live events, records, outbox, Spaces |
| `@colibri-social/lib` | 0.4.0 | `colibri-social/colibri.social`, `packages/lib` | Space references, TIDs (time-ordered record keys), markdown, errors |
| `@colibri-social/lexicons` | 2.53.2 | `colibri-social/api`, `packages/lexicons` | Lexicon JSON, and the types generated from it |

- **Node.js**: the SDK declares `node >= 22`. This repository's `package.json` requires the same.
- **Stability**: the SDK README says minor versions can contain breaking changes until 1.0. This repository pins `sdk` and `lib` to exact versions for that reason. `lexicons` arrives through their `^2.53.2` range, so only `package-lock.json` holds it in place.
- **Source and build**: `sdk` and `lib` publish both `src/` and `dist/`. Imports resolve to `dist/`. `lexicons` publishes only `dist/` and `lexicons/`.
- **Not the same as `colibri-js`**: [`colibri-social/colibri-js`](https://github.com/colibri-social/colibri-js) is a separate bot library, built on `@atcute/*` packages. The SDK uses `@atproto/api`. Nothing in this document applies to `colibri-js`.

## Authentication and sessions

### App passwords don't work

**Finding (Docs).** Use the account's main password, or an OAuth `Agent`. Reading a Space needs a token from `com.atproto.space.getDelegationToken`, which requires full account access. App passwords don't have it, according to [ATproto Spaces](https://colibri.social/docs/developers/architecture/spaces) and [Building a Bot](https://colibri.social/docs/developers/bots/building-a-bot).

The package still says otherwise. These mentions are outdated:

- the quick start in `@colibri-social/sdk/README.md`
- the comments on `LoginOptions.password` and `ColibriClient.login` in `@colibri-social/sdk/src/client/client.ts`
- the `APP_PASSWORD` variable in that file's class example

**Impact.** Someone who follows the README sets up an account that can't use Spaces.

**In this repository.** `ConnectOptions` in `src/core/client-factory.ts`, the README and `PLUGIN_OVERVIEW.md` all ask for the main password. It gives full access to the account, so `src/omp/config.ts` accepts it only from the credentials file or the environment.

### `FileStore` can't be shared

**Finding.** `passwordAgent` in `@colibri-social/sdk/src/client/password-session.ts` saves the session under `colibri.session.v1:<identifier>`. The identifier is trimmed, lowercased and stripped of a leading `@`. Each token refresh replaces the saved `refreshJwt`.

`FileStore` in `@colibri-social/sdk/src/file-store.ts` wasn't made for more than one instance per file (Tested):

- It reads the file once, in its constructor.
- Each change writes its whole in-memory map to a temporary file and renames that into place.
- The last writer therefore wins, and restores its old copy of every key it didn't change.

It writes the file with mode `0600`, but creates missing folders without a mode. With a umask of `022`, the folder is `0755` (Tested).

**Impact.** One process can put back a refresh token that another has already used. The next login then fails to resume, deletes the saved session and signs in with the password again. Other users can also list the folder.

**In this repository.**

- **BB**: `BbStorage` in `src/bb/storage.ts` creates the folder with `0700`. `sdkStore()` opens a new `FileStore` for each connection and keeps only session keys in it. Everything else goes to SQLite.
- **OMP**: several processes can run at once, so `acquireAuthSlot` in `src/omp/session-store.ts` gives each its own locked session file. `PrivateFileStore` stops writing before the lock is released.

### `login()` does more than sign in

**Finding.** `ColibriClient.login` signs in, labels the profile, then waits for the live connection. The constructor does none of that.

| | `ColibriClient.login(options)` | `new ColibriClient({ agent, store })` |
| --- | --- | --- |
| Session | Signs in with a password, or resumes from `store` | Uses the `Agent` you pass |
| Bot label | Added unless `bot: false` | Never added |
| Live connection | Opened before it resolves, 30-second timeout by default | Opened by the first `on()`, `connect()` or use of `live` |

The label is a write to the account's public repository. `markAsBot` in `@colibri-social/sdk/src/client/bot-label.ts` adds the self-label `bot` to `social.colibri.beta.actor.profile/self`, and creates that record if needed. If the label is already there, it only reads the record.

**Impact.** Each login costs at least one extra request. A label that can't be written is tried twice, then logged. Login still succeeds.

**In this repository.** `connectColibri` uses `login()` and passes `bot` through. OMP signs in often, so `rememberBotLabel` in `src/omp/session-store.ts` records labeled accounts, and `src/omp/runtime.ts` then passes `bot: false`. BB leaves the default on.

### Space data can live in two places

**Finding.** Some hosts (PDSes) can't store Spaces yet. The AppView stores those accounts' Space records instead. `Records` hides the difference:

| `HostMode` | Space records go to | Methods |
| --- | --- | --- |
| `native` | The account's PDS | `com.atproto.space.*` |
| `polyfill` | The AppView | `social.colibri.beta.polyfill.*` |
| `migrating` | The AppView, except for Spaces already moved | Both |

`HostMode` asks the AppView on first use. If that fails, it assumes `native` for that call and asks again on the next one. When a server answers that it doesn't hold the data, `SpaceRouter` refreshes the mode and tries once more. See `host-mode.ts`, `router.ts` and `space.ts` in `@colibri-social/sdk/src/records/`.

**Impact.** A direct call to `com.atproto.space.*` fails for accounts in `polyfill` mode.

**In this repository.** `src/core/client-factory.ts` never calls either set of methods. Keep it that way: write through the outbox, or `client.records.space`.

## Live events

### Threads need their own subscription

**Finding.** A thread is its own space, of type `social.colibri.beta.channel.thread`. The `watch: [spaceDid]` option reaches `startAutoWatch` in `@colibri-social/sdk/src/live/auto-watch.ts`, which only calls `mesh.watch({ communities })`. The AppView sends nothing for a thread you didn't subscribe to (Docs, `lexicons:sync/defs.json#subscribe`).

**Impact.** The bot never sees replies inside a thread. `watch: "all"` doesn't help.

**Workaround.** Subscribe to each thread, and keep the function that ends the subscription:

```ts
const stop = client.live.watch({ channels: [threadSpaceRef] });
```

Its messages then arrive through `client.on("message")`. The SDK renews the subscription when it reconnects, but doesn't fetch what you missed.

**In this repository.** `#watchThread` in `src/core/coordinator.ts` subscribes once per thread. `#releaseInactiveWatchers` ends subscriptions to resolved escalations and quiet updates.

### `client.on()` has no thread events

**Finding.** `ClientEvents` in `@colibri-social/sdk/src/client/events.ts` has no event for threads. Use `client.live.subscribe()`, which receives every `LiveEvent`:

| What happened | `LiveEvent` |
| --- | --- |
| Thread created or changed | `threadEvent`, with `thread` |
| Thread deleted | `threadRemovedEvent` with `space`, when the frame carries no `thread` |
| Someone posted (`activity`) | None |

Thread events belong to the Space, so watching the Space is enough to receive them. `messageFrameEvents` in `@colibri-social/sdk/src/live/frames/messages.ts` turns `activity` into an `update`, but drops frames without `thread` (Tested). The lexicon says `activity` frames never have one.

**Impact.** You can't use thread events to notice new messages in a thread you don't watch.

**In this repository.** `subscribeLive` in `src/core/client-factory.ts` passes on the event types in `HANDLED_EVENTS`. When someone opens a thread under one of the bot's messages, `handleLiveEvent` in `src/core/coordinator.ts` watches it, then reads what was already written in it.

## Catch-up after downtime

`CatchUp` in `@colibri-social/sdk/src/client/catch-up.ts` delivers messages the client missed. It saves its state under `colibri.catchup.v1:<did>`: one cursor per channel, and `seenAt`, when it was last connected. It writes that state every 30 seconds while connected, and when the client closes.

### Catch-up skips threads

**Finding.** `CatchUp` only reads channels where `view.type === TEXT_CHANNEL` (Tested). It never reads threads, and also skips voice channels.

**Workaround.** After each connect:

1. Find threads with `client.spaces.threads.inSpace(spaceDid)`. It reads at most 500, and returns `complete: false` if there are more.
2. If the list is incomplete, read each channel you care about with `client.spaces.threads.list(channelRef)`. It also stops at 500, but doesn't tell you.
3. Page through each thread newest first (`reverse: false`), until you reach the last `placement` you saved.
4. Sort by `placement` and handle the oldest first.

Use `placementOf(message)`, not `rkey`: a moved message keeps its key but gets a new place.

**In this repository.** `reconcileOpenThreads` in `src/core/coordinator.ts` does this at start and on every live `epoch`, which changes with each new subscription. It reads at most 50 pages of 100 messages per thread, and logs a warning if there are more. The cursor is `lastThreadPlacement` on each escalation and status anchor.

### The cursor moves on receipt

**Finding.** `CatchUp.accept` moves the channel's cursor, then hands the message on. Nothing waits for your handler: `ColibriClient.queue` calls `Emitter.emit`, which only attaches a `catch` to the promise an async handler returns.

**Impact.** Any save after that point, such as the 30-second one, records the message as seen. If the process then stops before the handler finishes, the message never comes back.

**Workaround.** Refuse to save `colibri.catchup.v1:*` while a message is in progress. Hold back the whole value: `CatchUp` starts from the later of the cursor and `seenAt` minus 60 seconds, so an old cursor next to a new `seenAt` has no effect (Tested).

**In this repository.** Both `sdkStore` in `src/bb/storage.ts` and `createOmpSdkStore` in `src/omp/session-store.ts` skip the write while `holdCursors()` is true. BB connects that to `ColibriCoordinator.hasUnsettledReplies`, and OMP to `OmpInteractions.isMissingReplies`.

### Messages can arrive twice

**Finding.** One client remembers the last 2,000 messages it received, so its own reconnects don't repeat them. That memory is lost with the client. A new client delivers everything after the last *saved* cursor again.

**Impact.** Delivery is at least once across restarts and new clients. Holding cursors back makes repeats more common, on purpose.

**Workaround.** Claim each message in one atomic step before you act on it. Use `message.uri` as the key: a record key is only unique within one author's repository.

**In this repository.** `claimReply` is an `INSERT OR IGNORE` in `src/bb/storage.ts`. `#handle` in `src/core/coordinator.ts` checks the sender, claims, delivers, stores replies meant for the agent, then marks the reply as delivered. A failed delivery releases the claim.

### A partial catch-up leaves a gap

**Finding.** `CatchUp` reads newest first, at most 10 pages of 100 messages per channel. If it reaches that limit, or a later page fails, it delivers what it has. The cursor then moves to the newest message (Tested for a failed page).

It also delivers nothing on the first run, when no `seenAt` is saved (Tested).

**Impact.** Older missed messages in that channel are skipped for good. The SDK logs a warning for a failed page, and nothing for the limit.

**In this repository.** This isn't handled for channels. Replies in a thread are safe, because the coordinator reads threads itself. A direct reply in the escalations channel can be lost if more than 1,000 messages were missed, or a request failed.

## Outbox and shutdown

### `send()` can return an outdated key

**Finding.** `sendMessage` in `@colibri-social/sdk/src/client/writes.ts` creates a record key, waits for the outbox, and returns that first key. It ignores the `OutboxResult`.

The outbox can change the key. `withFreshKey` in `@colibri-social/sdk/src/outbox/entry-edits.ts` replaces it if the message waited longer than `OUTBOX_UNSENT_KEY_MAX_AGE_MS` (60 seconds, `outbox/policy.ts`) before its first try (Tested). This happens while earlier writes are retried, or the account is rate limited. After a first try, the key stays valid for 23 hours.

**Impact.** The `MessageRef` from `channel.send()` or `message.reply()` points to a message that doesn't exist. Edits, reactions and reply matching all miss it.

**Workaround.** Queue the message yourself and follow the key:

```ts
const rkey = nextTid();
let rekeyed: string | undefined;

const ticket = client.outbox.enqueue({ t: "send", channel, rkey, text, files: [] });
const stop = client.outbox.subscribe((event) => {
  if (event.type !== "rekeyed" || event.entry.seq !== ticket.seq) return;
  if (event.entry.op.t === "send") rekeyed = event.entry.op.rkey;
});

try {
  const { message } = await ticket.settled;
  return message?.rkey ?? rekeyed ?? rkey;
} finally {
  stop();
}
```

You need all three sources. If a retry finds that the message already landed, the ticket resolves without `message`.

If `settled` rejects, also call `client.outbox.discard(ticket.seq)`. A failed send otherwise stays in the queue.

**In this repository.** `sendViaOutbox` in `src/core/client-factory.ts` does this. Never use `channel.send()` or `message.reply()` for a message whose key you store.

### Closing leaves sends hanging

**Finding.** `client.close()` calls `outbox.dispose()`, which stops the queue and removes its listeners. It doesn't settle the tickets (Tested):

- A write already on its way still settles.
- A write that is waiting never resolves or rejects.

**Workaround.**

1. Wait for the queue with `client.outbox.drain(deadlineMs)`.
2. Call `client.close()`.
3. Race every `ticket.settled` against a promise that rejects on close.

`drain()` returns `true` once nothing is *pending*. Sends that failed for good don't count, so `true` doesn't mean that everything was sent (Tested).

**In this repository.** `adaptColibriClient` in `src/core/client-factory.ts` races each write against its `closed` promise. `src/bb/runtime.ts` and `src/omp/runtime.ts` drain before they close.

### Attachment downloads and signed links

**Finding.** `attachmentView.url` points to the AppView's blob proxy (`/xrpc/social.colibri.beta.blob.get`) with a time-limited signature (`viewer`, `exp`, `sig`) so clients can load images without a bearer header (`lexicons:blob/get.json`). During offline catch-up, an older message's signed URL can be expired, and `Uploads` caps messages at 10 attachments and 75 MiB per blob (`@colibri-social/sdk/src/uploads/uploads.ts`).

**In this repository.** `downloadAttachment` in `src/core/client-factory.ts` enforces that the URL matches `client.transport.appView`'s origin with `redirect: "error"`, a 30-second timeout, and a streaming byte cap (`25 MiB`), falling back to `client.transport.session.fetchHandler` with `atproto-proxy` (`appViewServiceRef`) under the same timeout and streaming cap when a signed link returns 401/403 or lacks `sig`. Outbound files flow through `outbox.enqueue({ t: "send", files: [{ file, alt?, spoiler? }] })`.

## Channels and threads

### A thread isn't a channel to `ChannelViews`

**Finding.** `client.channel(ref)` accepts a thread's reference. Sending, reading and `reply()` work, but everything based on the channel view doesn't. `ChannelViews.resolve` in `@colibri-social/sdk/src/client/channel-views.ts` skips references that fail `isChannelSpace` (Tested).

| On a thread reference | Result | Use instead |
| --- | --- | --- |
| `channel.view`, `channel.name` | `undefined` | `client.spaces.threads.get(ref)` |
| `channel.can(permission)` | `false`, whatever the bot may do | `thread.viewer.canPost`, `canManage` and similar |
| `channel.fetch()` | Asks `channel.getChannel`, which answers `ChannelNotFound` (Docs) | `client.spaces.threads.get(ref)` |

`isThreadSpace(ref)` from `@colibri-social/lib` tells the two apart. The fields of `ThreadView` are in `lexicons:thread/defs.json`.

`can()` is also `false` for a real channel that hasn't been fetched yet.

**In this repository.** `canInChannel` in `src/core/client-factory.ts` throws for threads, and fetches unknown channels first. `displayLocation` in `src/core/coordinator.ts` names the parent channel from the stored record, so routing a reply never looks up its thread.

### One page of messages is 50

**Finding.** `channel.messages()` returns 50 messages by default and 100 at most, newest first (`lexicons:channel/listMessages.json`). With `reverse: true` it starts at the oldest message.

**Impact.** A single call with `reverse: true` returns the *oldest* 50, so newer replies seem to be missing.

**Workaround.** Page newest first until you reach a known `placement`, or follow `cursor` to the end.

**In this repository.** `#messagesAfter` in `src/core/coordinator.ts` reads newest first in pages of 100.

## Text and formatting

### Limits count bytes

Lexicon `maxLength` counts UTF-8 bytes, not characters. An emoji often takes four or more.

| Field | Bytes | Lexicon |
| --- | --- | --- |
| Message `text` | At most 2048 | `lexicons:message.json` |
| Channel `name` | 1 to 32 | `lexicons:channel.json` |
| Channel `description` | At most 256 | `lexicons:channel.json` |
| Thread `name` | 1 to 128 | `lexicons:thread.json` |
| Code block `lang` | At most 32 | `lexicons:richtext/facet.json` |

**In this repository.** `src/core/facets.ts` has `utf8Length`, `truncateUtf8` and `chunkMarkdownMessages`. The chunker measures the text after markdown is removed, because that is what gets stored. `src/core/directory.ts` rejects channel names over 32 bytes and shortens channel descriptions. `makeThreadTitle` in `src/core/coordinator.ts` shortens thread names.

### Facets

A facet adds formatting or meaning to a range of the text. `byteStart` is inclusive and `byteEnd` is exclusive. Both count UTF-8 bytes, so JavaScript string positions are wrong after the first non-ASCII character.

| Feature | Fields | Notifies someone (Docs) |
| --- | --- | --- |
| `#mention` | `did` | Yes |
| `#role` | `role`, a record key | Only if the role is `mentionable`, or the author has `mention.roles` |
| `#channel` | `channel`, a space key in the same Space | No |
| `#time` | `datetime`, optional `style` | No |
| `#link` | `uri` | No |

`@name` in plain text notifies nobody. The rules for notifications are in Colibri's [facet documentation](https://colibri.social/docs/developers/specification/facets).

**In this repository.** `resolveMentionTargets` in `src/core/directory.ts` turns names into these facets, and warns when a role mention won't notify anyone.

### `parseMarkdown` also changes labels

**Finding.** `parseMarkdown` in `@colibri-social/lib/src/markdown.ts` takes extra facets, such as mentions, as ranges of the source. It still parses markdown inside those ranges, so a label can lose characters (Tested):

| Label in the source | Stored text |
| --- | --- |
| `@alice_dev` | `@alice_dev`, because underscores between letters aren't emphasis |
| `@_alice_` | `@alice`, in italics |
| `@__init__` | `@init`, underlined |

**Impact.** Handles are safe. Nicknames, role names and thread titles can contain any markdown.

**Workaround.** Parse with letters-and-digits placeholders in place of the labels, then insert the labels and shift the facets. The placeholders must not occur in the text.

**In this repository.** `compileRichMessage` in `src/core/facets.ts` does this. `placeholderFor` includes a hash of the source, so text can't imitate a placeholder.

### Links

`parseMarkdown` has four more behaviors to handle:

- **Relative links stay links.** `[x](docs/a.md)` becomes a `#link` with `uri: "docs/a.md"` (Tested), but the lexicon requires an absolute URI. Pass `allowLink` to filter them.
- **Bare URLs aren't linked** unless you pass `autolink: true`.
- **Hidden previews need a matching link.** `[x](<https://example.com>)` lists the URL in `suppressedEmbeds` (Tested). Each entry must equal the `uri` of a `#link` facet in the *same* message, which matters when you split one.
- **One feature isn't part of the lexicon.** An escaped shortcode such as `\:wave:` adds `social.colibri.client#literalShortcode`. Remove it before you send.

**In this repository.** `isPublishableLink`, `LITERAL_SHORTCODE_FEATURE` and the filter for `suppressedEmbeds` in `src/core/facets.ts` cover these.

## People and permissions

### Bridged messages

A bridge relays messages from another platform. The Space itself writes those records, on behalf of someone without a Colibri account (Docs, `lexicons:bridge/defs.json#attribution`). The marker has a different name in each place:

| Where | Field | Type in `lexicons:bridge/defs.json` |
| --- | --- | --- |
| Message, as delivered (`MessageView`) | `view.author.bridge` | `#bridgedActor` |
| Message, thread or reaction record | `bridged` | `#attribution` |
| Live reaction (`Reaction` in the SDK) | `reaction.bridged` | `#bridgedReactor` |
| Reactions on a delivered message | `reactions[].bridgedReactors` | `#bridgedReactor` |

`MessageView` has no `bridged` field. `author.bridge` is defined in `lexicons:actor/defs.json#profileView`. For a bridged reaction, `actor` is the Space's DID.

**Impact.** A check for `message.bridged` or `view.bridged` never matches in these versions. The remote person's identity comes from the bridge, so don't use it to authorize anything.

**In this repository.** `isBridged` in `src/core/client-factory.ts` checks `author.bridge`, and `bridged` in case that changes. `#handle` in `src/core/coordinator.ts` rejects bridged messages before it looks at the author. `isAuthorizedResponder` in `src/core/directory.ts` also always rejects the Space's own DID.

### A deleted parent has no author

**Finding.** `MessageView.parent` is either `#messageView` or `#deletedMessageView`. The second stands for a deleted *or* hidden message, and only has `uri`, `rkey` and `channel` (`lexicons:channel/defs.json`).

**Impact.** `parent.author.did` throws for a reply to a message that was deleted or hidden.

**Workaround.** Check with `isVisibleParent(parent)`. If it's false, read the author from `parseSpaceRecordUri(parent.uri)`. Both come from `@colibri-social/lib`.

**In this repository.** `parentOf` in `src/core/client-factory.ts`.

### Member lists are paged

**Finding.** `Members.list` in `@colibri-social/sdk/src/spaces/members.ts` accepts a `limit` of up to 1,000. The AppView's default is 50. If a request for more than 100 fails with `InvalidRequest`, the SDK repeats it with 100, and remembers that for the Space (Tested).

**Impact.** A page can be shorter than `limit` while more members follow. Continue until there is no `cursor`.

**In this repository.** `#loadMembers` in `src/core/directory.ts` reads pages of 100, up to 10,000 members, and logs a warning beyond that.

### Names don't identify anyone

**Finding.** `memberView.nickname` is a display name of at most 32 bytes (`lexicons:community/defs.json`). Nothing makes it unique. The packages don't say who may change it, so treat it as something the member controls. Display names have the same problem, and handles can move to another account.

**Impact.** With an allowlist of names, someone could rename themselves to get in.

**In this repository.** `SpaceDirectory` in `src/core/directory.ts` throws if `allowedResponderDids` contains anything but DIDs. Names are only used to choose whom to tag, and are skipped when more than one member matches.

### Permissions the bot needs

The names are from `@colibri-social/lexicons/dist/permissions.js`. The AppView enforces them.

| Permission | The bot needs it to |
| --- | --- |
| `channel.view` | Read a channel |
| `message.send` | Post updates, escalations and replies |
| `message.attach` | Attach files |
| `message.react` | Mark replies and escalations with ✅, and add the reactions agents choose |
| `thread.create` | Open a thread for follow-ups. It must also be allowed to post in the channel (`lexicons:thread/create.json`). |
| `channel.create` | Create updates channels, if that is turned on |
| `mention.roles` | Notify roles that aren't `mentionable` |

All but `channel.create` can be changed per channel, through overrides. `viewer.permissions` on a channel view lists what the account may do there after overrides, and `channel.can()` reads that list.

**In this repository.** A missing permission is handled where there is an alternative:

- **`message.react`**: `#react` in `src/core/coordinator.ts` logs a failed ✅. `reactToMessage` reports a failed reaction to the agent that asked for it.
- **`thread.create`**: `#placeFor` in the same file logs the failure, and `kinglet_respond` replies inline in the channel instead.
- **`mention.roles`**: `resolveMentionTargets` in `src/core/directory.ts` adds a warning to the result.
- **`channel.create`**: `#ensureChannel` in `src/core/directory.ts` says what is missing.

## Recheck after an upgrade

1. Run `npm test` and `npm run typecheck`. Most tests use a fake client, so they check this repository's workarounds and not the SDK's behavior.
2. Compare these files in the old and new versions:

| Files | Finding they affect |
| --- | --- |
| `sdk/src/client/catch-up.ts`, `client.ts`, `emitter.ts` | Thread support, cursors, partial catch-up |
| `sdk/src/client/writes.ts`, `sdk/src/outbox/` | Outdated keys, hanging tickets |
| `sdk/src/client/channel-views.ts`, `sdk/src/live/` | Thread references, subscriptions and events |
| `sdk/src/file-store.ts`, `sdk/src/client/password-session.ts` | Session storage |
| `lib/src/markdown.ts` | Labels, links and extra features |
| `lexicons/lexicons/social/colibri/beta/` | Limits, `author.bridge`, `parent`, permissions |

## See also

- [Kinglet README](../README.md): overview and quick install
- [Setup guide](../SETUP.md): BB and standalone OMP settings and security rules
- [Development guide](../DEVELOPMENT.md): architecture, module boundaries, and testing
- [Building a Bot](https://colibri.social/docs/developers/bots/building-a-bot) and [SDK Layers](https://colibri.social/docs/developers/bots/sdk-layers): Colibri's guides to the SDK
- [Facets](https://colibri.social/docs/developers/specification/facets): how clients render rich text
