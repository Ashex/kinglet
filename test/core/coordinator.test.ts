import { threadSpace } from "@colibri-social/lib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ColibriCoordinator,
  type ColibriCoordinatorOptions,
  type EscalateInput,
  InMemoryCoordinatorStore,
  type InboundMatch,
  type IncomingMessage,
  type PostStatusInput,
  SpaceDirectory,
} from "../../src/core/index.js";
import {
  ALICE,
  BOB,
  BOT,
  ESCALATIONS,
  FakeColibri,
  MALLORY,
  PROJECT,
  SPACE,
  channel,
  member,
  recordingLogger,
} from "./fake-client.js";

type OnReply = ColibriCoordinatorOptions["onInboundReply"];

let client: FakeColibri;
let store: InMemoryCoordinatorStore;
let logger: ReturnType<typeof recordingLogger>;
let onReply: ReturnType<typeof vi.fn<OnReply>>;
let now: number;

beforeEach(() => {
  client = new FakeColibri();
  client.members = [member(ALICE, "alice.test", { nickname: "alice_dev" })];
  store = new InMemoryCoordinatorStore();
  logger = recordingLogger();
  onReply = vi.fn<OnReply>(async () => ({ outcome: "delivered" }));
  now = 1_800_000_000_000;
});

/** Builds a coordinator on the shared store, as a restart would. */
function coordinator(options: Partial<ColibriCoordinatorOptions> = {}): ColibriCoordinator {
  const directory = new SpaceDirectory({
    client,
    spaceDid: SPACE,
    allowedResponderDids: [ALICE],
    allowedResponderRoles: ["ops"],
    logger,
    now: () => now,
  });
  return new ColibriCoordinator({
    client,
    directory,
    store,
    logger,
    onInboundReply: onReply,
    now: () => now,
    ...options,
  });
}

const status = (extra: Partial<PostStatusInput> = {}): PostStatusInput => ({
  scopeKey: "thread-1",
  projectChannel: "proj-foo",
  markdown: "Build is green",
  ...extra,
});

const escalation = (extra: Partial<EscalateInput> = {}): EscalateInput => ({
  scopeKey: "thread-1",
  kind: "agent_escalation",
  escalationsChannel: "escalations",
  severity: "warning",
  reason: "The migration needs a decision",
  ...extra,
});

const texts = () => onReply.mock.calls.map(([, message]) => message.text);
const matchOf = (call: number): InboundMatch => {
  const match = onReply.mock.calls[call]?.[0];
  if (!match) throw new Error(`the host got no reply ${call}`);
  return match;
};
const bot = (rkey: string) => ({ did: BOT, rkey });

describe("postStatus", () => {
  it("posts flat and tracks the key the message settled under", async () => {
    vi.spyOn(client, "sendViaOutbox").mockResolvedValueOnce({ rkey: "3krekeyed" });
    const result = await coordinator().postStatus(status());

    expect(result).toEqual({
      kind: "anchor",
      anchorRkey: "3krekeyed",
      rkeys: ["3krekeyed"],
      channelRef: PROJECT,
      threadSpaceRef: null,
    });
    expect(store.getAnchor("3krekeyed")).toMatchObject({
      scopeKey: "thread-1",
      channelName: "proj-foo",
      threadSpaceRef: null,
    });
    expect(client.calls.createThread).toBe(0);
  });

  it("opens a thread only for the first follow-up, then reuses and watches it", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status({ markdown: "**Phase 1** done\n\nmore" }));
    const first = await coord.postStatus(status({ markdown: "details", followUp: true }));
    const second = await coord.postStatus(status({ markdown: "more", followUpTo: anchorRkey }));

    expect(client.threads).toEqual([
      expect.objectContaining({
        name: "Phase 1 done",
        anchor: { space: PROJECT, did: BOT, rkey: anchorRkey },
      }),
    ]);
    const threadRef = client.threads[0]?.space;
    expect(first).toMatchObject({ kind: "follow_up", anchorRkey, threadSpaceRef: threadRef });
    expect(second.threadSpaceRef).toBe(threadRef);
    expect(client.sent.map((message) => message.channelRef)).toEqual([PROJECT, threadRef, threadRef]);
    expect(client.watched).toEqual([threadRef]);
  });

  it("creates one thread for simultaneous follow-ups", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    let open: () => void = () => {};
    client.threadGate = new Promise((resolve) => (open = resolve));

    const posts = ["a", "b", "c"].map((markdown) =>
      coord.postStatus(status({ markdown, followUpTo: anchorRkey })),
    );
    await vi.waitFor(() => expect(client.calls.createThread).toBeGreaterThan(0));
    open();

    const threads = (await Promise.all(posts)).map((post) => post.threadSpaceRef);
    expect(new Set(threads).size).toBe(1);
    expect(client.calls.createThread).toBe(1);
  });

  it("uses a thread someone already opened, and delivers what they wrote", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const thread = client.openThread(PROJECT, anchorRkey);
    client.say(thread.space, ALICE, "why green?");

    const post = await coord.postStatus(status({ followUp: true }));
    expect(post.threadSpaceRef).toBe(thread.space);
    expect(client.calls.createThread).toBe(0);
    await vi.waitFor(() => expect(texts()).toEqual(["why green?"]));
  });

  it("lets a host answer an adopted thread with a follow-up of its own", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    client.say(client.openThread(PROJECT, anchorRkey).space, ALICE, "why?");
    onReply.mockImplementation(async () => {
      await coord.postStatus(status({ markdown: "because", followUpTo: anchorRkey }));
    });

    await coord.postStatus(status({ markdown: "details", followUp: true }));
    await vi.waitFor(() => expect(client.sent.at(-1)?.text).toBe("because"));
  });

  it("tries again after a thread couldn't be created", async () => {
    const coord = coordinator();
    await coord.postStatus(status());
    client.failures.createThread = new Error("down");
    await expect(coord.postStatus(status({ followUp: true }))).rejects.toThrow("down");
    client.failures = {};
    expect((await coord.postStatus(status({ followUp: true }))).threadSpaceRef).not.toBeNull();
  });

  it("puts the rest of a long update into its thread", async () => {
    const markdown = "word ".repeat(900);
    const result = await coordinator().postStatus(status({ markdown }));
    const threadRef = client.threads[0]?.space;
    expect(result.threadSpaceRef).toBe(threadRef);
    expect(client.sent.map((message) => message.channelRef)).toEqual([PROJECT, threadRef, threadRef]);
  });

  it("falls back to replies that still route when threads aren't allowed", async () => {
    const coord = coordinator();
    client.failures.createThread = new Error("Forbidden");
    const { anchorRkey, rkeys } = await coord.postStatus(status({ markdown: "word ".repeat(900) }));
    expect(client.sent.slice(1).map((message) => message.parent)).toEqual([
      bot(anchorRkey),
      bot(anchorRkey),
    ]);

    const reply = client.say(PROJECT, ALICE, "ok", bot(rkeys[2] as string));
    expect(await coord.handleIncomingMessage(reply)).toBe("delivered");
    expect(matchOf(0)).toMatchObject({ kind: "status", via: "alias_reply", anchor: { anchorRkey } });
  });

  it("rejects empty updates, unknown channels and unknown updates", async () => {
    const coord = coordinator();
    await expect(coord.postStatus(status({ markdown: "  " }))).rejects.toThrow("some text");
    await expect(coord.postStatus(status({ projectChannel: "nope" }))).rejects.toThrow("nope");
    await expect(coord.postStatus(status({ followUpTo: "3kx" }))).rejects.toThrow("3kx");
    expect(client.sent).toEqual([]);
  });

  it("refuses to follow up on another scope's update", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    await expect(
      coord.postStatus(status({ scopeKey: "thread-2", followUpTo: anchorRkey })),
    ).rejects.toThrow("belongs to another agent's thread");
    expect(client.sent).toHaveLength(1);
    expect(client.threads).toEqual([]);
  });
});

describe("escalate", () => {
  it("links the project, tags people and roles, and stores the open escalation", async () => {
    client.roles = [{ rkey: "r1", name: "On_Call", mentionable: true }];
    const { escalation: record, warnings } = await coordinator().escalate(
      escalation({
        severity: "critical",
        projectChannel: "proj-foo",
        question: "Drop the table?",
        mentionUsers: ["alice.test"],
        mentionRoles: ["On_Call"],
        threadUrl: "https://bb.example/t/1",
        metadata: { tool: "bash" },
      }),
    );

    const [message] = client.sent;
    expect(warnings).toEqual([]);
    expect(message?.channelRef).toBe(ESCALATIONS);
    expect(message?.text).toBe(
      [
        "🚨 Critical escalation in #proj-foo",
        "@alice_dev @On_Call",
        "",
        "Reason\nThe migration needs a decision",
        "",
        "Question\nDrop the table?",
        "",
        "Open the agent thread",
      ].join("\n"),
    );
    const chips = (message?.facets ?? [])
      .map(({ index, features: [feature] }) => ({
        ...(feature as { $type: string }),
        text: Buffer.from(message?.text ?? "")
          .subarray(index.byteStart, index.byteEnd)
          .toString(),
      }))
      .filter((chip) => /#(mention|role|channel|link)$/.test(chip.$type));
    expect(chips).toEqual([
      expect.objectContaining({ channel: "project", text: "#proj-foo" }),
      expect.objectContaining({ did: ALICE, text: "@alice_dev" }),
      expect.objectContaining({ role: "r1", text: "@On_Call" }),
      expect.objectContaining({ uri: "https://bb.example/t/1", text: "Open the agent thread" }),
    ]);
    expect(store.getEscalation(record.escalationRkey)).toMatchObject({
      escalationRkey: message?.rkey,
      status: "open",
      projectChannelRef: PROJECT,
      taggedDids: [ALICE],
      metadataJson: '{"tool":"bash"}',
    });
  });

  it.each([
    null,
    "http://localhost:3000/t",
    "http://app.localhost/t",
    "http://127.0.0.1:38886/t",
    "http://[::1]/t",
    "http://0x7f.1/t",
    "javascript:alert(1)",
    "not a url",
  ])("leaves out the thread URL %j", async (threadUrl) => {
    await coordinator().escalate(escalation({ threadUrl }));
    expect(client.sent[0]?.text).not.toContain("Open the agent thread");
    expect(JSON.stringify(client.sent[0]?.facets)).not.toContain("#link");
  });

  it("warns when a tagged role won't be notified", async () => {
    client.roles = [{ rkey: "r1", name: "Quiet" }];
    const quiet = await coordinator().escalate(escalation({ mentionRoles: ["Quiet"] }));
    expect(quiet.warnings).toEqual([expect.stringContaining("won't be notified")]);

    client.channels = [channel("escalations", "escalations", ["mention.roles"])];
    const allowed = await coordinator().escalate(escalation({ mentionRoles: ["Quiet"] }));
    expect(allowed.warnings).toEqual([]);
  });

  it("escalates an interaction once while it is open", async () => {
    const coord = coordinator();
    const input = escalation({ interactionId: "int-1" });
    const [first, second] = await Promise.all([coord.escalate(input), coord.escalate(input)]);
    const third = await coord.escalate(input);
    expect([first, second, third].map((entry) => entry.created)).toEqual([true, false, false]);
    expect(client.sent).toHaveLength(1);

    await coord.resolveEscalation(first.escalation.escalationRkey);
    expect((await coord.escalate(input)).created).toBe(true);
  });
});

describe("resolveEscalation", () => {
  it("closes once, posts the note, reacts and stops watching the thread", async () => {
    const coord = coordinator();
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    const thread = client.openThread(ESCALATIONS, escalationRkey);
    await coord.handleLiveEvent({ $type: "threadEvent", event: "create", thread });
    expect(client.watched).toEqual([thread.space]);

    expect(await coord.resolveEscalation(escalationRkey, { note: "Approved" })).toBe(true);
    expect(await coord.resolveEscalation(escalationRkey, { note: "Approved" })).toBe(false);
    expect(client.watched).toEqual([]);
    expect(client.sent.at(-1)).toMatchObject({ channelRef: thread.space, text: "Approved" });
    expect(client.reactions).toEqual([
      { target: { space: ESCALATIONS, ...bot(escalationRkey) }, emoji: "✅" },
    ]);

    const late = client.say(ESCALATIONS, ALICE, "too late", bot(escalationRkey));
    expect(await coord.handleIncomingMessage(late)).toBe("ignored");
  });

  it("stays resolved when the note can't be posted", async () => {
    const coord = coordinator();
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    client.failures.sendViaOutbox = new Error("down");
    expect(await coord.resolveEscalation(escalationRkey, { note: "Approved" })).toBe(true);
    expect(store.listOpenEscalations()).toEqual([]);
  });
});

describe("replies in a channel", () => {
  it("delivers a direct reply and reacts to it", async () => {
    const coord = coordinator();
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    const reply = client.say(ESCALATIONS, ALICE, "yes", bot(escalationRkey));

    expect(await coord.handleIncomingMessage(reply)).toBe("delivered");
    expect(matchOf(0)).toMatchObject({
      kind: "escalation",
      via: "direct_reply",
      displayLocation: "#escalations",
    });
    expect(client.reactions).toEqual([
      { target: { space: ESCALATIONS, did: ALICE, rkey: reply.rkey }, emoji: "✅" },
    ]);
  });

  it("ignores its own messages, unrelated ones, and replies to someone else's", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    for (const message of [
      client.say(PROJECT, BOT, "me", bot(anchorRkey)),
      client.say(PROJECT, ALICE, "chatter"),
      client.say(PROJECT, ALICE, "same key, other author", { did: BOB, rkey: anchorRkey }),
    ]) {
      expect(await coord.handleIncomingMessage(message)).toBe("ignored");
    }
    expect(onReply).not.toHaveBeenCalled();
  });

  it("checks who replied before it claims the reply", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    client.roles = [{ rkey: "ops", name: "ops" }];
    const claim = vi.spyOn(store, "claimReply");
    const reply = client.say(PROJECT, MALLORY, "rm -rf", bot(anchorRkey));
    const bridged = client.say(PROJECT, SPACE, "from Discord", bot(anchorRkey));

    expect(await coord.handleIncomingMessage(reply)).toBe("unauthorized");
    expect(await coord.handleIncomingMessage(bridged)).toBe("unauthorized");
    expect(claim).not.toHaveBeenCalled();
    expect(onReply).not.toHaveBeenCalled();
    expect(client.reactions).toEqual([]);
  });

  it.each([true, false])("refuses a bridged message from an allowed account (in a thread: %s)", async (inThread) => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const { threadSpaceRef } = await coord.postStatus(status({ followUp: true }));
    const claim = vi.spyOn(store, "claimReply");
    const where = inThread ? (threadSpaceRef as string) : PROJECT;
    const message = client.say(where, ALICE, "approve it", bot(anchorRkey));

    expect(await coord.handleIncomingMessage({ ...message, bridged: true })).toBe("unauthorized");
    expect(claim).not.toHaveBeenCalled();
    expect(onReply).not.toHaveBeenCalled();
    expect(logger.entries).toContainEqual(
      expect.objectContaining({ level: "info", message: expect.stringContaining("bridge") }),
    );
    // The same message is fine without the bridge.
    expect(await coord.handleIncomingMessage(message)).toBe("delivered");
  });

  it("follows live role changes", async () => {
    client.roles = [{ rkey: "ops", name: "ops" }];
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const say = () => client.say(PROJECT, BOB, "hi", bot(anchorRkey));
    const update = { $type: "memberUpdateEvent", community: SPACE } as const;

    expect(await coord.handleIncomingMessage(say())).toBe("unauthorized");
    await coord.handleLiveEvent({ ...update, member: member(BOB, "bob.test", { roles: ["ops"] }) });
    expect(await coord.handleIncomingMessage(say())).toBe("delivered");
    await coord.handleLiveEvent({
      $type: "memberRolesEvent",
      community: SPACE,
      subject: BOB,
      roles: [],
    });
    expect(await coord.handleIncomingMessage(say())).toBe("unauthorized");
    await coord.handleLiveEvent({ ...update, member: member(BOB, "bob.test", { roles: ["ops"] }) });
    await coord.handleLiveEvent({ $type: "memberLeaveEvent", community: SPACE, subject: BOB });
    expect(await coord.handleIncomingMessage(say())).toBe("unauthorized");
  });

  it("delivers a message once when it arrives twice at the same time", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const reply = client.say(PROJECT, ALICE, "hi", bot(anchorRkey));
    let finish: () => void = () => {};
    onReply.mockImplementation(() => new Promise((resolve) => (finish = () => resolve())));

    const first = coord.handleIncomingMessage(reply);
    const second = coord.handleIncomingMessage(reply);
    expect(await second).toBe("duplicate");
    finish();
    expect(await first).toBe("delivered");
    expect(await coordinator().handleIncomingMessage(reply)).toBe("duplicate");
    expect(onReply).toHaveBeenCalledTimes(1);
  });

  it("routes an answer to a validation hint back to the escalation", async () => {
    const coord = coordinator();
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    onReply.mockResolvedValueOnce({ outcome: "validation_error", hint: "Answer `yes` or `no`" });

    const vague = client.say(ESCALATIONS, ALICE, "maybe", bot(escalationRkey));
    expect(await coord.handleIncomingMessage(vague)).toBe("rejected");
    const hint = client.sent.at(-1);
    expect(hint).toMatchObject({
      text: "Answer yes or no",
      channelRef: ESCALATIONS,
      parent: { did: ALICE, rkey: vague.rkey },
    });
    expect(client.reactions).toEqual([]);

    const clear = client.say(ESCALATIONS, ALICE, "yes", bot(hint?.rkey ?? ""));
    expect(await coord.handleIncomingMessage(clear)).toBe("delivered");
    expect(matchOf(1)).toMatchObject({
      kind: "escalation",
      via: "alias_reply",
      escalation: { escalationRkey },
    });
  });

  it("keeps a reply the host couldn't take, and delivers it at the next reconcile", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    onReply.mockRejectedValueOnce(new Error("host is down"));

    const reply = client.say(PROJECT, ALICE, "hi", bot(anchorRkey));
    expect(await coord.handleIncomingMessage(reply)).toBe("failed");
    expect(client.reactions).toEqual([]);
    expect(logger.entries).toContainEqual(
      expect.objectContaining({
        level: "error",
        fields: expect.objectContaining({ error: "host is down" }),
      }),
    );

    await coord.reconcileOpenThreads();
    await coord.reconcileOpenThreads();
    expect(texts()).toEqual(["hi", "hi"]);
    expect(client.reactions).toHaveLength(1);
  });
});

describe("threads people open", () => {
  it("binds a live thread, watches it and delivers its opening message", async () => {
    const coord = coordinator();
    await coord.start();
    const { anchorRkey } = await coord.postStatus(status());
    const thread = client.openThread(PROJECT, anchorRkey, "About_this");
    client.say(thread.space, ALICE, "opening message");

    client.emitLive({ $type: "threadEvent", event: "create", thread });
    await vi.waitFor(() => expect(texts()).toEqual(["opening message"]));
    expect(client.watched).toEqual([thread.space]);
    expect(store.getAnchor(anchorRkey)?.threadSpaceRef).toBe(thread.space);
    expect(matchOf(0)).toMatchObject({
      via: "thread",
      displayLocation: "#proj-foo",
    });

    client.emitMessage(client.say(thread.space, ALICE, "second"));
    await vi.waitFor(() => expect(texts()).toEqual(["opening message", "second"]));
  });

  it("doesn't read a bound thread again for each activity event", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const thread = client.openThread(PROJECT, anchorRkey);
    await coord.handleLiveEvent({ $type: "threadEvent", event: "create", thread });
    const reads = client.pageCursors.length;
    await coord.handleLiveEvent({ $type: "threadEvent", event: "update", thread });
    expect(client.pageCursors).toHaveLength(reads);
  });

  it("binds a thread on a later part of an escalation", async () => {
    const coord = coordinator();
    const { escalationRkey } = (
      await coord.escalate(escalation({ reason: "A long story. ".repeat(300) }))
    ).escalation;
    const part = client.sent.at(-1);
    expect(part?.rkey).not.toBe(escalationRkey);
    const thread = client.openThread(ESCALATIONS, part?.rkey ?? "");
    client.say(thread.space, ALICE, "yes");
    await coord.handleLiveEvent({ $type: "threadEvent", event: "create", thread });

    expect(client.watched).toEqual([thread.space]);
    expect(store.getEscalation(escalationRkey)?.threadSpaceRef).toBe(thread.space);
    expect(matchOf(0)).toMatchObject({ kind: "escalation", via: "thread" });
  });

  it("binds a thread on a validation hint, and follows up in it", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    onReply.mockResolvedValueOnce({ outcome: "validation_error", hint: "Say more" });
    await coord.handleIncomingMessage(client.say(PROJECT, ALICE, "hm", bot(anchorRkey)));
    const hint = client.sent.at(-1);
    // No live event tells the bot about this one.
    const thread = client.openThread(PROJECT, hint?.rkey ?? "");

    const { threadSpaceRef } = await coord.postStatus(status({ followUp: true }));
    expect(threadSpaceRef).toBe(thread.space);
    expect(client.calls.createThread).toBe(0);
    expect(client.watched).toEqual([thread.space]);
  });

  it("ignores threads of another Space", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const thread = {
      ...client.openThread(PROJECT, anchorRkey),
      space: threadSpace("did:plc:elsewhere", "t1"),
    };
    for (const event of ["create", "update"] as const) {
      await coord.handleLiveEvent({ $type: "threadEvent", event, thread });
    }
    expect(client.watched).toEqual([]);
    expect(store.getAnchor(anchorRkey)?.threadSpaceRef).toBeNull();
  });

  it("ignores threads on messages it doesn't track", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const unknown = client.openThread(PROJECT, "3kunknown");
    const foreign = {
      ...client.openThread(PROJECT, anchorRkey),
      anchor: { space: PROJECT, did: ALICE, rkey: anchorRkey },
    };
    for (const thread of [unknown, foreign]) {
      await coord.handleLiveEvent({ $type: "threadEvent", event: "create", thread });
    }
    expect(client.watched).toEqual([]);
    expect(store.getAnchor(anchorRkey)?.threadSpaceRef).toBeNull();
  });

  it("opens a new thread after the old one was deleted", async () => {
    const coord = coordinator();
    await coord.postStatus(status());
    const first = await coord.postStatus(status({ followUp: true }));
    client.threads = [];
    await coord.handleLiveEvent({
      $type: "threadRemovedEvent",
      space: first.threadSpaceRef as string,
    });
    expect(client.watched).toEqual([]);
    const second = await coord.postStatus(status({ followUp: true }));
    expect(second.threadSpaceRef).not.toBe(first.threadSpaceRef);
  });

  it("uses the channel name for thread replies without thread or channel lookups", async () => {
    const before = coordinator();
    const { escalationRkey } = (await before.escalate(escalation())).escalation;
    const thread = client.openThread(ESCALATIONS, escalationRkey, "Decision");
    await before.handleLiveEvent({ $type: "threadEvent", event: "create", thread });

    const channelLookup = vi.spyOn(client, "canInChannel");
    const threadLookup = vi.spyOn(client, "getThread");
    const after = coordinator();
    await after.handleIncomingMessage(client.say(thread.space, ALICE, "one"));
    client.threads = [];
    await coordinator().handleIncomingMessage(client.say(thread.space, ALICE, "two"));
    expect([matchOf(0), matchOf(1)].map((match) => match.displayLocation)).toEqual([
      "#escalations",
      "#escalations",
    ]);
    expect(channelLookup).not.toHaveBeenCalled();
    expect(threadLookup).not.toHaveBeenCalled();
  });
});

describe("reconcileOpenThreads", () => {
  it("finds threads opened offline, even when the Space listing is incomplete", async () => {
    const before = coordinator();
    const { anchorRkey } = await before.postStatus(status());
    const { escalationRkey } = (await before.escalate(escalation())).escalation;
    before.dispose();

    const listed = client.openThread(PROJECT, anchorRkey);
    const hidden = client.openThread(ESCALATIONS, escalationRkey);
    client.hiddenFromSpaceListing.add(hidden.space);
    client.say(listed.space, ALICE, "on the status");
    client.say(hidden.space, ALICE, "on the escalation");

    await coordinator().start();
    expect(texts().sort()).toEqual(["on the escalation", "on the status"]);
    expect([...client.watched].sort()).toEqual([listed.space, hidden.space].sort());
  });

  it("pages a long backlog newest first, down to the cursor, and delivers it in order", async () => {
    const before = coordinator();
    const { anchorRkey } = await before.postStatus(status());
    const thread = client.openThread(PROJECT, anchorRkey);
    for (let i = 0; i < 150; i++) client.say(thread.space, ALICE, `old ${i}`);
    await before.handleLiveEvent({ $type: "threadEvent", event: "create", thread });
    expect(onReply).toHaveBeenCalledTimes(150);
    before.dispose();

    onReply.mockClear();
    client.pageCursors.length = 0;
    const missed = Array.from({ length: 230 }, (_, i) => `new ${i}`);
    for (const text of missed) client.say(thread.space, ALICE, text);

    await coordinator().start();
    expect(texts()).toEqual(missed);
    // 230 missed messages take three pages. The fourth page, all old, is never read.
    expect(client.pageCursors).toHaveLength(3);
    expect(client.pageCursors[0]).toBeUndefined();
  });

  it("runs on every live epoch, and refreshes who may respond", async () => {
    client.roles = [{ rkey: "ops", name: "ops" }];
    client.members = [member(BOB, "bob.test", { roles: ["ops"] })];
    const coord = coordinator();
    await coord.start();
    await coord.postStatus(status());
    const { threadSpaceRef } = await coord.postStatus(status({ followUp: true }));
    client.emitMessage(client.say(threadSpaceRef as string, BOB, "before"));
    await vi.waitFor(() => expect(texts()).toEqual(["before"]));

    // Bob lost the role while the socket was down.
    client.members = [member(BOB, "bob.test")];
    client.say(threadSpaceRef as string, BOB, "not anymore");
    client.say(threadSpaceRef as string, ALICE, "missed");
    client.emitEpoch(2);
    await vi.waitFor(() => expect(texts()).toEqual(["before", "missed"]));
  });

  it("holds the cursor at a failed message, so a restart still delivers it", async () => {
    const before = coordinator();
    await before.postStatus(status());
    const { threadSpaceRef } = await before.postStatus(status({ followUp: true }));
    const thread = threadSpaceRef as string;
    onReply.mockRejectedValueOnce(new Error("host is down"));
    expect(await before.handleIncomingMessage(client.say(thread, ALICE, "first"))).toBe("failed");
    expect(await before.handleIncomingMessage(client.say(thread, ALICE, "second"))).toBe("delivered");
    before.dispose();

    onReply.mockClear();
    await coordinator().start();
    expect(texts()).toEqual(["first"]);
  });

  it("stops watching updates that went quiet, until someone follows up", async () => {
    const coord = coordinator({ anchorWindowMs: 1000 });
    const { anchorRkey } = await coord.postStatus(status());
    const { threadSpaceRef } = await coord.postStatus(status({ followUp: true }));
    await coord.reconcileOpenThreads();
    expect(client.watched).toEqual([threadSpaceRef]);

    now += 1001;
    await coord.reconcileOpenThreads();
    expect(client.watched).toEqual([]);

    await coord.postStatus(status({ followUpTo: anchorRkey }));
    await coord.reconcileOpenThreads();
    expect(client.watched).toEqual([threadSpaceRef]);
  });

  it("carries on when one thread or listing can't be read", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const thread = client.openThread(PROJECT, anchorRkey);
    client.say(thread.space, ALICE, "hi");
    client.failures.listThreadsInSpace = new Error("down");
    client.failures.listMessages = new Error("down");
    await coord.reconcileOpenThreads();
    expect(store.getAnchor(anchorRkey)?.threadSpaceRef).toBe(thread.space);

    client.failures = {};
    await coord.reconcileOpenThreads();
    expect(texts()).toEqual(["hi"]);
  });
});

describe("dispose", () => {
  it("stops listening and releases every watcher", async () => {
    const coord = coordinator();
    await coord.start();
    const { anchorRkey } = await coord.postStatus(status());
    await coord.postStatus(status({ followUp: true }));
    coord.dispose();

    expect(client.watched).toEqual([]);
    const reply: IncomingMessage = client.say(PROJECT, ALICE, "hi", bot(anchorRkey));
    client.emitMessage(reply);
    expect(await coord.handleIncomingMessage(reply)).toBe("ignored");
    expect(onReply).not.toHaveBeenCalled();
  });
});
