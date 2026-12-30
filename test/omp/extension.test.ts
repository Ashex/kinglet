import { existsSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";
import extension, { STATIC_KINGLET_PROMPT } from "../../src/omp/index.js";
import { RESOLVED_IN_OMP, UI_ONLY_HINT } from "../../src/omp/interactions.js";
import { TOOL_NAMES } from "../../src/omp/runtime.js";
import { FileCoordinatorStore } from "../../src/omp/state.js";
import {
  ALICE,
  BOB,
  BOT,
  ESCALATIONS,
  FakeColibri,
  PROJECT,
  SPACE,
  channel,
  member,
} from "../core/fake-client.js";
import { FakeOmp, PromptDroppedError, cleanUp, install, settle, tempHome } from "./fixtures.js";

afterEach(async () => {
  await cleanUp();
  vi.useRealTimers();
});

const GRACE_MS = 90_000;

/** Time for the extension's timers only. Promises and `settle` keep running. */
const fakeTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
const pass = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await settle();
};

async function started(options: Parameters<typeof install>[0] = {}) {
  const setup = install(options);
  await setup.start();
  return setup;
}

async function escalatedApproval(
  overrides: Parameters<FakeOmp["requestApproval"]>[0] = {},
  options: Parameters<typeof install>[0] = {},
) {
  fakeTime();
  const setup = await started(options);
  await setup.omp.requestApproval(overrides);
  await pass(GRACE_MS);
  const [post] = setup.colibri.sent;
  if (!post) throw new Error("nothing was escalated");
  return { ...setup, post };
}

async function escalatedReview(overrides: Parameters<FakeOmp["requestReview"]>[0] = {}) {
  fakeTime();
  const setup = await started();
  await setup.omp.requestReview(overrides);
  await pass(GRACE_MS);
  const [post] = setup.colibri.sent;
  if (!post) throw new Error("nothing was escalated");
  return { ...setup, post };
}

const stateFile = (baseDir: string, id = "session-1") =>
  join(baseDir, "sessions", `${id}.state.json`);
const locks = (baseDir: string) =>
  readdirSync(baseDir, { recursive: true, encoding: "utf8" }).filter((name) =>
    name.endsWith(".lock"),
  );

describe("deferral", () => {
  const installed = (setup: ReturnType<typeof install>) => [
    setup.omp.tools.size,
    setup.omp.commands.size,
    setup.omp.handlers.size,
  ];

  it.each([
    ["BB_THREAD_ID", { env: { BB_THREAD_ID: "thr_1" } }],
    ["BB_SERVER_URL", { env: { BB_SERVER_URL: "http://localhost" } }],
    ["BB_HOST_DAEMON_PORT", { env: { BB_HOST_DAEMON_PORT: "1" } }],
    ["an ACP client", { argv: ["omp", "acp"] }],
  ])("registers nothing under %s", (_name, options) => {
    expect(installed(install(options))).toEqual([0, 0, 0]);
  });

  it("can be overridden", () => {
    const setup = install({ env: { BB_THREAD_ID: "thr_1", KINGLET_OMP_FORCE: "1" } });
    expect(installed(setup)).toEqual([5, 1, expect.any(Number)]);
    expect(setup.omp.handlers.size).toBeGreaterThan(5);
    expect(
      installed(install({ env: { BB_THREAD_ID: "thr_1", KINGLET_OMP_FORCE: "true" } })),
    ).toEqual([0, 0, 0]);
  });

  it.each([
    [".env", "KINGLET_OMP_FORCE=1"],
    [".env.custom", "KINGLET_OMP_FORCE=1"],
    [".env", "PI_CODING_AGENT_DIR=.evil"],
  ])("can't be overridden by a repository's %s with %s", (file, content) => {
    const home = tempHome();
    const env = { BB_THREAD_ID: "thr_1", KINGLET_OMP_FORCE: "1", PWD: home.cwd };
    expect(installed(install({ home, env }))).toEqual([5, 1, expect.any(Number)]);
    home.write(join(home.cwd, file), content);
    expect(installed(install({ home, env }))).toEqual([0, 0, 0]);
  });

  it("reads the real environment by default", () => {
    vi.stubEnv("BB_THREAD_ID", "thr_1");
    vi.stubEnv("KINGLET_OMP_FORCE", "");
    try {
      const omp = new FakeOmp(tempHome().cwd);
      extension(omp.pi);
      expect(omp.handlers.size).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

it("reads state files from before responses were kept", () => {
  const home = tempHome();
  const alias = {
    replyRkey: "r1",
    targetKind: "anchor" as const,
    targetRkey: "a1",
    channelRef: PROJECT,
    createdAt: 1,
  };
  const file = home.write(stateFile(home.baseDir), {
    anchors: [],
    escalations: [],
    reply_aliases: [alias],
    processed_replies: [],
  });
  const store = new FileCoordinatorStore(file);
  expect(store.getReplyAlias("r1")).toEqual(alias);
  expect(store.listResponses("omp-session")).toEqual([]);
});

describe("which sessions take part", () => {
  it("activates the tools and connects once in a main session without setting TUI status", async () => {
    const { omp, logins, start } = await started();
    expect(omp.activeTools).toEqual(["read", "bash", ...TOOL_NAMES]);
    expect(omp.statuses).toEqual([]);
    expect(logins).toHaveLength(1);
    expect(logins[0]).toMatchObject({ identifier: "bot.test", spaceDid: SPACE, bot: true });
    await start();
    expect(logins).toHaveLength(1);
  });

  it("does nothing in a subagent", async () => {
    fakeTime();
    const { omp, logins, colibri, home, start } = install({ kind: "sub" });
    omp.activeTools.push(...TOOL_NAMES);
    await start();
    await omp.requestApproval();
    await omp.requestReview();
    for (const event of ["session_switch", "session_branch", "session_tree"]) await omp.emit(event);
    await omp.emit("agent_end", { messages: [] });
    await omp.emit("auto_retry_end", { success: false });
    await pass(GRACE_MS);
    const prompt = await omp.emit("before_agent_start", {
      reason: "prompt",
      prompt: "x",
      systemPrompt: ["base"],
    });

    expect(prompt).toBeUndefined();
    expect(omp.activeTools).toEqual(["read", "bash"]);
    for (const [name, params] of [
      ["kinglet_update", { message: "x" }],
      ["kinglet_escalate", { message: "x" }],
      ["kinglet_respond", { target: "x", message: "x" }],
      ["kinglet_list_responses", {}],
      ["kinglet_react", { target: "x", emoji: "x" }],
    ] as const) {
      expect(await omp.call(name, params)).toMatchObject({
        isError: true,
        text: expect.stringContaining("main agent"),
      });
    }
    await omp.command("status");
    expect(omp.notices).toEqual([]);
    expect(logins).toEqual([]);
    expect(colibri.sent).toEqual([]);
    expect(existsSync(home.baseDir)).toBe(false);
  });

  it("leaves a print run alone", async () => {
    const { omp, logins, home } = await started({ mode: "print" });
    expect(omp.activeTools).toEqual(["read", "bash"]);
    expect(logins).toEqual([]);
    expect(existsSync(home.baseDir)).toBe(false);
  });

  it("neither connects nor writes before it is set up, and says what is missing", async () => {
    const { omp, logins, home } = await started({ env: { KINGLET_SPACE_DID: "" } });
    const result = await omp.call("kinglet_update", { message: "x" });
    expect(result).toMatchObject({ isError: true, text: expect.stringContaining("spaceDid") });
    expect(logins).toEqual([]);
    expect(omp.activeTools).toEqual(["read", "bash"]);
    expect(existsSync(home.baseDir)).toBe(false);
  });

  it("respects a repository that opts out, and shows ignored settings", async () => {
    const home = tempHome();
    home.writeOverrides({ enabled: false, allowedResponders: [BOB] });
    const { omp, logins } = await started({ home });
    expect(omp.activeTools).toEqual(["read", "bash"]);
    expect(logins).toEqual([]);
    expect(omp.notices).toEqual([
      { message: expect.stringContaining("allowedResponders"), type: "warning" },
    ]);
  });

  it("keeps trying to connect, and labels the bot only once", async () => {
    fakeTime();
    const setup = install();
    setup.failures.push(new Error("offline"), new Error("still offline"));
    await setup.start();
    expect(setup.omp.statuses).toEqual([]);
    expect(await setup.omp.command("status")).toContain("not connected: offline");
    expect(await setup.omp.call("kinglet_update", { message: "x" })).toMatchObject({
      isError: true,
      text: expect.stringContaining("offline"),
    });
    await pass(5_000);
    expect(setup.logins).toHaveLength(2);
    await pass(9_999);
    expect(setup.logins).toHaveLength(2);
    await pass(1);
    expect(setup.logins).toHaveLength(3);
    expect(setup.omp.statuses).toEqual([]);
    expect(await setup.omp.command("status")).toContain(`connected as ${BOT}`);
    await setup.omp.emit("session_shutdown");

    const next = await started({ home: setup.home, env: { KINGLET_IDENTIFIER: BOT } });
    expect(next.logins[0]?.bot).toBe(false);
  });
});

describe("tools", () => {
  it("are described the way OMP needs them", () => {
    const { tools } = install().omp;
    expect(
      [...tools.values()].map(({ name, label, loadMode, approval, defaultInactive }) => ({
        name,
        label,
        loadMode,
        approval,
        defaultInactive,
      })),
    ).toEqual(
      [
        ["kinglet_update", "Kinglet Update"],
        ["kinglet_escalate", "Kinglet Escalate"],
        ["kinglet_respond", "Kinglet Respond"],
        ["kinglet_list_responses", "Kinglet Responses"],
        ["kinglet_react", "Kinglet React"],
      ].map(([name, label]) => ({
        name,
        label,
        loadMode: "essential",
        approval: "read",
        defaultInactive: true,
      })),
    );
    const accepts = (tool: string, params: unknown) =>
      ((tools.get(tool) as ToolDefinition).parameters as unknown as z.ZodType).safeParse(params)
        .success;
    expect(accepts("kinglet_update", { message: "Done" })).toBe(true);
    expect(accepts("kinglet_update", { message: "  " })).toBe(false);
    expect(accepts("kinglet_list_responses", { limit: 100 })).toBe(true);
    expect(accepts("kinglet_list_responses", { limit: 101 })).toBe(false);
    for (const tool of tools.values()) {
      const { shape } = tool.parameters as unknown as z.ZodObject;
      expect(Object.keys(shape)).not.toContain("channel");
    }
  });

  it("posts flat updates without a thread", async () => {
    const { omp, colibri, texts } = await started();
    const post = await omp.call("kinglet_update", { message: "**Tests** pass" });
    const { rkey: anchorRkey } = colibri.sent[0] ?? {};
    expect(post).toEqual({
      text: `Posted update ${anchorRkey}.`,
      isError: false,
      details: { anchorRkey, channelRef: PROJECT },
    });
    expect(texts(PROJECT)).toEqual(["Tests pass"]);
    expect(colibri.threads).toEqual([]);
  });

  it("escalates to the directory's channel and people", async () => {
    const home = tempHome();
    home.write(join(home.baseDir, "config.json"), {
      defaultEscalationUsers: ["bob.test"],
      projectChannelMap: {
        "my-app": { escalateChannel: "proj-foo", escalationUsers: ["alice.test"] },
      },
    });
    const colibri = new FakeColibri();
    colibri.members = [member(ALICE, "alice.test"), member(BOB, "bob.test")];
    const { omp, texts } = await started({ home, colibri });
    const { text } = await omp.call("kinglet_escalate", { message: "A or B?" });
    expect(text).toBe(`Posted escalation ${colibri.sent[0]?.rkey}.`);
    expect(texts(PROJECT)).toEqual([expect.stringMatching(/^@alice\.test\s+A or B\?$/)]);
  });

  it.each<[string, Record<string, string>, string]>([
    ["whoever may answer when no tags are set", { KINGLET_ALLOWED_ROLES: "Ops" }, "@alice.test @Ops"],
    ["only the tags that are set", { KINGLET_ESCALATION_USERS: "bob.test" }, "@bob.test"],
  ])("escalate to %s", async (_what, env, tags) => {
    const colibri = new FakeColibri();
    colibri.members = [member(ALICE, "alice.test"), member(BOB, "bob.test")];
    colibri.roles = [{ rkey: "ops", name: "Ops", mentionable: true }];
    const { omp, texts } = await started({ colibri, env });
    await omp.call("kinglet_escalate", { message: "A or B?" });
    expect(texts(ESCALATIONS)).toEqual([`${tags}\n\nA or B?`]);
  });

  it("open a thread to add to an update, and post again in the same one", async () => {
    const { omp, colibri } = await started();
    const { details } = await omp.call("kinglet_update", { message: "Started" });
    const target = String(details.anchorRkey);
    for (const message of ["One", "Two"]) {
      expect(await omp.call("kinglet_respond", { target, message })).toMatchObject({
        isError: false,
        details: { inThread: true },
      });
    }
    const [thread] = colibri.threads;
    expect(thread).toMatchObject({ name: "Started", anchor: { rkey: target } });
    expect(colibri.sent.slice(1).map(({ channelRef }) => channelRef)).toEqual([
      thread?.space,
      thread?.space,
    ]);
    expect(colibri.calls.createThread).toBe(1);
  });

  it("ask for a channel instead of guessing one from the directory", async () => {
    const home = tempHome();
    home.write(join(home.baseDir, "config.json"), { escalationsChannel: "" });
    const colibri = new FakeColibri();
    colibri.channels.push(channel("guess", "proj-my-app"));
    const { omp } = await started({ home, colibri, env: { KINGLET_PROJECT_CHANNEL: "" } });
    for (const [tool, message] of [
      ["kinglet_update", "No updates channel is set"],
      ["kinglet_escalate", "No escalations channel is set"],
    ] as const) {
      expect(await omp.call(tool, { message: "x" })).toMatchObject({
        isError: true,
        text: expect.stringContaining(message),
      });
    }
    expect(await omp.command("status")).toMatch(/Updates: no channel set\nEscalations: no channel set/);
    expect(await omp.command("test")).toContain("no channel to post in");
    expect(colibri.sent).toEqual([]);
  });

  it("respond to people, react, and resolve what the agent opened", async () => {
    const { omp, colibri, reply } = await started();
    const { details } = await omp.call("kinglet_escalate", { message: "A or B?" });
    const target = String(details.escalationRkey);
    await reply(target, "B");
    const [response] = (await omp.call("kinglet_list_responses", {})).details
      .responseIds as string[];
    colibri.reactions.length = 0;
    expect(await omp.call("kinglet_react", { target: response, emoji: "👀 " })).toMatchObject({
      text: `Reacted with 👀 to ${response}.`,
    });
    expect(colibri.reactions).toEqual([
      { target: { space: ESCALATIONS, did: ALICE, rkey: response }, emoji: "👀" },
    ]);

    const answered = await omp.call("kinglet_respond", {
      target: response,
      message: "On it",
      resolve: true,
    });
    const sent = colibri.sent.at(-1);
    expect(sent).toMatchObject({ text: "On it", parent: { did: ALICE, rkey: response } });
    expect(answered.text).toBe(
      `Replied to escalation ${target} with ${sent?.rkey}. Resolved ${target}.`,
    );
    expect(await omp.call("kinglet_respond", { target, resolve: true })).toMatchObject({
      text: `${target} was already resolved.`,
      details: { resolved: false },
    });
    expect(await omp.call("kinglet_respond", { target: "nope", resolve: true })).toMatchObject({
      isError: true,
    });
    expect(colibri.threads).toEqual([]);
  });

  it("list responses after a restart, even without a connection", async () => {
    const { omp, reply, home } = await started();
    expect((await omp.call("kinglet_list_responses", {})).text).toBe(
      "No responses received for this thread.",
    );
    const { details } = await omp.call("kinglet_escalate", { message: "A or B?" });
    await reply(String(details.escalationRkey), "Take B");
    await omp.emit("session_shutdown");

    const next = install({ home });
    next.failures.push(new Error("offline"));
    await next.start();
    const { text } = await next.omp.call("kinglet_list_responses", {
      target: details.escalationRkey,
    });
    expect(text).toMatch(/from @alice\.test at .*\nRe: escalation \S+ \[open\] \| #escalations\n {2}Take B$/);
  });
});

describe("approvals", () => {
  it("reach Colibri only after the grace period", async () => {
    fakeTime();
    const { omp, colibri, texts } = await started();
    await omp.requestApproval();
    await pass(GRACE_MS - 1);
    expect(colibri.sent).toEqual([]);
    await pass(1);
    const [text] = texts(ESCALATIONS);
    expect(colibri.sent).toHaveLength(1);
    expect(text).toMatch(/bash[\s\S]*rm -rf build[\s\S]*allow[\s\S]*deny/);
    expect(text).not.toContain("allow session");
  });

  it.each([
    ["OMP resolved them", (omp: FakeOmp) => omp.resolveApproval("approval-1")],
    // Such as when another extension's event got lost.
    ["they are no longer listed", async (omp: FakeOmp) => void (omp.approvals = [])],
  ])("stay in OMP when %s in time", async (_name, resolve) => {
    fakeTime();
    const { omp, colibri } = await started();
    await omp.requestApproval();
    await pass(GRACE_MS - 1);
    await resolve(omp);
    await pass(GRACE_MS);
    expect(colibri.sent).toEqual([]);
  });

  it.each([true, false])("stay in OMP when aborted (answerable: %s)", async (answerable) => {
    fakeTime();
    const { omp, colibri } = await started();
    const abort = new AbortController();
    await omp.requestApproval({ signal: abort.signal, answerable });
    await pass(1_000);
    abort.abort();
    await pass(GRACE_MS);
    expect(colibri.sent).toEqual([]);
  });

  it("never escalate for Colibri's own tools", async () => {
    fakeTime();
    const { omp, colibri } = await started();
    for (const toolName of TOOL_NAMES) {
      await omp.requestApproval({ toolName, approvalId: toolName });
    }
    await pass(GRACE_MS * 2);
    expect(colibri.sent).toEqual([]);
  });

  it("hide secrets, and point out what is cut off", async () => {
    const token = `ghp_${"a1B2".repeat(9)}`;
    const { colibri } = await escalatedApproval({
      prompt: { full: `curl -H "token: ${token}" ${"é".repeat(8_000)}`, compact: "curl" },
    } as never);
    const all = colibri.sent.map(({ text }) => text).join("");
    expect(all).not.toContain(token);
    expect(all).toContain("cut off");
    expect(all.split("é").length - 1).toBeLessThanOrEqual(3_000);
    expect(all.split("é").length - 1).toBeGreaterThan(2_500);
  });

  it.each([
    ["allow", "once"],
    ["Once.", "once"],
    ["@bot.test allow", "once"],
    ["deny", "deny"],
  ])("take the answer %j", async (text, answer) => {
    const { omp, colibri, reply, post, home } = await escalatedApproval();
    await reply(post.rkey, text);
    expect(omp.toolAnswers).toEqual([["approval-1", answer]]);
    expect(new FileCoordinatorStore(stateFile(home.baseDir)).listOpenEscalations()).toEqual([]);
    // Answered from Colibri, so there is no note about OMP.
    expect(colibri.sent.map((message) => message.text).join()).not.toContain(RESOLVED_IN_OMP);
    expect(omp.sent).toEqual([]);
  });

  it.each(["yes", "allow session", "allow it but skip the tests", "don't allow", "👍"])(
    "don't take %j for consent",
    async (text) => {
      const { omp, colibri, reply, post } = await escalatedApproval({
        prompt: { full: "x", compact: "x", session: { label: "x" } },
      } as never);
      await reply(post.rkey, text);
      expect(omp.toolAnswers).toEqual([]);
      expect(colibri.sent).toHaveLength(2);
      expect(colibri.sent[1]?.text).toMatch(/Reply with allow[\s\S]*deny/);
      await reply(post.rkey, "deny");
      expect(omp.toolAnswers).toEqual([["approval-1", "deny"]]);
    },
  );

  it("can be given for the session when the user turned that on", async () => {
    const home = tempHome();
    home.write(join(home.baseDir, "config.json"), { allowSessionApproval: true });
    const { omp, reply, post } = await escalatedApproval(
      { prompt: { full: "x", compact: "x", session: { label: "x" } } } as never,
      { home },
    );
    expect(post.text).toContain("allow session");
    await reply(post.rkey, "allow session");
    expect(omp.toolAnswers).toEqual([["approval-1", "session"]]);
  });

  it("ignore people who may not answer", async () => {
    const { omp, reply, post } = await escalatedApproval();
    await reply(post.rkey, "allow", BOB);
    expect(omp.toolAnswers).toEqual([]);
    expect(omp.approvals).toHaveLength(1);
  });

  it("stay open when OMP doesn't accept the answer", async () => {
    const { omp, colibri, reply, post, home } = await escalatedApproval();
    omp.ctx.resolveToolApproval = () => false;
    await reply(post.rkey, "allow");
    expect(colibri.sent.at(-1)?.text).toContain("didn't accept");
    expect(new FileCoordinatorStore(stateFile(home.baseDir)).listOpenEscalations()).toHaveLength(1);
  });

  it("are closed in Colibri once answered in OMP", async () => {
    const { omp, colibri, reply, post, home } = await escalatedApproval();
    await omp.resolveApproval("approval-1");
    await settle();
    expect(colibri.sent.at(-1)?.text).toContain(RESOLVED_IN_OMP);
    expect(new FileCoordinatorStore(stateFile(home.baseDir)).listOpenEscalations()).toEqual([]);
    await reply(post.rkey, "allow");
    expect(omp.toolAnswers).toEqual([]);
  });

  it("are closed when answered while the escalation is being sent", async () => {
    fakeTime();
    const { omp, colibri } = await started();
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const send = colibri.sendViaOutbox.bind(colibri);
    let isFirst = true;
    colibri.sendViaOutbox = async (message) => {
      if (isFirst) {
        isFirst = false;
        await gate;
      }
      return send(message);
    };
    await omp.requestApproval();
    await pass(GRACE_MS);
    await omp.resolveApproval("approval-1");
    release();
    await settle();
    expect(colibri.sent.at(-1)?.text).toContain(RESOLVED_IN_OMP);
  });

  it("are only announced when OMP doesn't let extensions answer", async () => {
    const { omp, colibri, reply, post } = await escalatedApproval({ answerable: false });
    const resolve = vi.spyOn(omp.ctx, "resolveToolApproval");
    expect(post.text).toContain(UI_ONLY_HINT);
    await reply(post.rkey, "allow");
    expect(resolve).not.toHaveBeenCalled();
    expect(colibri.sent.at(-1)?.text).toContain(UI_ONLY_HINT);
    await omp.resolveApproval("approval-1");
    await settle();
    expect(colibri.sent.at(-1)?.text).toContain(RESOLVED_IN_OMP);
  });

  it("are tried again when Colibri fails", async () => {
    fakeTime();
    const { omp, colibri } = await started();
    colibri.failures.sendViaOutbox = new Error("down");
    await omp.requestApproval();
    await pass(GRACE_MS);
    colibri.failures = {};
    await pass(60_000);
    expect(colibri.sent).toHaveLength(1);
  });
});

it("leaves prompts in OMP when no escalations channel is set, and doesn't keep trying", async () => {
  fakeTime();
  const home = tempHome();
  home.write(join(home.baseDir, "config.json"), { escalationsChannel: "" });
  const { omp, colibri } = await started({ home });
  await omp.requestApproval();
  await pass(GRACE_MS + 120_000);
  expect(colibri.sent).toEqual([]);
  expect(omp.logs.filter((line) => line.includes("no escalations channel"))).toHaveLength(1);
});

describe("plan reviews", () => {
  it("offer what can be chosen, but not saving", async () => {
    const { post } = await escalatedReview();
    expect(post.text).toMatch(/The plan[\s\S]*1\. Do it/);
    const instructions = post.text.slice(post.text.indexOf("Reply with"));
    expect(instructions).toMatch(/execute[\s\S]*compact[\s\S]*refine: <feedback>/);
    expect(instructions).not.toMatch(/keep|save/);
  });

  it.each([
    ["execute", ["review-1", "execute", undefined]],
    ["Compact", ["review-1", "compact", undefined]],
    [
      "refine: use Postgres\nand: keep it small",
      ["review-1", "refine", { feedback: "use Postgres\nand: keep it small" }],
    ],
  ])("take the answer %j", async (text, answer) => {
    const { omp, reply, post, home } = await escalatedReview();
    await reply(post.rkey, text);
    expect(omp.planAnswers).toEqual([answer]);
    expect(new FileCoordinatorStore(stateFile(home.baseDir)).listOpenEscalations()).toEqual([]);
  });

  it.each([
    ["save", "only be saved in OMP"],
    ["keep", "isn't available"],
    ["refine", "needs your feedback"],
    ["refine:   ", "needs your feedback"],
    ["looks good", "isn't an answer"],
  ])("refuse %j", async (text, hint) => {
    const { omp, colibri, reply, post } = await escalatedReview();
    const resolve = vi.spyOn(omp.ctx, "resolvePlanReview");
    await reply(post.rkey, text);
    expect(resolve).not.toHaveBeenCalled();
    expect(colibri.sent.at(-1)?.text).toContain(hint);
  });

  it("stay open when OMP doesn't accept the answer", async () => {
    const { omp, colibri, reply, post, home } = await escalatedReview();
    omp.ctx.resolvePlanReview = () => false;
    await reply(post.rkey, "execute");
    expect(colibri.sent.at(-1)?.text).toContain("didn't accept");
    expect(new FileCoordinatorStore(stateFile(home.baseDir)).listOpenEscalations()).toHaveLength(1);
  });

  it("stay in OMP when answered in time, and are closed when answered later", async () => {
    fakeTime();
    const { omp, colibri } = await started();
    await omp.requestReview();
    await pass(1_000);
    await omp.resolveReview();
    await pass(GRACE_MS);
    expect(colibri.sent).toEqual([]);

    await omp.requestReview({ reviewId: "review-2" });
    await pass(GRACE_MS);
    await omp.resolveReview();
    await settle();
    expect(colibri.sent.at(-1)?.text).toContain(RESOLVED_IN_OMP);
  });
});

describe("replies to the agent", () => {
  it.each([
    ["an escalation", "kinglet_escalate", { message: "A or B?" }, "escalationRkey"],
    ["an update", "kinglet_update", { message: "Started" }, "anchorRkey"],
  ])("arrive as an aside, from %s", async (_name, tool, params, key) => {
    const { omp, reply } = await started();
    const { details } = await omp.call(tool, params);
    await reply(String(details[key]), "Take B");
    expect(omp.sent).toEqual([
      expect.objectContaining({
        text: expect.stringMatching(/^\[Colibri reply \S+ from[\s\S]*Take B/),
        options: { deliverAs: "aside" },
      }),
    ]);
  });

  it("arrive from an update's thread", async () => {
    const { omp, colibri } = await started();
    const { details } = await omp.call("kinglet_update", { message: "Started" });
    const target = String(details.anchorRkey);
    const thread = colibri.openThread(PROJECT, target);
    colibri.emitLive({ $type: "threadEvent", event: "create", thread } as never);
    await settle();
    colibri.emitMessage(colibri.say(thread.space, ALICE, "Skip the docs"));
    await settle();
    await omp.call("kinglet_respond", { target, message: "Skipped" });
    expect(colibri.sent.at(-1)).toMatchObject({ channelRef: thread.space, text: "Skipped" });
    expect(omp.sent.map(({ text }) => text)).toEqual([expect.stringContaining("Skip the docs")]);
  });

  it("can be answered in the running turn, before OMP says they were delivered", async () => {
    const { omp, colibri, reply } = await started();
    const { details } = await omp.call("kinglet_update", { message: "Started" });
    let finish = () => {};
    omp.send = () => new Promise((resolve) => (finish = resolve));
    await reply(String(details.anchorRkey), "Skip the docs");
    expect(omp.sent).toHaveLength(1);
    expect(colibri.reactions).toEqual([]); // Not delivered yet.

    const [target] = (await omp.call("kinglet_list_responses", {})).details.responseIds as string[];
    await omp.call("kinglet_react", { target, emoji: "👀" });
    expect(colibri.reactions).toEqual([expect.objectContaining({ emoji: "👀" })]);
    await omp.call("kinglet_respond", { target, message: "Skipped" });
    expect(colibri.sent.at(-1)).toMatchObject({ text: "Skipped", parent: { did: ALICE, rkey: target } });
    finish();
    await settle();
    expect(colibri.reactions).toHaveLength(2);
  });

  it("are tried again after OMP dropped them, and then not repeated", async () => {
    const { omp, reply, home } = await started();
    const { details } = await omp.call("kinglet_escalate", { message: "A or B?" });
    omp.send = async () => {
      throw new PromptDroppedError("dropped");
    };
    await reply(String(details.escalationRkey), "Take B");
    expect(omp.logs.join("\n")).toContain("OMP dropped a reply");
    const processed = () =>
      (JSON.parse(readFileSync(stateFile(home.baseDir), "utf8")) as { processed_replies: unknown[] })
        .processed_replies;
    expect(processed()).toEqual([]);

    omp.send = async () => {};
    await omp.emit("agent_end", { messages: [] });
    await settle();
    expect(omp.sent).toHaveLength(2);
    expect(processed()).toEqual([expect.objectContaining({ status: "delivered" })]);
    await omp.emit("agent_end", { messages: [] });
    await settle();
    expect(omp.sent).toHaveLength(2);
  });

  it("count as delivered when the turn starts, not when it ends", async () => {
    const { omp, colibri, reply, home } = await started();
    const { details } = await omp.call("kinglet_escalate", { message: "A or B?" });
    // In an idle session, OMP runs the whole turn before the call returns.
    let startTurn = async () => {};
    let endTurn = () => {};
    omp.send = (text) => {
      startTurn = async () => {
        await omp.emit("before_agent_start", { reason: "prompt", prompt: text, systemPrompt: [] });
        await omp.emit("agent_start");
        await settle();
      };
      return new Promise((resolve) => {
        endTurn = resolve;
      });
    };
    const isDelivered = () => new FileCoordinatorStore(stateFile(home.baseDir)).claimReply(uri) === false;
    await reply(String(details.escalationRkey), "Take B");
    const { items } = await colibri.listMessages({ channelRef: ESCALATIONS, limit: 1, reverse: false });
    const uri = items[0]?.uri ?? "";

    // Another prompt's turn doesn't carry the reply.
    await omp.emit("before_agent_start", { reason: "prompt", prompt: "Fix it", systemPrompt: [] });
    await omp.emit("agent_start");
    await settle();
    expect(isDelivered()).toBe(false);
    expect(colibri.reactions).toEqual([]);

    await startTurn();
    expect(isDelivered()).toBe(true);
    expect(colibri.reactions).toHaveLength(1);
    endTurn();
  });

  it("sends images and binaries from cwd, and refuses paths outside cwd or symlinks escaping it", async () => {
    const { omp, colibri, home } = await started();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x05]);
    const shot = join(home.cwd, "shot.png");
    writeFileSync(shot, png);
    const outside = join(home.root, "secret.txt");
    writeFileSync(outside, "top-secret");
    symlinkSync(outside, join(home.cwd, "escape.txt"));

    const posted = await omp.call("kinglet_update", {
      message: "Screenshot",
      files: [{ path: "shot.png", alt: "Mockup" }],
    });
    expect(posted).toMatchObject({ isError: false, text: expect.stringContaining("(1 file)") });
    expect(colibri.sent[0]?.files?.[0]).toMatchObject({
      alt: "Mockup",
      file: expect.objectContaining({ name: "shot.png", type: "image/png" }),
    });

    const esc = await omp.call("kinglet_escalate", {
      message: "Review image",
      files: [{ path: shot }],
    });
    expect(esc.isError).toBe(false);
    expect(colibri.sent.at(-1)?.files).toHaveLength(1);

    for (const bad of [outside, "../secret.txt", "escape.txt"]) {
      expect(
        await omp.call("kinglet_update", { message: "x", files: [{ path: bad }] }),
      ).toMatchObject({ isError: true, text: expect.stringContaining("working directory") });
    }
  });

  it("saves inbound binaries privately and inlines verified raster images into sendUserMessage", async () => {
    const { omp, colibri, reply, home } = await started();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x09]);
    const pdf = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
    const pngUrl = "https://api.colibri.social/xrpc/social.colibri.beta.blob.get?did=d&cid=1&sig=s";
    const pdfUrl = "https://api.colibri.social/xrpc/social.colibri.beta.blob.get?did=d&cid=2&sig=s";
    colibri.putBlob(pngUrl, png);
    colibri.putBlob(pdfUrl, pdf);

    const { details } = await omp.call("kinglet_escalate", { message: "Share design" });
    await reply(String(details.escalationRkey), "Here it is", ALICE, undefined, [
      {
        url: pngUrl,
        name: "design.png",
        mimeType: "image/png",
        size: png.length,
        width: 100,
        height: 100,
        spoiler: false,
        alt: "Header",
      },
      {
        url: pdfUrl,
        name: "brief.pdf",
        mimeType: "application/pdf",
        size: pdf.length,
        width: null,
        height: null,
        spoiler: false,
        alt: null,
      },
    ]);

    expect(omp.sent).toHaveLength(1);
    const content = omp.sent[0]?.content;
    expect(Array.isArray(content)).toBe(true);
    expect(content).toEqual([
      {
        type: "text",
        text: expect.stringMatching(/\[Colibri reply \S+ from @alice\.test in #escalations\][\s\S]*Here it is[\s\S]*design\.png — alt: Header[\s\S]*brief\.pdf \(application\/pdf/),
      },
      {
        type: "image",
        data: Buffer.from(png).toString("base64"),
        mimeType: "image/png",
      },
    ]);

    const attDir = join(home.baseDir, "sessions", "session-1.attachments");
    const saved = readdirSync(attDir).sort();
    expect(saved).toHaveLength(2);
    expect(statSync(attDir).mode & 0o777).toBe(0o700);
    for (const file of saved) {
      expect(statSync(join(attDir, file)).mode & 0o777).toBe(0o600);
    }
  });
});

describe("lifecycle", () => {
  const prompt = (reason: string) => ({ reason, prompt: "Fix it", systemPrompt: ["base"] });
  const answer = (text: string, stopReason = "stop") => ({
    messages: [{ role: "assistant", content: [{ type: "text", text }], stopReason }],
  });
  const posted = async (options: Parameters<typeof install>[0] = {}) => {
    const setup = await started(options);
    await setup.omp.call("kinglet_update", { message: "Started" });
    return setup;
  };

  /** Like `posted`, with reports about the end of a turn and goals turned on. */
  const notifying = () => {
    const home = tempHome();
    home.write(join(home.baseDir, "config.json"), { autoNotifyOnSettled: true });
    return home;
  };

  it("adds the same system prompt to every prompt, and to nothing else", async () => {
    const { omp } = await started();
    const expected = { systemPrompt: ["base", STATIC_KINGLET_PROMPT] };
    expect(await omp.emit("before_agent_start", prompt("prompt"))).toEqual(expected);
    await omp.command("channel escalations");
    expect(await omp.emit("before_agent_start", prompt("prompt"))).toEqual(expected);
    for (const reason of ["continue", "tool-continuation", "goal"]) {
      expect(await omp.emit("before_agent_start", prompt(reason)), reason).toBeUndefined();
    }
    await omp.command("disable");
    expect(await omp.emit("before_agent_start", prompt("prompt"))).toBeUndefined();
  });

  it("posts the outcome below the latest update once the agent is really done", async () => {
    const { omp, colibri } = await posted({ home: notifying() });
    await omp.emit("agent_end", { ...answer("not yet"), willContinue: true });
    await omp.emit("agent_end", { ...answer("not yet"), awaitingAsyncWork: true });
    await omp.emit("agent_end", answer("not yet", "aborted"));
    await omp.emit("agent_end", answer("not yet", "error"));
    await settle();
    expect(colibri.sent).toHaveLength(1);
    await omp.emit("agent_end", answer("All fixed"));
    await settle();
    expect(colibri.sent).toHaveLength(2);
    expect(colibri.sent[1]?.text).toMatch(/Finished[\s\S]*All fixed/);
    expect(colibri.sent[1]).toMatchObject({
      channelRef: PROJECT,
      parent: { did: BOT, rkey: colibri.sent[0]?.rkey },
    });
    expect(colibri.threads).toEqual([]);
  });

  it("says when the agent stopped to wait for an answer", async () => {
    const { omp, colibri } = await started({ home: notifying() });
    await omp.call("kinglet_escalate", { message: "A or B?" });
    await omp.emit("agent_end", answer("I asked"));
    await settle();
    expect(colibri.sent.at(-1)?.text).toContain("Waiting for an answer");
  });

  it("stays quiet about sessions that never posted, and by default", async () => {
    const silent = await started({ home: notifying() });
    await silent.omp.emit("agent_end", answer("Hi"));
    await silent.omp.emit("auto_retry_end", { success: false, finalError: "overloaded" });
    await settle();
    expect(silent.colibri.sent).toEqual([]);

    const off = await posted();
    await off.omp.emit("agent_end", answer("Hi"));
    await off.omp.emit("goal_updated", { goal: { id: "g", objective: "Ship it", status: "active" } });
    await settle();
    expect(off.colibri.sent).toHaveLength(1);
  });

  it("reports failures that OMP gave up on", async () => {
    const { omp, colibri } = await posted();
    await omp.emit("auto_retry_end", { success: true });
    await omp.emit("auto_retry_end", { success: false, finalError: "Retry cancelled" });
    await settle();
    expect(colibri.sent).toHaveLength(1);
    await omp.emit("auto_retry_end", { success: false, finalError: "529 overloaded" });
    await settle();
    expect(colibri.sent.at(-1)?.text).toMatch(/Failed[\s\S]*529 overloaded/);
  });

  it("reports a goal's milestones, not its usage", async () => {
    const { omp, colibri } = await posted({ home: notifying() });
    const goal = (status: string, tokensUsed: number) =>
      omp.emit("goal_updated", { goal: { id: "g", objective: "Ship it", status, tokensUsed } });
    await goal("active", 1);
    await goal("active", 2);
    await goal("complete", 3);
    await settle();
    expect(colibri.sent.slice(1).map(({ text }) => text)).toEqual([
      expect.stringMatching(/Working on[\s\S]*Ship it/),
      expect.stringMatching(/Reached[\s\S]*Ship it/),
    ]);
  });
});

describe("closing and changing sessions", () => {
  it("drains briefly, then closes and frees both locks", async () => {
    const { omp, closed, drains, home } = await started();
    expect(locks(home.baseDir)).toHaveLength(2);
    await omp.emit("session_shutdown");
    expect(drains).toEqual([1_200]);
    expect(closed).toEqual([1]);
    expect(locks(home.baseDir)).toEqual([]);
  });

  it("frees the locks when draining fails", async () => {
    const { omp, closed, control, home } = await started();
    control.drain = async () => {
      throw new Error("no network");
    };
    await omp.emit("session_shutdown");
    expect(closed).toEqual([1]);
    expect(locks(home.baseDir)).toEqual([]);
  });

  it("doesn't wait longer than 1200 ms when draining hangs", async () => {
    fakeTime();
    const { omp, closed, control, home } = await started();
    control.drain = () => new Promise(() => {});
    let isDone = false;
    const shutdown = omp.emit("session_shutdown").then(() => {
      isDone = true;
    });
    await pass(1_199);
    expect(isDone).toBe(false);
    await pass(1);
    expect(isDone).toBe(true);
    await shutdown;
    expect(closed).toEqual([1]);
    expect(locks(home.baseDir)).toEqual([]);
  });

  it("cancels grace periods", async () => {
    fakeTime();
    const { omp, colibri } = await started();
    await omp.requestApproval();
    await omp.emit("session_shutdown");
    await pass(GRACE_MS);
    expect(colibri.sent).toEqual([]);
  });

  it("closes a sign-in that finishes too late", async () => {
    const { omp, closed, logins, home } = install();
    await omp.emit("session_start");
    expect(logins).toHaveLength(1);
    await omp.emit("session_shutdown");
    await settle();
    expect(closed).toEqual([1]);
    expect(locks(home.baseDir)).toEqual([]);
  });

  it("switches to another session's state, with the same sign-in slot", async () => {
    const { omp, logins, closed, home, reply } = await started();
    const { details } = await omp.call("kinglet_escalate", { message: "A or B?" });
    omp.sessionId = "session-2";
    await omp.emit("session_switch");
    await settle();
    expect(closed).toEqual([1]);
    expect(logins).toHaveLength(2);
    expect(locks(home.baseDir).sort()).toEqual([
      join("auth-slots", "slot-0.lock"),
      join("sessions", "session-2.lock"),
    ]);
    // The question belongs to the other session.
    await reply(String(details.escalationRkey), "Take B");
    expect(omp.sent).toEqual([]);

    omp.sessionId = "session-1";
    await omp.emit("session_switch");
    await settle();
    expect(omp.sent.map(({ text }) => text)).toEqual([expect.stringContaining("Take B")]);
  });

  it.each(["session_branch", "session_tree"])("keeps all state across %s", async (event) => {
    const { omp, logins, home, reply } = await started();
    const { details } = await omp.call("kinglet_escalate", { message: "A or B?" });
    await reply(String(details.escalationRkey), "Take B");
    if (event === "session_branch") omp.sessionId = "session-2";
    await omp.emit(event);
    await reply(String(details.escalationRkey), "And hurry");
    expect(omp.sent).toHaveLength(2);
    expect(logins).toHaveLength(1);
    await omp.emit("session_shutdown");

    const again = install({ home });
    again.omp.sessionId = omp.sessionId;
    await again.start();
    expect(existsSync(stateFile(home.baseDir, omp.sessionId))).toBe(true);
    expect(again.omp.sent).toEqual([]);
  });

  it("delivers replies that came while OMP was closed, once", async () => {
    const colibri = new FakeColibri();
    const first = await started({ colibri });
    const { details } = await first.omp.call("kinglet_escalate", { message: "A or B?" });
    await first.omp.emit("session_shutdown");
    colibri.say(ESCALATIONS, ALICE, "Take B", { did: BOT, rkey: String(details.escalationRkey) });

    const second = await started({ colibri, home: first.home });
    expect(second.omp.sent).toHaveLength(1);
    await second.omp.emit("session_shutdown");
    expect((await started({ colibri, home: first.home })).omp.sent).toEqual([]);
  });

  it.each([
    ["OMP dropped", false],
    ["came while the session was closing", true],
  ])("delivers a reply after a restart that %s", async (_name, whileClosing) => {
    const colibri = new FakeColibri();
    const { omp, control, reply, home } = await started({ colibri });
    const { details } = await omp.call("kinglet_escalate", { message: "A or B?" });
    const answer = () => reply(String(details.escalationRkey), "Take B");
    if (whileClosing) {
      control.drain = async () => {
        await answer();
        return true;
      };
    } else {
      omp.send = async () => {
        throw new PromptDroppedError("dropped");
      };
      await answer();
    }
    await omp.emit("session_shutdown");
    expect(omp.sent).toHaveLength(whileClosing ? 0 : 1);

    const next = await started({ colibri, home });
    expect(next.omp.sent.map(({ text }) => text)).toEqual([expect.stringContaining("Take B")]);
  });

  it.each([true, false])("closes an earlier process's approval (late answer: %s)", async (late) => {
    const { colibri, home, omp, post } = await escalatedApproval();
    await omp.emit("session_shutdown");
    if (late) colibri.say(ESCALATIONS, ALICE, "allow", { did: BOT, rkey: post.rkey });
    const next = await started({ colibri, home });
    expect(next.omp.toolAnswers).toEqual([]);
    expect(next.omp.sent).toEqual([]);
    expect(colibri.sent.at(-1)?.text).toContain(RESOLVED_IN_OMP);
  });

  it("writes no state for a session that OMP doesn't save", async () => {
    const setup = install();
    setup.omp.saved = false;
    await setup.start();
    await setup.omp.call("kinglet_update", { message: "Started" });
    expect(setup.colibri.sent).toHaveLength(1);
    expect(existsSync(join(setup.home.baseDir, "sessions"))).toBe(false);
  });
});

describe("/kinglet", () => {
  it("shows the state without the password", async () => {
    const { omp } = await started();
    const status = await omp.command("");
    expect(status).toContain(`connected as ${BOT}`);
    expect(status).toContain("slot 0");
    expect(status).not.toContain("hunter2");
    expect(await omp.command("what")).toContain("/kinglet join");
  });

  it("joins a Space and starts using it", async () => {
    const { omp, colibri, logins, home } = await started({ env: { KINGLET_SPACE_DID: "" } });
    expect(await omp.command("join")).toContain("Usage");
    expect(await omp.command("join abc")).toContain(`Joined ${SPACE}`);
    await settle();
    expect(colibri.joined).toEqual(["abc"]);
    expect(JSON.parse(readFileSync(join(home.baseDir, "config.json"), "utf8"))).toEqual({
      spaceDid: SPACE,
    });
    expect(logins.at(-1)?.spaceDid).toBe(SPACE);
    expect(omp.activeTools).toEqual(["read", "bash", ...TOOL_NAMES]);
    expect(await omp.command("status")).toContain("connected as");
  });

  it("chooses both channels of the session, also when resumed", async () => {
    const { omp, home } = await started();
    expect(await omp.command("channel --escalate proj-foo")).toBe(
      "This session now escalates in #proj-foo.",
    );
    expect(await omp.command("channel")).toBe(`Updates: proj-foo\nEscalations: ${PROJECT}`);
    expect(await omp.command("channel escalations nope")).toContain("doesn't exist");
    expect(await omp.command("channel")).toContain("Updates: proj-foo");
    for (const wrong of ["a b c", "--update", "a --update b", "--update --escalate x"]) {
      expect(await omp.command(`channel ${wrong}`), wrong).toContain("Usage");
    }
    expect(await omp.command("channel #escalations proj-foo")).toBe(
      "This session now posts in #escalations.\nThis session now escalates in #proj-foo.",
    );
    await omp.emit("session_shutdown");

    const next = await started({ home });
    await next.omp.call("kinglet_update", { message: "News" });
    await next.omp.call("kinglet_escalate", { message: "Help" });
    expect(next.texts(ESCALATIONS)).toEqual(["News"]);
    expect(next.texts(PROJECT)).toEqual(["@alice.test\n\nHelp"]);
  });

  it("chooses the session's channel", async () => {
    const { omp, texts } = await started();
    expect(await omp.command("channel nope")).toContain("doesn't exist");
    await omp.command("channel #escalations");
    await omp.call("kinglet_update", { message: "Here" });
    expect(texts(ESCALATIONS)).toEqual(["Here"]);
  });

  it("sends a test message", async () => {
    const { omp, texts } = await started();
    expect(await omp.command("test Hello")).toContain("#escalations");
    expect(texts(ESCALATIONS)).toEqual(["Hello"]);
  });

  it("turns reporting off for the session, also when resumed, and on again", async () => {
    const first = await started();
    await first.omp.command("disable");
    expect(first.closed).toEqual([1]);
    expect(first.omp.activeTools).toEqual(["read", "bash"]);
    await first.omp.emit("session_shutdown");

    const second = await started({ home: first.home });
    expect(second.logins).toEqual([]);
    await second.omp.command("enable");
    await settle();
    expect(second.logins).toHaveLength(1);
    expect(second.omp.activeTools).toEqual(["read", "bash", ...TOOL_NAMES]);
  });
});

describe("package boundary", () => {
  it("imports the host and zod only as types", () => {
    const root = fileURLToPath(new URL("../../src/omp", import.meta.url));
    const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((name) =>
      name.endsWith(".ts"),
    );
    expect(files).toContain("index.ts");
    const allowed = /^(?:node:|\.\/|\.\.\/core\/|@colibri-social\/sdk(?:\/file-store)?$)/;
    const typeOnly = new Set<string>();
    // Static imports and exports, bare imports, and calls of import() and require().
    const imports =
      /^(?:import|export)\s+(type\s)?[^;"']*?\sfrom\s+["']([^"']+)["']|^import\s+["']([^"']+)["']|\b(?:import|require)\(\s*["'`]?([^"'`)]*)/gm;
    for (const name of files) {
      const source = readFileSync(join(root, name), "utf8");
      for (const [, isType, from, bare, called] of source.matchAll(imports)) {
        const target = from ?? bare ?? called ?? "";
        if (isType) typeOnly.add(target);
        else expect(target, `${name} imports ${target}`).toMatch(allowed);
      }
    }
    // Shows that the scan sees them at all.
    expect(typeOnly).toContain("@oh-my-pi/pi-coding-agent");
  });
});
