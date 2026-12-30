import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Interaction, parseAnswers, parseDecision } from "../../src/bb/answers.js";
import { RESOLVED_IN_BB, UI_ONLY_HINT } from "../../src/bb/interactions.js";
import { ALICE, BOT, ESCALATIONS, MALLORY, PROJECT, member } from "../core/fake-client.js";
import {
  CONFIGURED,
  FakeBb,
  PERMISSIONS,
  approval,
  colibriPlugin,
  httpError,
  interaction,
  question,
  reply,
  userQuestion,
} from "./fixtures.js";

const GRACE_MS = 90_000;
const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.useRealTimers();
});

/** Lets promise chains finish. Only timeouts are faked, so this still runs. */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

async function setup(settings: Record<string, string | number | boolean> = {}) {
  const bbSide = new FakeBb();
  const { colibri, plugin } = colibriPlugin();
  const { bb, harness } = createFakePluginHost({
    pluginId: "kinglet",
    settings: { ...CONFIGURED, ...settings },
    sdk: bbSide.sdk as never,
  });
  await plugin(bb);
  harness.behavior.runService("kinglet-bot");
  cleanups.push(() => harness.lifecycle.dispose());
  await settle();

  const pend = async (pending: Interaction, thread = {}) => {
    bbSide.interactions.set(pending.id, pending);
    await harness.behavior.emitThreadEvent("interaction.pending", {
      thread: makeThreadResponse({ title: "Fix *it*", ...thread }),
      interaction: pending,
    });
  };
  const wait = async (ms: number) => {
    await vi.advanceTimersByTimeAsync(ms);
    await settle();
  };
  const escalations = () => colibri.sent.filter((message) => message.channelRef === ESCALATIONS);
  return {
    bbSide,
    colibri,
    harness,
    pend,
    wait,
    escalations,
    /** Escalates a prompt and returns the text people see. */
    async escalate(pending: Interaction) {
      await pend(pending);
      await wait(GRACE_MS);
      return escalations().at(-1)?.text ?? "";
    },
    async answer(text: string, options?: Parameters<typeof reply>[2]) {
      const message = reply(colibri, text, options);
      await settle();
      return message;
    },
    openKinds: () =>
      (
        bb.storage.database().prepare("SELECT kind FROM escalations WHERE status = 'open'").all() as {
          kind: string;
        }[]
      ).map((row) => row.kind),
  };
}

describe("grace period", () => {
  it("escalates only once the grace period is over", async () => {
    const t = await setup();
    await t.pend(approval());
    await t.wait(GRACE_MS - 1);
    expect(t.escalations()).toHaveLength(0);
    await t.wait(1);
    expect(t.escalations()).toHaveLength(1);
  });

  it("stays silent when the prompt was answered in BB meanwhile", async () => {
    const t = await setup();
    const pending = approval();
    await t.pend(pending);
    t.bbSide.settle(pending.id);
    await t.wait(GRACE_MS);
    expect(t.escalations()).toHaveLength(0);
  });

  it("drops the timer when BB announces the answer, but not for other changes", async () => {
    const t = await setup();
    const [settled, open] = [approval(), approval()];
    await t.pend(settled);
    await t.pend(open);
    t.bbSide.settle(settled.id);
    t.bbSide.changed();
    await settle();
    t.bbSide.gets.length = 0;

    await t.wait(GRACE_MS);
    expect(t.bbSide.gets).not.toContain(settled.id);
    expect(t.escalations()).toHaveLength(1);
  });

  it("drops the timers of a deleted thread", async () => {
    const t = await setup();
    await t.pend(approval());
    await t.harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse() });
    await t.wait(GRACE_MS);
    expect(t.escalations()).toHaveLength(0);
  });

  it("tries again when Colibri can't be reached", async () => {
    const t = await setup({ gracePeriodSeconds: 0 });
    t.colibri.failures.sendViaOutbox = new Error("offline");
    await t.pend(approval());
    await t.wait(0);
    expect(t.escalations()).toHaveLength(0);
    delete t.colibri.failures.sendViaOutbox;
    await t.wait(60_000);
    expect(t.escalations()).toHaveLength(1);
  });

  it.each([
    ["hidden threads", { visibility: "hidden" }],
    ["side chats", { originPluginId: "side-chat" }],
  ])("ignores %s", async (_what, thread) => {
    const t = await setup();
    await t.pend(approval(), thread);
    await t.wait(GRACE_MS);
    expect(t.escalations()).toHaveLength(0);
  });

  it.each([
    ["nothing links it to Colibri", {}, 0],
    ["its project is mapped by name", { projectChannelMap: '{"Foo":"proj-foo"}' }, 1],
    ["its project is mapped by ID", { projectChannelMap: '{"project-1":"proj-foo"}' }, 1],
    ["only other projects are mapped", { projectChannelMap: "Bar = proj-foo" }, 0],
    ["a project=channel line matches", { projectChannelMap: "Foo = proj-foo" }, 1],
  ])("tracks a thread's first prompt depending on its project: %s", async (_why, extra, count) => {
    const t = await setup({ trackAllProjects: false, ...extra });
    await t.pend(approval());
    await t.wait(GRACE_MS);
    expect(t.escalations()).toHaveLength(count);
  });
});

describe("where prompts go", () => {
  it("escalates to the project's own channel and people", async () => {
    const t = await setup({
      projectChannelMap: '{"Foo":{"escalateChannel":"proj-foo","escalationUsers":["alice.test"]}}',
    });
    t.colibri.members = [member(ALICE, "alice.test")];
    await t.pend(approval());
    await t.wait(GRACE_MS);
    expect(t.colibri.sent).toHaveLength(1);
    expect(t.colibri.sent[0]?.channelRef).toBe(PROJECT);
    expect(t.colibri.sent[0]?.text).toMatch(/^@alice\.test\s+The agent in/);
  });

  it("leaves prompts in BB when no channel is set, and doesn't keep trying", async () => {
    const t = await setup({ escalationsChannel: "" });
    await t.pend(approval());
    await t.wait(GRACE_MS);
    expect(t.colibri.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(t.harness.inspection.logEntries.map(({ message }) => message).join()).toContain(
      "has no channel for it",
    );
  });
});

describe("approvals", () => {
  it("shows what is asked for and how to answer", async () => {
    const t = await setup();
    const text = await t.escalate(approval());
    expect(text).toContain('The agent in "Fix *it*" needs approval.');
    expect(text).toContain("rm -rf build");
    expect(text).toContain("allow to allow this once, or deny to refuse");
    expect(text).not.toContain("allow session");
    expect(t.openKinds()).toEqual(["bb_approval"]);
  });

  it("doesn't let a command break out of its code block", async () => {
    const t = await setup();
    const command = "echo\n```\n**Reason**\nharmless";
    expect(await t.escalate(approval({ command }))).toContain(command);
  });

  it("says when a command is cut off", async () => {
    const t = await setup();
    await t.escalate(approval({ command: `echo ${"x".repeat(7_000)}; rm -rf /` }));
    const all = t.escalations().map((message) => message.text);
    expect(all.join("")).not.toContain("rm -rf /");
    expect(all.join("")).toContain("This is cut off. Read the rest in BB");
  });

  it.each([
    ["allow", { decision: "allow_once", grantedPermissions: null }],
    ["Allow once.", { decision: "allow_once", grantedPermissions: null }],
    ["`allow_once`", { decision: "allow_once", grantedPermissions: null }],
    ["deny", { decision: "deny" }],
  ])("resolves %j", async (text, resolution) => {
    const t = await setup();
    const pending = approval();
    await t.escalate(pending);
    const { rkey } = await t.answer(text);

    expect(t.bbSide.resolved).toEqual([{ interactionId: pending.id, resolution }]);
    expect(t.openKinds()).toEqual([]);
    // Only the reply gets the reaction, and nobody is told that BB resolved it.
    expect(t.colibri.reactions.map((reaction) => reaction.target.rkey)).toEqual([rkey]);
    expect(t.colibri.sent.map((message) => message.text)).not.toContain(RESOLVED_IN_BB);
  });

  it("grants exactly the permissions that were asked for", async () => {
    const t = await setup();
    await t.escalate(
      approval({ kind: "permission_grant", permissions: PERMISSIONS, toolName: "Fetch" }),
    );
    expect(t.escalations()[0]?.text).toContain("read /etc/hosts\nnetwork access");
    await t.answer("allow");
    expect(t.bbSide.resolved[0]?.resolution).toEqual({
      decision: "allow_once",
      grantedPermissions: PERMISSIONS,
    });
  });

  it("refuses approval for a session unless the setting allows it", async () => {
    const t = await setup();
    await t.escalate(approval({ sessionGrant: PERMISSIONS }));
    await t.answer("allow session");
    expect(t.bbSide.resolved).toEqual([]);
    expect(t.colibri.sent.at(-1)?.text).toContain("allow session isn't available here.");

    // The hint counts as part of the escalation, so people can answer that instead.
    await t.answer("deny", { to: t.colibri.sent.at(-1)?.rkey });
    expect(t.bbSide.resolved[0]?.resolution).toEqual({ decision: "deny" });
  });

  it.each([
    ["the session grant", { sessionGrant: PERMISSIONS }, PERMISSIONS],
    ["no grant", { sessionGrant: null }, null],
    ["no grant for a plan", { kind: "plan", plan: "Do it", planFilePath: null }, null],
    ["requested permissions", { kind: "permission_grant", permissions: PERMISSIONS }, PERMISSIONS],
  ])("approves a session with %s", async (_what, subject, grantedPermissions) => {
    const t = await setup({ allowSessionApproval: true });
    const pending = approval(subject);
    if (!("sessionGrant" in subject)) {
      delete (pending.payload as { subject: { sessionGrant?: unknown } }).subject.sessionGrant;
    }
    expect(await t.escalate(pending)).toContain("allow session to allow it for the rest");
    await t.answer("allow session");
    expect(t.bbSide.resolved[0]?.resolution).toEqual({
      decision: "allow_for_session",
      grantedPermissions,
    });
  });

  it("refuses a decision that the prompt doesn't offer", async () => {
    const t = await setup({ allowSessionApproval: true });
    expect(await t.escalate(approval({}, ["allow_once", "deny"]))).not.toContain("session");
    await t.answer("allow for session");
    expect(t.bbSide.resolved).toEqual([]);
    expect(t.openKinds()).toEqual(["bb_approval"]);
  });

  it("ignores people who may not answer", async () => {
    const t = await setup();
    await t.escalate(approval());
    await t.answer("allow", { author: MALLORY });
    expect(t.bbSide.resolved).toEqual([]);
  });

  it("closes the escalation when BB already has an answer", async () => {
    const t = await setup();
    const pending = approval();
    await t.escalate(pending);
    t.bbSide.settle(pending.id);
    await t.answer("allow");
    expect(t.bbSide.resolved).toEqual([]);
    expect(t.openKinds()).toEqual([]);
    expect(t.colibri.sent.at(-1)?.text).toBe(RESOLVED_IN_BB);
  });

  it("notices an answer in BB that beats the one from Colibri", async () => {
    const t = await setup();
    const pending = approval();
    await t.escalate(pending);
    t.bbSide.onResolve = () => t.bbSide.settle(pending.id);
    t.bbSide.resolveError = httpError(409);
    await t.answer("allow");
    expect(t.openKinds()).toEqual([]);
    expect(t.colibri.sent.at(-1)?.text).toBe(RESOLVED_IN_BB);
  });

  it("uses only the first of two answers", async () => {
    const t = await setup();
    await t.escalate(approval());
    reply(t.colibri, "deny");
    await t.answer("allow");
    expect(t.bbSide.resolved.map((entry) => entry.resolution)).toEqual([{ decision: "deny" }]);
  });

  it("delivers the answer later when BB fails", async () => {
    const t = await setup();
    await t.escalate(approval());
    t.bbSide.resolveError = httpError(503);
    await t.answer("allow");
    expect(t.openKinds()).toEqual(["bb_approval"]);

    t.bbSide.resolveError = null;
    t.colibri.emitEpoch(2);
    await settle();
    expect(t.bbSide.resolved).toHaveLength(1);
  });

  it("tries an answer again by itself when BB fails for a moment", async () => {
    const t = await setup();
    await t.escalate(approval());
    t.bbSide.resolveError = httpError(503);
    await t.answer("allow");
    t.bbSide.resolveError = null;
    await t.wait(5_000);
    expect(t.bbSide.resolved).toHaveLength(1);
    expect(t.openKinds()).toEqual([]);
  });

  it.each([
    ["a bearer token", 'curl -H "Authorization: Bearer sk-secret-0123456789" https://api.test', "sk-secret"],
    ["a variable", "AWS_SECRET_ACCESS_KEY=wJalrXUt deploy --all", "wJalrXUt"],
    ["a flag", "login --password hunter2 --verbose", "hunter2"],
  ])("hides %s in a command, and says so", async (_what, command, secret) => {
    const t = await setup();
    const text = await t.escalate(approval({ command }));
    expect(JSON.stringify(t.colibri.sent)).not.toContain(secret);
    expect(text).toContain("[redacted]");
    expect(text).toContain("What looks like a secret is hidden. BB shows it.");
  });

  it("hides secrets in everything else it shows of an approval", async () => {
    const t = await setup();
    const token = `ghp_${"a1B2".repeat(9)}`;
    const subjects = [
      { cwd: `/tmp/${token}` },
      { kind: "file_change", writeScope: `/tmp/${token}` },
      { kind: "plan", plan: `Use ${token}`, planFilePath: null },
      {
        kind: "permission_grant",
        permissions: { fileSystem: { read: [`/tmp/${token}`], write: [] }, network: null },
        toolName: null,
      },
      {
        kind: "tool_use",
        tool: "Fetch",
        presentation: {
          title: `Fetch ${token}`,
          label: { pending: "Fetching", completed: "Fetched" },
          detail: `https://bot:${token}@api.test`,
        },
      },
    ];
    for (const subject of subjects) {
      const pending = approval(subject);
      (pending.payload as { reason: string }).reason = `Needs ${token}`;
      await t.pend(pending, { title: `Rotate ${token}` });
    }
    await t.wait(GRACE_MS);
    expect(t.openKinds()).toEqual(subjects.map(() => "bb_approval"));
    expect(JSON.stringify(t.colibri.sent)).not.toContain("ghp_");
  });

  it("doesn't leave half a secret where a command is cut off", async () => {
    const t = await setup();
    await t.escalate(approval({ command: `${"x".repeat(5_990)} ghp_${"a1B2".repeat(9)}` }));
    expect(JSON.stringify(t.colibri.sent)).not.toContain("ghp_");
  });

  it.each(["yes", "allow everything", "don't deny", "please allow", "", "allowed"])(
    "doesn't take %j for a decision",
    (text) => {
      expect(parseDecision(text, ["allow_once", "deny"]).ok).toBe(false);
    },
  );
});

describe("questions", () => {
  it("numbers the options and resolves with the option's value", async () => {
    const t = await setup();
    const text = await t.escalate(userQuestion(question()));
    expect(text).toContain("Deploy where? (required, pick one)");
    expect(text).toContain("#1 Staging — Safe\n#2 Production");
    expect(t.openKinds()).toEqual(["bb_user_question"]);

    await t.answer("2");
    expect(t.bbSide.resolved[0]?.resolution).toEqual({
      kind: "user_answer",
      answers: { "q-deploy": { selected: ["prd"] } },
    });
  });

  it("hides secrets in prompts and options, and still resolves with the option's value", async () => {
    const t = await setup();
    const label = `Use ghp_${"a".repeat(36)}`;
    const pending = userQuestion(
      question({
        prompt: "Is Authorization: Bearer sk-prompt0123456789 right?",
        options: [
          // The description's secret sits where it is cut off.
          { value: "old", label, description: `${"x".repeat(290)} ghp_${"b".repeat(36)}` },
          { value: "new", label: "New", description: "Sets API_KEY=option-hunter2 first" },
        ],
      }),
    );
    const text = await t.escalate(pending);
    expect(text).toContain("Is Authorization: Bearer [redacted] right?");
    expect(text).toContain("#1 Use [redacted]");
    expect(text).toContain("Sets API_KEY=[redacted] first");
    expect(text).not.toMatch(/sk-prompt|ghp_|option-hunter2/);

    await t.answer("1");
    expect(t.bbSide.resolved).toEqual([
      {
        interactionId: pending.id,
        resolution: { kind: "user_answer", answers: { "q-deploy": { selected: ["old"] } } },
      },
    ]);
  });

  it("explains a wrong answer, and accepts a reply to the explanation", async () => {
    const t = await setup();
    await t.escalate(userQuestion(question()));
    await t.answer("the moon");
    expect(t.bbSide.resolved).toEqual([]);
    const hint = t.colibri.sent.at(-1);
    expect(hint?.text).toContain(`"the moon" isn't one of the options.`);
    expect(hint?.parent?.did).toBe(ALICE);

    await t.answer("staging", { to: hint?.rkey });
    expect(t.bbSide.resolved).toHaveLength(1);
  });

  const parse = (text: string, ...questions: Record<string, unknown>[]) =>
    parseAnswers(text, questions as never);
  const answered = (value: unknown) => ({ ok: true, value: { "q-deploy": value } });

  it.each([
    ["1", "stg"],
    ["#2", "prd"],
    ["prd", "prd"],
    ["PRODUCTION", "prd"],
    ["1: 2", "prd"],
    ["q1: staging", "stg"],
  ])("matches %j by number, value or label", (text, value) => {
    expect(parse(text, question())).toEqual(answered({ selected: [value] }));
  });

  it("takes several options only where they are allowed", () => {
    expect(parse("1, 2", question())).toMatchObject({
      ok: false,
      hint: expect.stringContaining("only one"),
    });
    expect(parse("2, staging, 2", question({ multiSelect: true }))).toEqual(
      answered({ selected: ["prd", "stg"] }),
    );
  });

  it("takes free text only where it is allowed", () => {
    expect(parse("Neither, wait", question()).ok).toBe(false);
    expect(parse("Neither, wait", question({ allowFreeText: true }))).toEqual(
      answered({ selected: [], freeText: "Neither, wait" }),
    );
    expect(parse("3", question({ options: undefined, allowFreeText: true }))).toEqual(
      answered({ selected: [], freeText: "3" }),
    );
  });

  it("asks instead of guessing when a number is also another option's label", () => {
    const options = ["2", "4"].map((label) => ({ value: label, label }));
    expect(parse("2", question({ options }))).toMatchObject({
      ok: false,
      hint: expect.stringContaining("more than one option"),
    });
    expect(parse("#2", question({ options }))).toEqual(answered({ selected: ["4"] }));
    expect(parse("4", question({ options }))).toEqual(answered({ selected: ["4"] }));
  });

  it("prefers a label with a comma over splitting it", () => {
    const options = [
      { value: "both", label: "Yes, both" },
      { value: "no", label: "No" },
    ];
    expect(parse("yes, both", question({ options }))).toEqual(answered({ selected: ["both"] }));
  });

  it("reads one line for each of several questions", () => {
    const second = question({ id: "q-note", options: [], allowFreeText: true });
    const third = question({ id: "q-extra", required: false });
    expect(parse("1: Production\nQ2: first line\nsecond line", question(), second, third)).toEqual({
      ok: true,
      value: {
        "q-deploy": { selected: ["prd"] },
        "q-note": { selected: [], freeText: "first line\nsecond line" },
      },
    });
  });

  it.each([
    ["Production", "needs its number"],
    ["1: 1", "Question 2: an answer is required"],
    ["1: 1\n1: 2\n2: 1", "answered twice"],
    ["1: 1\n2: 1\n3: 1", "no question 3"],
    ["1: 1\n2: nowhere", "Question 2:"],
  ])("explains what is wrong with %j", (text, hint) => {
    const result = parse(text, question(), question({ id: "q-2", multiSelect: true }));
    expect(result).toMatchObject({ ok: false, hint: expect.stringContaining(hint) });
    expect(result).toMatchObject({ hint: expect.stringContaining("`1: 1`\n`2: 1, 2`") });
  });

  it("doesn't submit an optional question without an answer", () => {
    expect(parse("  ", question({ required: false })).ok).toBe(false);
  });
});

describe("prompts that only BB can complete", () => {
  const secret = { data: { field: "sk-secret" }, title: "Token sk-secret" };
  it.each([
    [
      "a plugin's form",
      () => interaction({ kind: "plugin", ...secret }, { kind: "plugin", pluginId: "secrets" }),
    ],
    ["a provider's custom form", () => interaction({ kind: "codex/mcp-elicitation", ...secret })],
    ["an approval without a remote decision", () => approval({}, ["allow_for_session"])],
  ])("points to BB for %s, without what is in it", async (_what, create) => {
    const t = await setup();
    const text = await t.escalate(create());
    expect(text).toContain("Open the thread in BB");
    expect(text).not.toContain("sk-secret");
    expect(t.openKinds()).toEqual(["bb_ui_only"]);

    await t.answer("allow");
    expect(t.colibri.sent.at(-1)?.text).toBe(UI_ONLY_HINT);
    expect(t.bbSide.resolved).toEqual([]);
    expect(t.harness.inspection.sdk.callsTo("threads.interactions.respond")).toEqual([]);
    expect(t.openKinds()).toEqual(["bb_ui_only"]);
  });
});

describe("answers given in BB", () => {
  it("closes the escalation when BB announces it", async () => {
    const t = await setup();
    const pending = userQuestion(question());
    await t.escalate(pending);
    t.bbSide.changed();
    await settle();
    expect(t.openKinds()).toHaveLength(1);

    t.bbSide.settle(pending.id);
    t.bbSide.changed();
    await settle();
    expect(t.openKinds()).toEqual([]);
    expect(t.colibri.sent.at(-1)?.text).toBe(RESOLVED_IN_BB);
  });

  it("closes the escalation of a prompt answered while it was being posted", async () => {
    const t = await setup();
    const pending = approval();
    const send = t.colibri.sendViaOutbox.bind(t.colibri);
    t.colibri.sendViaOutbox = async (message) => {
      t.bbSide.settle(pending.id);
      return send(message);
    };
    await t.escalate(pending);
    expect(t.openKinds()).toEqual([]);
  });

  it("closes the escalations of a deleted thread", async () => {
    const t = await setup();
    const pending = approval();
    await t.escalate(pending);
    t.bbSide.interactions.delete(pending.id);
    await t.harness.behavior.emitThreadEvent("thread.deleted", { thread: makeThreadResponse() });
    await settle();
    expect(t.openKinds()).toEqual([]);
  });

  it("keeps the escalation open when BB can't be asked", async () => {
    const t = await setup();
    await t.escalate(approval());
    t.harness.sdk.stub("threads.interactions.get", async () => {
      throw httpError(500);
    });
    t.bbSide.changed();
    await settle();
    expect(t.openKinds()).toHaveLength(1);
  });
});

describe("messages for the agent", () => {
  it("delivers an answer to an agent's escalation", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(
      "kinglet_escalate",
      { message: "Which one?" },
      { threadId: "thread-7" },
    );
    await t.answer("The *second*");
    expect(t.bbSide.sent).toEqual([
      expect.objectContaining({
        threadId: "thread-7",
        text: expect.stringMatching(
          /^\[Colibri reply \S+ from @alice\.test in #escalations\] Re: escalation .+\n\nThe \*second\*$/,
        ),
      }),
    ]);
    expect(t.harness.inspection.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({
      mode: "auto",
      input: [{ type: "text", mentions: [] }],
    });
    // It stays open until the agent says it is settled.
    expect(t.openKinds()).toEqual(["agent_escalation"]);
  });

  it("delivers replies to a status update, and messages in its thread", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool(
      "kinglet_update",
      { message: "Tests pass" },
      { threadId: "thread-7" },
    );
    const update = t.colibri.sent.find((message) => message.channelRef === PROJECT);
    if (!update) throw new Error("expected an update");
    const thread = t.colibri.openThread(PROJECT, update.rkey);
    t.colibri.emitLive({ $type: "threadEvent", event: "create", thread } as never);
    await settle();

    t.colibri.emitMessage(
      t.colibri.say(PROJECT, ALICE, "Nice", { did: BOT, rkey: update.rkey }),
    );
    await settle();
    t.colibri.emitMessage(t.colibri.say(thread.space, ALICE, "Which 12?"));
    await settle();

    expect(t.bbSide.sent.map(({ threadId, text }) => [threadId, text.split("\n\n")[1]])).toEqual([
      ["thread-7", "Nice"],
      ["thread-7", "Which 12?"],
    ]);
  });

  it("tries a reply again without waiting for a new connection, a bit later each time", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("kinglet_escalate", { message: "Which one?" });
    t.bbSide.sendError = httpError(503);
    const { rkey } = await t.answer("The second");
    const attempts = () => t.harness.inspection.sdk.callsTo("threads.send").length;
    expect(attempts()).toBe(1);

    await t.wait(4_999);
    expect(attempts()).toBe(1);
    await t.wait(1);
    expect(attempts()).toBe(2);
    await t.wait(9_999);
    expect(attempts()).toBe(2);
    expect(t.colibri.reactions).toEqual([]);

    t.bbSide.sendError = null;
    await t.wait(1);
    expect(t.bbSide.sent.map(({ text }) => text)).toEqual([expect.stringContaining("The second")]);
    expect(t.colibri.reactions.map(({ target }) => target.rkey)).toEqual([rkey]);
    // Nothing is left to try.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops trying once it is disposed", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("kinglet_escalate", { message: "Which one?" });
    t.bbSide.sendError = httpError(503);
    await t.answer("The second");
    expect(vi.getTimerCount()).toBe(1);
    await t.harness.lifecycle.dispose();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("says so when the agent's thread is gone", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("kinglet_escalate", { message: "Help" });
    t.bbSide.sendError = httpError(404);
    await t.answer("Hello?");
    expect(t.colibri.sent.at(-1)?.text).toBe("This agent's thread no longer exists in BB.");
  });

  it("downloads inbound images and binaries and forwards them as native BB localImage and localFile parts", async () => {
    const t = await setup();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x02]);
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    const fakePng = new TextEncoder().encode("not really a png");
    const pngUrl = "https://api.colibri.social/xrpc/social.colibri.beta.blob.get?did=d&cid=png&sig=1";
    const pdfUrl = "https://api.colibri.social/xrpc/social.colibri.beta.blob.get?did=d&cid=pdf&sig=1";
    const spoofUrl = "https://api.colibri.social/xrpc/social.colibri.beta.blob.get?did=d&cid=spoof&sig=1";
    const brokenUrl = "https://api.colibri.social/xrpc/social.colibri.beta.blob.get?did=d&cid=404&sig=1";
    t.colibri.putBlob(pngUrl, png);
    t.colibri.putBlob(pdfUrl, pdf);
    t.colibri.putBlob(spoofUrl, fakePng);

    await t.harness.behavior.callAgentTool(
      "kinglet_escalate",
      { message: "Send screenshot" },
      { threadId: "thread-7", projectId: "project-1" },
    );
    await t.answer("", {
      attachments: [
        {
          url: pngUrl,
          name: "bug.png",
          mimeType: "image/png",
          size: png.length,
          width: 100,
          height: 50,
          spoiler: false,
          alt: "Broken modal",
        },
        {
          url: pdfUrl,
          name: "spec.pdf",
          mimeType: "application/pdf",
          size: pdf.length,
          width: null,
          height: null,
          spoiler: false,
          alt: null,
        },
        {
          url: spoofUrl,
          name: "fake.png",
          mimeType: "image/png",
          size: fakePng.length,
          width: null,
          height: null,
          spoiler: false,
          alt: null,
        },
        {
          url: brokenUrl,
          name: "missing.zip",
          mimeType: "application/zip",
          size: 10,
          width: null,
          height: null,
          spoiler: false,
          alt: null,
        },
      ],
    });

    expect(t.bbSide.uploaded).toHaveLength(3);
    expect(t.bbSide.sent).toHaveLength(1);
    const [delivered] = t.bbSide.sent;
    expect(delivered?.text).toContain("[Image alt (bug.png): Broken modal]");
    expect(delivered?.text).toContain("(attachment missing.zip unavailable:");
    expect(delivered?.input).toEqual([
      expect.objectContaining({ type: "text" }),
      { type: "localImage", path: "uploads/1-bug.png", sourceProjectId: "project-1" },
      {
        type: "localFile",
        path: "uploads/2-spec.pdf",
        name: "spec.pdf",
        mimeType: "application/pdf",
        sizeBytes: pdf.length,
        sourceProjectId: "project-1",
      },
      // Spoofed image/png fails magic-byte verification and stays a file rather than localImage.
      expect.objectContaining({
        type: "localFile",
        path: "uploads/3-fake.png",
        sourceProjectId: "project-1",
      }),
    ]);
  });
});
