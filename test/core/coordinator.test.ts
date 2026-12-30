import { threadSpace } from "@colibri-social/lib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ColibriCoordinator,
  type ColibriCoordinatorOptions,
  type EscalateInput,
  InMemoryCoordinatorStore,
  type EscalationKind,
  type InboundMatch,
  type IncomingMessage,
  type PostStatusInput,
  SpaceDirectory,
  externalUrl,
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
  markdown: "The migration needs a decision",
  ...extra,
});

const texts = () => onReply.mock.calls.map(([, message]) => message.text);
const matchOf = (call: number): InboundMatch => {
  const match = onReply.mock.calls[call]?.[0];
  if (!match) throw new Error(`the host got no reply ${call}`);
  return match;
};
const bot = (rkey: string) => ({ did: BOT, rkey });
const alice = (rkey: string) => ({ did: ALICE, rkey });
const LONG = "word ".repeat(900);

/** Has a person open a thread on one of the bot's messages, and tells the bot. */
async function openThread(coord: ColibriCoordinator, where: string, rkey: string): Promise<string> {
  const thread = client.openThread(where, rkey);
  await coord.handleLiveEvent({ $type: "threadEvent", event: "create", thread });
  return thread.space;
}

/** Has Alice say something that reaches the agent. */
async function answer(
  coord: ColibriCoordinator,
  where: string,
  text: string,
  parent?: { did: string; rkey: string },
): Promise<IncomingMessage> {
  const message = client.say(where, ALICE, text, parent);
  expect(await coord.handleIncomingMessage(message)).toBe("delivered");
  return message;
}

describe("postStatus", () => {
  it("posts flat and tracks the key the message settled under", async () => {
    vi.spyOn(client, "sendViaOutbox").mockResolvedValueOnce({ rkey: "3krekeyed" });
    const result = await coordinator().postStatus(status());

    expect(result).toEqual({
      anchorRkey: "3krekeyed",
      rkeys: ["3krekeyed"],
      channelRef: PROJECT,
      channelName: "proj-foo",
    });
    expect(store.getAnchor("3krekeyed")).toMatchObject({
      scopeKey: "thread-1",
      channelName: "proj-foo",
      threadSpaceRef: null,
      threadTitle: "Build is green",
    });
    expect(client.calls.createThread).toBe(0);
  });

  it("sends the rest of a long update as replies that still route", async () => {
    const coord = coordinator();
    const file = { file: new File(["x"], "x.txt") };
    const { anchorRkey, rkeys } = await coord.postStatus(status({ markdown: LONG, files: [file] }));
    expect(client.sent.map(({ channelRef, parent, files }) => ({ channelRef, parent, files }))).toEqual([
      { channelRef: PROJECT, parent: undefined, files: [file] },
      { channelRef: PROJECT, parent: bot(anchorRkey), files: undefined },
      { channelRef: PROJECT, parent: bot(anchorRkey), files: undefined },
    ]);
    expect(rkeys).toEqual(client.sent.map((message) => message.rkey));
    expect(client.calls.createThread).toBe(0);

    await answer(coord, PROJECT, "ok", bot(rkeys[2] as string));
    expect(matchOf(0)).toMatchObject({ kind: "status", via: "alias_reply", anchor: { anchorRkey } });
  });

  it("rejects empty updates and unknown channels", async () => {
    const coord = coordinator();
    await expect(coord.postStatus(status({ markdown: "  " }))).rejects.toThrow("some text");
    await expect(coord.postStatus(status({ projectChannel: "nope" }))).rejects.toThrow("nope");
    expect(client.sent).toEqual([]);
  });
});

describe("escalate", () => {
  it("posts the markdown alone, and stores the open escalation", async () => {
    const { escalation: record } = await coordinator().escalate(
      escalation({ markdown: "Drop the table?\n\nIt has 3 rows.", metadata: { tool: "bash" } }),
    );
    expect(client.sent).toEqual([
      { channelRef: ESCALATIONS, text: "Drop the table?\n\nIt has 3 rows.", rkey: record.escalationRkey },
    ]);
    expect(store.getEscalation(record.escalationRkey)).toMatchObject({
      status: "open",
      channelName: "escalations",
      projectChannelRef: null,
      projectChannelName: null,
      threadSpaceRef: null,
      taggedDids: [],
      metadataJson: '{"tool":"bash"}',
    });
  });

  it("puts the people and roles it tags on a line above", async () => {
    client.roles = [{ rkey: "r1", name: "On_Call", mentionable: true }];
    const { escalation: record, warnings } = await coordinator().escalate(
      escalation({ mentionUsers: ["alice.test"], mentionRoles: ["On_Call"] }),
    );
    expect(warnings).toEqual([]);
    expect(record.taggedDids).toEqual([ALICE]);
    const [message] = client.sent;
    expect(message?.text).toBe("@alice_dev @On_Call\n\nThe migration needs a decision");
    const chips = (message?.facets ?? []).map(({ index, features: [feature] }) => ({
      ...feature,
      text: Buffer.from(message?.text ?? "")
        .subarray(index.byteStart, index.byteEnd)
        .toString(),
    }));
    expect(chips).toEqual([
      expect.objectContaining({ did: ALICE, text: "@alice_dev" }),
      expect.objectContaining({ role: "r1", text: "@On_Call" }),
    ]);
  });

  it("doesn't tag anyone without saying why", async () => {
    await expect(
      coordinator().escalate(escalation({ markdown: " ", mentionUsers: ["alice.test"] })),
    ).rejects.toThrow("some text");
    expect(client.sent).toEqual([]);
  });

  it("sends the rest of a long escalation as replies that still route", async () => {
    const coord = coordinator();
    const { escalationRkey } = (await coord.escalate(escalation({ markdown: LONG }))).escalation;
    expect(client.sent.slice(1).map((message) => message.parent)).toEqual([
      bot(escalationRkey),
      bot(escalationRkey),
    ]);
    expect(client.calls.createThread).toBe(0);
    await answer(coord, ESCALATIONS, "ok", bot(client.sent.at(-1)?.rkey ?? ""));
    expect(matchOf(0)).toMatchObject({ via: "alias_reply", escalation: { escalationRkey } });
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

describe("respond", () => {
  it("opens a thread on an update or escalation once, so that answers route back", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status({ markdown: "**Build** is green\n\nAll of it" }));
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;

    for (const [target, where, targetKind, name] of [
      [anchorRkey, PROJECT, "update", "Build is green"],
      [escalationRkey, ESCALATIONS, "escalation", "more"],
    ] as const) {
      const input = { scopeKey: "thread-1", target };
      const result = await coord.respond({ ...input, markdown: "**more**\n\ndetails" });
      const thread = client.threads.at(-1);
      const sent = client.sent.at(-1);
      expect(thread).toMatchObject({ channel: where, name, anchor: { space: where, ...bot(target) } });
      expect(sent).toMatchObject({ channelRef: thread?.space, text: "more\n\ndetails" });
      expect(sent?.parent).toBeUndefined();
      expect(result).toEqual({
        targetKind,
        rootRkey: target,
        rkeys: [sent?.rkey],
        channelRef: thread?.space,
        inThread: true,
        resolved: false,
      });
      expect(client.watched).toContain(thread?.space);
      expect(store.getReplyAlias(sent?.rkey ?? "")?.targetRkey).toBe(target);

      expect((await coord.respond({ ...input, markdown: "again" })).channelRef).toBe(thread?.space);
      await answer(coord, thread?.space ?? "", "thanks");
    }
    expect(client.calls.createThread).toBe(2);
    expect(matchOf(0)).toMatchObject({ via: "thread", anchor: { anchorRkey } });
    expect(matchOf(1)).toMatchObject({ via: "thread", escalation: { escalationRkey } });
  });

  it("opens a thread on its own inline reply, and replies to one that is in a thread", async () => {
    const coord = coordinator();
    const { anchorRkey, rkeys: parts } = await coord.postStatus(status({ markdown: LONG }));
    const part = parts[2] ?? "";
    const file = { file: new File(["x"], "x.txt") };
    const input = { scopeKey: "thread-1", files: [file] };
    const { rkeys, channelRef } = await coord.respond({ ...input, target: part, markdown: LONG });
    expect(client.threads).toEqual([
      expect.objectContaining({ space: channelRef, anchor: { space: PROJECT, ...bot(part) } }),
    ]);
    expect(store.getAnchor(anchorRkey)?.threadSpaceRef).toBe(channelRef);
    const sent = client.sent.slice(3);
    expect(sent.map((message) => message.files)).toEqual([[file], undefined, undefined]);
    for (const rkey of rkeys) expect(store.getReplyAlias(rkey)?.targetRkey).toBe(anchorRkey);

    await coord.respond({ ...input, target: rkeys[1] ?? "" });
    expect(client.sent.at(-1)).toMatchObject({
      channelRef,
      text: "",
      files: [file],
      parent: bot(rkeys[1] ?? ""),
    });
    expect(client.calls.createThread).toBe(1);
  });

  it("opens one thread for replies sent at the same time", async () => {
    const coord = coordinator();
    const { anchorRkey, rkeys } = await coord.postStatus(status({ markdown: LONG }));
    const results = await Promise.all(
      [anchorRkey, rkeys[1] ?? ""].map((target) =>
        coord.respond({ scopeKey: "thread-1", target, markdown: "x" }),
      ),
    );
    expect(client.calls.createThread).toBe(1);
    expect(new Set(results.map((result) => result.channelRef)).size).toBe(1);
  });

  it("uses a thread that no event told it about, and delivers what is in it", async () => {
    const coord = coordinator();
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    const thread = client.openThread(ESCALATIONS, escalationRkey);
    client.say(thread.space, ALICE, "B");
    const input = { scopeKey: "thread-1", target: escalationRkey, markdown: "more" };
    expect((await coord.respond(input)).channelRef).toBe(thread.space);
    expect(client.calls.createThread).toBe(0);
    await vi.waitFor(() => expect(texts()).toEqual(["B"]));
  });

  it.each(["createThread", "listThreads"] as const)(
    "replies inline when %s fails, so that answers still route back",
    async (method) => {
      const coord = coordinator();
      const { anchorRkey } = await coord.postStatus(status());
      vi.spyOn(client, method).mockRejectedValue(new Error("Forbidden"));
      const input = { scopeKey: "thread-1", target: anchorRkey, markdown: "more" };
      const result = await coord.respond(input);
      expect(result).toMatchObject({ channelRef: PROJECT, inThread: false });
      expect(client.sent.at(-1)).toMatchObject({ channelRef: PROJECT, parent: bot(anchorRkey) });
      expect(logger.entries).toContainEqual({
        level: "warn",
        message: "couldn't open a thread for a reply, using an inline reply",
        fields: { error: "Forbidden" },
      });
      await answer(coord, PROJECT, "ok", bot(result.rkeys[0] ?? ""));
      expect(matchOf(0)).toMatchObject({ via: "alias_reply", anchor: { anchorRkey } });
    },
  );

  it("leaves out the thread when the host asks for that, unless there is one", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const input = { scopeKey: "thread-1", target: anchorRkey, markdown: "x", openThread: false };
    expect(await coord.respond(input)).toMatchObject({ channelRef: PROJECT, inThread: false });
    expect(client.sent.at(-1)?.parent).toEqual(bot(anchorRkey));
    const thread = await openThread(coord, PROJECT, anchorRkey);
    expect((await coord.respond(input)).channelRef).toBe(thread);
    expect(client.calls.createThread).toBe(0);
  });

  it("resolves without a message without opening a thread", async () => {
    const coord = coordinator();
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    const input = { scopeKey: "thread-1", target: escalationRkey, resolve: true };
    expect(await coord.respond(input)).toMatchObject({ resolved: true, rkeys: [] });
    expect(client.threads).toEqual([]);
    expect(client.sent).toHaveLength(1);
  });

  it("keeps thread titles within the limit", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status({ markdown: "é".repeat(100) }));
    await coord.respond({ scopeKey: "thread-1", target: anchorRkey, markdown: "x" });
    expect(client.threads[0]?.name).toBe("é".repeat(64));
  });

  it("posts in the thread someone opened on an update or escalation", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    for (const [target, where] of [
      [anchorRkey, PROJECT],
      [escalationRkey, ESCALATIONS],
    ] as const) {
      const thread = await openThread(coord, where, target);
      const result = await coord.respond({ scopeKey: "thread-1", target, markdown: "here" });
      expect(result).toMatchObject({ channelRef: thread, inThread: true });
      expect(client.sent.at(-1)?.channelRef).toBe(thread);
      expect(client.sent.at(-1)?.parent).toBeUndefined();
    }
  });

  it("answers a person where they wrote, in the channel or in a thread", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const inChannel = await answer(coord, PROJECT, "why?", bot(anchorRkey));
    const thread = await openThread(coord, PROJECT, anchorRkey);
    const inThread = await answer(coord, thread, "and here?");

    for (const [message, isThread] of [
      [inChannel, false],
      [inThread, true],
    ] as const) {
      const result = await coord.respond({
        scopeKey: "thread-1",
        target: message.rkey,
        markdown: "because",
      });
      expect(result).toMatchObject({
        targetKind: "update",
        rootRkey: anchorRkey,
        channelRef: message.channelRef,
        inThread: isThread,
      });
      expect(client.sent.at(-1)).toMatchObject({
        channelRef: message.channelRef,
        parent: alice(message.rkey),
      });
    }
    expect(client.calls.createThread).toBe(0);
  });

  it("closes an agent escalation, with or without a message", async () => {
    const coord = coordinator();
    for (const markdown of ["Going ahead", undefined]) {
      client.reactions.length = 0;
      const { escalationRkey } = (await coord.escalate(escalation())).escalation;
      await openThread(coord, ESCALATIONS, escalationRkey);
      const before = client.sent.length;
      const input = { scopeKey: "thread-1", target: escalationRkey, markdown, resolve: true };

      expect(await coord.respond(input)).toMatchObject({ resolved: true });
      expect(client.sent.slice(before).map((message) => message.text)).toEqual(
        markdown ? [markdown] : [],
      );
      expect(store.getEscalation(escalationRkey)?.status).toBe("resolved");
      expect(client.watched).toEqual([]);
      expect(client.reactions).toEqual([
        { target: { space: ESCALATIONS, ...bot(escalationRkey) }, emoji: "✅" },
      ]);
      expect(await coord.respond({ ...input, markdown: undefined })).toMatchObject({
        resolved: false,
      });
    }
  });

  it("resolves the escalation that a person's answer belongs to", async () => {
    const coord = coordinator();
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    const { rkey } = await answer(coord, ESCALATIONS, "yes", bot(escalationRkey));
    expect(
      await coord.respond({ scopeKey: "thread-1", target: rkey, markdown: "Done", resolve: true }),
    ).toMatchObject({ rootRkey: escalationRkey, resolved: true });
    expect(client.sent.at(-1)).toMatchObject({ text: "Done", parent: alice(rkey) });
  });

  it.each<EscalationKind>([
    "bb_approval",
    "bb_user_question",
    "bb_ui_only",
    "omp_approval",
    "omp_plan_review",
    "omp_ui_only",
  ])("won't resolve a %s prompt, and sends nothing", async (kind) => {
    const coord = coordinator();
    const { escalationRkey } = (await coord.escalate(escalation({ kind }))).escalation;
    await expect(
      coord.respond({ scopeKey: "thread-1", target: escalationRkey, markdown: "x", resolve: true }),
    ).rejects.toThrow("Host prompts close automatically once answered.");
    expect(client.sent).toHaveLength(1);
    expect(client.threads).toEqual([]);
    expect(store.getEscalation(escalationRkey)?.status).toBe("open");
  });

  it("won't resolve an update or send nothing at all", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const input = { scopeKey: "thread-1", target: anchorRkey };
    await expect(coord.respond({ ...input, markdown: "x", resolve: true })).rejects.toThrow(
      "Only escalations can be resolved.",
    );
    await expect(coord.respond({ ...input, markdown: " " })).rejects.toThrow("needs a message");
    expect(client.sent).toHaveLength(1);
    expect(client.threads).toEqual([]);
  });
});

describe("scopes", () => {
  it("keep every kind of target to themselves", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    const [replyRkey = ""] = (
      await coord.respond({ scopeKey: "thread-1", target: anchorRkey, markdown: "more" })
    ).rkeys;
    const response = await answer(coord, PROJECT, "hm", bot(anchorRkey));
    const sent = client.sent.length;
    const reactions = client.reactions.length;

    const scopeKey = "thread-2";
    for (const target of [anchorRkey, escalationRkey, replyRkey, response.rkey, response.uri, "3kx"]) {
      const unknown = `with key "${target}" belongs to this thread`;
      await expect(coord.respond({ scopeKey, target, markdown: "x" })).rejects.toThrow(unknown);
      expect(() => coord.listResponses(scopeKey, { target })).toThrow(unknown);
      await expect(coord.reactToMessage({ scopeKey, target, emoji: "👀" })).rejects.toThrow(unknown);
    }
    expect(coord.listResponses(scopeKey)).toEqual([]);
    expect(client.sent).toHaveLength(sent);
    expect(client.reactions).toHaveLength(reactions);
  });
});

describe("listResponses", () => {
  const listed = (coord: ColibriCoordinator, options?: { target?: string; limit?: number }) =>
    coord.listResponses("thread-1", options).map((response) => response.text);

  it("lists the latest responses, oldest first", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const messages: IncomingMessage[] = [];
    for (let i = 0; i < 120; i++) {
      now += i % 2; // Some arrive at the same time.
      messages.push(await answer(coord, PROJECT, `r${i}`, bot(anchorRkey)));
    }
    const all = messages.map((message) => message.text);
    expect(listed(coord)).toEqual(all.slice(-20));
    expect(listed(coord, { limit: 3 })).toEqual(all.slice(-3));
    expect(listed(coord, { limit: 0 })).toEqual(all.slice(-1));
    expect(listed(coord, { limit: 1000 })).toEqual(all.slice(-100));

    expect(coord.listResponses("thread-1", { limit: 1 })).toEqual([
      {
        responseId: messages[119]?.rkey,
        uri: messages[119]?.uri,
        rkey: messages[119]?.rkey,
        scopeKey: "thread-1",
        channelRef: PROJECT,
        channelName: "proj-foo",
        inThread: false,
        authorDid: ALICE,
        authorHandle: "alice.test",
        text: "r119",
        createdAt: "2026-01-01T00:00:00.000Z",
        receivedAt: now,
        targetKind: "update",
        targetRkey: anchorRkey,
        parentRkey: anchorRkey,
        attachmentCount: 0,
      },
    ]);
  });

  it("filters by an update or escalation, or by anything that belongs to it", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    const [replyRkey = ""] = (
      await coord.respond({ scopeKey: "thread-1", target: anchorRkey, markdown: "more" })
    ).rkeys;
    const { rkey } = await answer(coord, PROJECT, "on the update", bot(anchorRkey));
    await answer(coord, ESCALATIONS, "on the escalation", bot(escalationRkey));

    expect(listed(coord)).toEqual(["on the update", "on the escalation"]);
    expect(listed(coord, { target: escalationRkey })).toEqual(["on the escalation"]);
    for (const target of [anchorRkey, replyRkey, rkey]) {
      expect(listed(coord, { target })).toEqual(["on the update"]);
    }
  });

  it("leaves out what no agent was meant to get", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const prompt = (await coord.escalate(escalation({ kind: "bb_approval" }))).escalation;
    const parent = bot(anchorRkey);

    await coord.handleIncomingMessage(client.say(PROJECT, MALLORY, "unauthorized", parent));
    const bridged = client.say(PROJECT, ALICE, "bridged", parent);
    await coord.handleIncomingMessage({ ...bridged, bridged: true });
    onReply.mockRejectedValueOnce(new Error("host is down"));
    await coord.handleIncomingMessage(client.say(PROJECT, ALICE, "undelivered", parent));
    onReply.mockResolvedValueOnce({ outcome: "validation_error", hint: "yes or no?" });
    const toPrompt = () => client.say(ESCALATIONS, ALICE, "maybe", bot(prompt.escalationRkey));
    expect(await coord.handleIncomingMessage(toPrompt())).toBe("rejected");
    expect(await coord.handleIncomingMessage(toPrompt())).toBe("delivered");

    expect(listed(coord)).toEqual([]);
    expect(matchOf(2)).not.toHaveProperty("responseId");
  });

  it("tells apart responses whose authors used the same record key", async () => {
    client.roles = [{ rkey: "ops", name: "ops" }];
    client.members = [member(BOB, "bob.test", { roles: ["ops"] })];
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const first = client.say(PROJECT, ALICE, "from alice", bot(anchorRkey));
    const twin = client.say(PROJECT, BOB, "from bob", bot(anchorRkey));
    const second = { ...twin, rkey: first.rkey, uri: twin.uri.replace(twin.rkey, first.rkey) };
    // At the same time, so the first is still being delivered when the second gets its ID.
    await Promise.all([first, second].map((message) => coord.handleIncomingMessage(message)));

    const ids = coord.listResponses("thread-1").map((response) => response.responseId);
    expect(ids).toHaveLength(2);
    expect([...ids].sort()).toEqual([
      first.rkey,
      expect.stringMatching(new RegExp(`^${first.rkey}-[0-9a-f]{4}$`)),
    ]);
    expect([matchOf(0), matchOf(1)].map((match) => match.responseId).sort()).toEqual([...ids].sort());
    for (const id of ids) {
      const { authorDid } = store.getResponse("thread-1", id) ?? {};
      await coord.respond({ scopeKey: "thread-1", target: id, markdown: "hi" });
      expect(client.sent.at(-1)?.parent).toEqual({ did: authorDid, rkey: first.rkey });
    }
  });

  it("doesn't deliver a reply again when it can't be stored", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    vi.spyOn(store, "saveResponse").mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    await answer(coord, PROJECT, "hi", bot(anchorRkey));
    await coord.reconcileOpenThreads();
    expect(texts()).toEqual(["hi"]);
    expect(logger.entries).toContainEqual(expect.objectContaining({ level: "error" }));
  });

  it("has a response while it is being delivered, so a running turn can use it", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const seen: string[][] = [];
    onReply.mockImplementationOnce(async (match) => {
      const target = match.responseId ?? "";
      await coord.respond({ scopeKey: "thread-1", target, markdown: "instant aside reply" });
      await coord.reactToMessage({ scopeKey: "thread-1", target, emoji: "👍" });
      seen.push(coord.listResponses("thread-1").map((response) => response.responseId));
      return { outcome: "delivered" };
    });

    const { rkey } = await answer(coord, PROJECT, "hi", bot(anchorRkey));
    expect(seen).toEqual([[rkey]]);
    expect(client.sent.at(-1)).toMatchObject({ text: "instant aside reply", parent: alice(rkey) });
    expect(client.reactions).toContainEqual(expect.objectContaining({ emoji: "👍" }));
    expect(listed(coord)).toEqual(["hi"]);
  });

  it.each<[string, "failed" | "rejected", OnReply]>([
    [
      "couldn't deliver",
      "failed",
      async () => {
        throw new Error("host is down");
      },
    ],
    ["rejected", "rejected", async () => ({ outcome: "validation_error", hint: "yes or no?" })],
  ])("drops a response the host %s, and stores the next attempt", async (_name, result, reply) => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const during: string[][] = [];
    onReply.mockImplementationOnce(async (...args) => {
      during.push(listed(coord));
      return reply(...args);
    });

    const message = client.say(PROJECT, ALICE, "hi", bot(anchorRkey));
    expect(await coord.handleIncomingMessage(message)).toBe(result);
    expect(during).toEqual([["hi"]]);
    expect(listed(coord)).toEqual([]);

    // A failed message is retried. A rejected one is settled, so the person writes again.
    if (result === "failed") await coord.reconcileOpenThreads();
    else await answer(coord, PROJECT, "hi", bot(anchorRkey));
    expect(texts()).toEqual(["hi", "hi"]);
    expect(coord.listResponses("thread-1").map((response) => response.responseId)).toEqual([
      matchOf(1).responseId,
    ]);
  });

  it("drops a rejected response even when the hint can't be sent", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    onReply.mockResolvedValueOnce({ outcome: "validation_error", hint: "yes or no?" });
    vi.spyOn(client, "sendViaOutbox").mockRejectedValueOnce(new Error("offline"));

    const message = client.say(PROJECT, ALICE, "hi", bot(anchorRkey));
    expect(await coord.handleIncomingMessage(message)).toBe("failed");
    expect(listed(coord)).toEqual([]);
  });

  it("still frees a failed reply when its response can't be removed", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    onReply.mockRejectedValueOnce(new Error("host is down"));
    vi.spyOn(store, "deleteResponse").mockImplementationOnce(() => {
      throw new Error("disk full");
    });

    const message = client.say(PROJECT, ALICE, "hi", bot(anchorRkey));
    expect(await coord.handleIncomingMessage(message)).toBe("failed");
    await coord.reconcileOpenThreads();
    expect(texts()).toEqual(["hi", "hi"]);
    expect(listed(coord)).toEqual(["hi"]);
  });
});

describe("InMemoryCoordinatorStore responses", () => {
  it("finds one by ID, URI or key, and refuses an ambiguous key", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const { rkey, uri } = await answer(coord, PROJECT, "hi", bot(anchorRkey));
    const [saved] = store.listResponses("thread-1");
    if (!saved) throw new Error("nothing was stored");

    store.saveResponse({ ...saved, responseId: "a" });
    for (const id of ["a", uri, rkey]) expect(store.getResponse("thread-1", id)?.uri).toBe(uri);
    store.saveResponse({ ...saved, responseId: "b", uri: `${uri}x` });
    expect(store.getResponse("thread-1", "b")?.uri).toBe(`${uri}x`);
    expect(() => store.getResponse("thread-1", rkey)).toThrow(
      `Multiple responses share key "${rkey}"; use the full response ID from kinglet_list_responses.`,
    );
    expect(store.getResponse("thread-2", rkey)).toBeNull();
    // An ID that is also a shared key still names one response.
    store.saveResponse({ ...saved, responseId: rkey });
    expect(store.getResponse("thread-1", rkey)?.uri).toBe(uri);
  });
});

describe("reactToMessage", () => {
  it("reacts to responses, updates, escalations and its own replies", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;
    const [replyRkey = ""] = (
      await coord.respond({ scopeKey: "thread-1", target: anchorRkey, markdown: "more", openThread: false })
    ).rkeys;
    const inChannel = await answer(coord, PROJECT, "hi", bot(anchorRkey));
    const thread = await openThread(coord, PROJECT, anchorRkey);
    const inThread = await answer(coord, thread, "hi there");
    client.reactions.length = 0;

    const cases = [
      ["response", PROJECT, alice(inChannel.rkey)],
      ["response", thread, alice(inThread.rkey)],
      ["update", PROJECT, bot(anchorRkey)],
      ["escalation", ESCALATIONS, bot(escalationRkey)],
      ["reply", PROJECT, bot(replyRkey)],
    ] as const;
    for (const [targetKind, , { rkey }] of cases) {
      expect(
        await coord.reactToMessage({ scopeKey: "thread-1", target: rkey, emoji: " 👀 " }),
      ).toEqual({ targetKind, rkey });
    }
    expect(client.reactions).toEqual(
      cases.map(([, space, message]) => ({ target: { space, ...message }, emoji: "👀" })),
    );
  });

  it("needs an emoji, and reports a reaction that failed", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const input = { scopeKey: "thread-1", target: anchorRkey };
    await expect(coord.reactToMessage({ ...input, emoji: " " })).rejects.toThrow(
      "An emoji is required.",
    );
    client.failures.react = new Error("Forbidden");
    await expect(coord.reactToMessage({ ...input, emoji: "👀" })).rejects.toThrow("Forbidden");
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
    const unauthorized = client.say(PROJECT, MALLORY, "psst", bot(anchorRkey));
    expect(await coord.handleIncomingMessage(unauthorized)).toBe("unauthorized");
    for (const message of [
      client.say(PROJECT, ALICE, "to Mallory", { did: MALLORY, rkey: unauthorized.rkey }),
      client.say(PROJECT, BOT, "me", bot(anchorRkey)),
      client.say(PROJECT, ALICE, "chatter"),
      client.say(PROJECT, ALICE, "same key, other author", { did: BOB, rkey: anchorRkey }),
    ]) {
      expect(await coord.handleIncomingMessage(message)).toBe("ignored");
    }
    expect(onReply).not.toHaveBeenCalled();
  });

  it("follows a conversation that goes on under a person's own reply", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const { escalationRkey } = (await coord.escalate(escalation())).escalation;

    let last = await answer(coord, PROJECT, "one", bot(anchorRkey));
    last = await answer(coord, PROJECT, "two", alice(last.rkey));
    await answer(coord, PROJECT, "three", alice(last.rkey));
    for (const call of [1, 2]) {
      expect(matchOf(call)).toMatchObject({ kind: "status", via: "alias_reply", anchor: { anchorRkey } });
    }

    const yes = await answer(coord, ESCALATIONS, "yes", bot(escalationRkey));
    await answer(coord, ESCALATIONS, "wait", alice(yes.rkey));
    expect(matchOf(4)).toMatchObject({ via: "alias_reply", escalation: { escalationRkey } });

    // Being in the conversation doesn't let anyone else in.
    const intruder = client.say(ESCALATIONS, MALLORY, "do it", alice(yes.rkey));
    expect(await coord.handleIncomingMessage(intruder)).toBe("unauthorized");
    await coord.resolveEscalation(escalationRkey);
    const late = client.say(ESCALATIONS, ALICE, "too late", alice(yes.rkey));
    expect(await coord.handleIncomingMessage(late)).toBe("ignored");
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
    const thread = await openThread(coord, PROJECT, anchorRkey);
    const claim = vi.spyOn(store, "claimReply");
    const where = inThread ? thread : PROJECT;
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
      await coord.escalate(escalation({ markdown: LONG }))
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

    await coord.reconcileOpenThreads();
    const input = { scopeKey: "thread-1", target: anchorRkey, markdown: "more" };
    expect(await coord.respond(input)).toMatchObject({ channelRef: thread.space, inThread: true });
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

  it("binds a thread on an inline reply", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const input = { scopeKey: "thread-1", target: anchorRkey, markdown: "more", openThread: false };
    const [replyRkey = ""] = (await coord.respond(input)).rkeys;
    const thread = await openThread(coord, PROJECT, replyRkey);
    expect(store.getAnchor(anchorRkey)?.threadSpaceRef).toBe(thread);
  });

  it("opens a new thread after one was deleted", async () => {
    const coord = coordinator();
    const { anchorRkey } = await coord.postStatus(status());
    const space = await openThread(coord, PROJECT, anchorRkey);
    client.threads = [];
    await coord.handleLiveEvent({ $type: "threadRemovedEvent", space });
    expect(client.watched).toEqual([]);
    const input = { scopeKey: "thread-1", target: anchorRkey, markdown: "more" };
    const { channelRef } = await coord.respond(input);
    expect(channelRef).not.toBe(space);
    expect(client.watched).toEqual([channelRef]);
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
    const { anchorRkey } = await coord.postStatus(status());
    const thread = await openThread(coord, PROJECT, anchorRkey);
    client.emitMessage(client.say(thread, BOB, "before"));
    await vi.waitFor(() => expect(texts()).toEqual(["before"]));

    // Bob lost the role while the socket was down.
    client.members = [member(BOB, "bob.test")];
    client.say(thread, BOB, "not anymore");
    client.say(thread, ALICE, "missed");
    client.emitEpoch(2);
    await vi.waitFor(() => expect(texts()).toEqual(["before", "missed"]));
  });

  it("holds the cursor at a failed message, so a restart still delivers it", async () => {
    const before = coordinator();
    const { anchorRkey } = await before.postStatus(status());
    const thread = await openThread(before, PROJECT, anchorRkey);
    onReply.mockRejectedValueOnce(new Error("host is down"));
    expect(await before.handleIncomingMessage(client.say(thread, ALICE, "first"))).toBe("failed");
    expect(await before.handleIncomingMessage(client.say(thread, ALICE, "second"))).toBe("delivered");
    before.dispose();

    onReply.mockClear();
    await coordinator().start();
    expect(texts()).toEqual(["first"]);
  });

  it("stops watching updates that went quiet, until the agent responds", async () => {
    const coord = coordinator({ anchorWindowMs: 1000 });
    const { anchorRkey } = await coord.postStatus(status());
    const thread = await openThread(coord, PROJECT, anchorRkey);
    await coord.reconcileOpenThreads();
    expect(client.watched).toEqual([thread]);

    now += 1001;
    await coord.reconcileOpenThreads();
    expect(client.watched).toEqual([]);

    await coord.respond({ scopeKey: "thread-1", target: anchorRkey, markdown: "more" });
    expect(client.watched).toEqual([thread]);
    await coord.reconcileOpenThreads();
    expect(client.watched).toEqual([thread]);
  });

  it("counts a reply in the channel as activity on its update", async () => {
    const coord = coordinator({ anchorWindowMs: 1000 });
    const { anchorRkey } = await coord.postStatus(status());
    now += 900;
    await answer(coord, PROJECT, "hi", bot(anchorRkey));
    now += 900;
    const thread = client.openThread(PROJECT, anchorRkey);
    await coord.reconcileOpenThreads();
    expect(client.watched).toEqual([thread.space]);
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
    await openThread(coord, PROJECT, anchorRkey);
    coord.dispose();

    expect(client.watched).toEqual([]);
    const reply: IncomingMessage = client.say(PROJECT, ALICE, "hi", bot(anchorRkey));
    client.emitMessage(reply);
    expect(await coord.handleIncomingMessage(reply)).toBe("ignored");
    expect(onReply).not.toHaveBeenCalled();
  });
});

describe("externalUrl", () => {
  it.each([
    null,
    "http://localhost:3000/t",
    "http://app.localhost/t",
    "http://127.0.0.1:38886/t",
    "http://[::1]/t",
    "http://0x7f.1/t",
    "javascript:alert(1)",
    "not a url",
  ])("refuses %j", (url) => expect(externalUrl(url)).toBeNull());

  it("keeps an address others can open", () => {
    expect(externalUrl("https://bb.example/t/1")).toBe("https://bb.example/t/1");
  });
});
