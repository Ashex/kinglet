import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  PlanReviewRequestedEvent,
  ToolApprovalRequestedEvent,
  ToolDefinition,
} from "@oh-my-pi/pi-coding-agent";
import * as zod from "zod";
import type { ConnectOptions, IncomingAttachment } from "../../src/core/index.js";
import { createOmpExtension } from "../../src/omp/index.js";
import type { OmpDeps } from "../../src/omp/runtime.js";
import { modelCatchUp } from "../core/fake-catch-up.js";
import { ALICE, FakeColibri, SPACE } from "../core/fake-client.js";

const cleanups: (() => unknown)[] = [];
export const onCleanup = (cleanup: () => unknown): void => void cleanups.push(cleanup);
/** Every test file runs this after each test. */
export async function cleanUp(): Promise<void> {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
};

/** A home with OMP's layout, and a repository. */
export function tempHome() {
  const root = mkdtempSync(join(tmpdir(), "kinglet-omp-"));
  onCleanup(() => rmSync(root, { recursive: true, force: true }));
  const baseDir = join(root, ".omp", "agent", "kinglet");
  const cwd = join(root, "work", "my-app");
  mkdirSync(cwd, { recursive: true });
  const write = (file: string, content: unknown, mode = 0o600): string => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content), { mode });
    return file;
  };
  return {
    root,
    baseDir,
    cwd,
    write,
    writeLock: (settings: unknown) =>
      write(join(root, ".omp", "plugins", "omp-plugins.lock.json"), { plugins: {}, settings }),
    writeOverrides: (settings: Record<string, unknown>) =>
      write(join(cwd, ".omp", "plugin-overrides.json"), {
        settings: { "bb-plugin-kinglet": settings },
      }),
  };
}

export const ENV = {
  KINGLET_IDENTIFIER: "bot.test",
  KINGLET_PASSWORD: "hunter2",
  KINGLET_SPACE_DID: SPACE,
  KINGLET_ALLOWED_RESPONDERS: ALICE,
  KINGLET_PROJECT_CHANNEL: "proj-foo",
};

/** A process ID that no process has. */
export const DEAD_PID = 2 ** 30;

type Handler = (event: never, ctx: ExtensionContext) => unknown;
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];

export class PromptDroppedError extends Error {
  override readonly name = "PromptDroppedError";
}

/** OMP's side of one session, with the behavior the extension depends on. */
export class FakeOmp {
  readonly handlers = new Map<string, Handler[]>();
  readonly tools = new Map<string, ToolDefinition>();
  readonly commands = new Map<string, Command>();
  readonly logs: string[] = [];
  readonly sent: { text: string; content: unknown; options: unknown }[] = [];
  readonly notices: { message: string; type: string | undefined }[] = [];
  readonly statuses: (string | undefined)[] = [];
  readonly toolAnswers: [string, unknown][] = [];
  readonly planAnswers: unknown[][] = [];
  activeTools = ["read", "bash"];
  approvals: ToolApprovalRequestedEvent[] = [];
  review: PlanReviewRequestedEvent | undefined;
  sessionId = "session-1";
  saved = true;
  send: (text: string) => Promise<void> = async () => {};

  readonly pi = {
    zod,
    logger: Object.fromEntries(
      ["debug", "info", "warn", "error"].map((level) => [
        level,
        (message: string, fields?: unknown) =>
          this.logs.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`),
      ]),
    ),
    on: (event: string, handler: Handler) => {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    },
    registerTool: (tool: ToolDefinition) => void this.tools.set(tool.name, tool),
    registerCommand: (name: string, command: Command) => void this.commands.set(name, command),
    getActiveTools: () => [...this.activeTools],
    setActiveTools: async (names: string[]) => {
      this.activeTools = names;
    },
    sendUserMessage: async (content: unknown, options: unknown) => {
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .filter(
                  (part): part is { type: "text"; text: string } =>
                    typeof part === "object" && part !== null && part.type === "text",
                )
                .map((part) => part.text)
                .join("\n")
            : String(content);
      this.sent.push({ text, content, options });
      await this.send(text);
    },
  } as unknown as ExtensionAPI;

  readonly ctx: ExtensionContext;

  constructor(cwd: string, options: { kind?: "main" | "sub"; mode?: ExtensionContext["mode"] } = {}) {
    this.ctx = {
      cwd,
      mode: options.mode ?? "tui",
      agent: { kind: options.kind ?? "main", id: "Main", name: "main", depth: 0 },
      sessionManager: {
        getSessionId: () => this.sessionId,
        getSessionFile: () => (this.saved ? `/sessions/${this.sessionId}.jsonl` : undefined),
        getSessionName: () => "Fix it",
      },
      ui: {
        notify: (message: string, type?: string) => void this.notices.push({ message, type }),
        setStatus: (_key: string, text: string | undefined) => void this.statuses.push(text),
      },
      // As in OMP, approvals that extensions can't answer aren't listed.
      getPendingToolApprovals: () => this.approvals.filter((approval) => approval.answerable),
      resolveToolApproval: (approvalId: string, answer: unknown) => {
        const open = this.approvals.find((entry) => entry.approvalId === approvalId);
        if (!open?.answerable || (answer === "session" && !open.prompt.session)) return false;
        this.toolAnswers.push([approvalId, answer]);
        void this.resolveApproval(approvalId, "extension");
        return true;
      },
      getPendingPlanReview: () => this.review,
      resolvePlanReview: (reviewId: string, choice: string, input?: { feedback?: string }) => {
        const option = this.review?.options.find(({ id }) => id === choice);
        if (this.review?.reviewId !== reviewId || !option || option.disabled) return false;
        if (choice === "refine" && !input?.feedback) return false;
        this.planAnswers.push([reviewId, choice, input]);
        void this.resolveReview("extension");
        return true;
      },
    } as unknown as ExtensionContext;
  }

  async emit(type: string, event: Record<string, unknown> = {}): Promise<unknown> {
    let result: unknown;
    for (const handler of this.handlers.get(type) ?? []) {
      result = (await handler({ type, ...event } as never, this.ctx)) ?? result;
    }
    return result;
  }

  async command(args: string): Promise<string> {
    await this.commands.get("kinglet")?.handler(args, this.ctx as ExtensionCommandContext);
    return this.notices.at(-1)?.message ?? "";
  }

  async call(name: string, params: unknown) {
    const tool = this.tools.get(name);
    if (!tool) throw new Error(`no tool ${name}`);
    const result = await tool.execute("call", params as never, undefined, undefined, this.ctx);
    const [part] = result.content;
    return {
      text: part?.type === "text" ? part.text : "",
      isError: result.isError ?? false,
      details: result.details as Record<string, unknown>,
    };
  }

  async requestApproval(overrides: Partial<ToolApprovalRequestedEvent> = {}) {
    const event: ToolApprovalRequestedEvent = {
      type: "tool_approval_requested",
      sessionId: this.sessionId,
      approvalId: "approval-1",
      toolCallId: "call-1",
      toolName: "bash",
      approvalMode: "always-ask",
      prompt: { full: "Run a command\nrm -rf build", compact: "rm -rf build" },
      safetyChecks: false,
      answerable: true,
      ...overrides,
    } as ToolApprovalRequestedEvent;
    this.approvals.push(event);
    await this.emit("tool_approval_requested", { ...event });
    return event;
  }

  async resolveApproval(approvalId: string, by: "local" | "extension" = "local") {
    this.approvals = this.approvals.filter((entry) => entry.approvalId !== approvalId);
    await this.emit("tool_approval_resolved", { approvalId, approved: true, by });
  }

  async requestReview(overrides: Partial<PlanReviewRequestedEvent> = {}) {
    const option = (id: string, disabled = false) => ({ id, label: id, disabled });
    this.review = {
      type: "plan_review_requested",
      reviewId: "review-1",
      sessionId: this.sessionId,
      title: "The plan",
      planFilePath: "/plan.md",
      planContent: "1. Do it",
      options: [
        option("execute"),
        option("compact"),
        option("keep", true),
        option("refine"),
        option("save"),
      ],
      ...overrides,
    } as PlanReviewRequestedEvent;
    await this.emit("plan_review_requested", { ...this.review });
  }

  async resolveReview(by: "local" | "extension" = "local") {
    const reviewId = this.review?.reviewId;
    this.review = undefined;
    await this.emit("plan_review_resolved", { reviewId, choice: undefined, by });
  }
}

/** Installs the extension in a fake OMP. Every connection shares one Space. */
export function install(
  options: {
    home?: ReturnType<typeof tempHome>;
    colibri?: FakeColibri;
    env?: Record<string, string>;
    argv?: string[];
    kind?: "main" | "sub";
    mode?: ExtensionContext["mode"];
    now?: OmpDeps["now"];
  } = {},
) {
  const home = options.home ?? tempHome();
  const colibri = options.colibri ?? new FakeColibri();
  const omp = new FakeOmp(home.cwd, options);
  const logins: ConnectOptions[] = [];
  const failures: Error[] = [];
  const closed: number[] = [];
  const drains: number[] = [];
  const control = { drain: async (): Promise<boolean> => true };
  const extension = createOmpExtension({
    env: { ...ENV, ...options.env },
    argv: options.argv ?? ["omp"],
    baseDir: home.baseDir,
    ...(options.now ? { now: options.now } : {}),
    async connect(login) {
      logins.push(login);
      const failure = failures.shift();
      if (failure) throw failure;
      const number = logins.length;
      const catchUp = modelCatchUp(colibri, login);
      return new Proxy(colibri, {
        get(target, property) {
          if (property === "close") {
            return () => {
              closed.push(number);
              catchUp.stop();
            };
          }
          if (property === "onMessage") return catchUp.onMessage;
          if (property === "drainOutbox") {
            return (ms: number) => {
              drains.push(ms);
              return control.drain();
            };
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  });
  extension(omp.pi);
  onCleanup(() => {
    control.drain = async () => true;
    return omp.emit("session_shutdown");
  });

  return {
    home,
    colibri,
    omp,
    logins,
    failures,
    closed,
    drains,
    control,
    async start() {
      await omp.emit("session_start");
      await settle();
    },
    texts: (where: string) =>
      colibri.sent.filter(({ channelRef }) => channelRef === where).map(({ text }) => text),
    /** A person answers a message, and OMP hears about it. */
    async reply(
      parentRkey: string,
      text: string,
      author = ALICE,
      where?: string,
      attachments: IncomingAttachment[] = [],
    ) {
      const target = colibri.sent.find(({ rkey }) => rkey === parentRkey)?.channelRef ?? "";
      colibri.emitMessage(
        colibri.say(
          where ?? target,
          author,
          text,
          { did: colibri.did, rkey: parentRkey },
          attachments,
        ),
      );
      await settle();
    },
  };
}
