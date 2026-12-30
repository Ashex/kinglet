import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import type { ConnectOptions, IncomingAttachment, IncomingMessage } from "../../src/core/index.js";
import { createBbPlugin } from "../../src/bb/server.js";
import type { Interaction } from "../../src/bb/answers.js";
import { modelCatchUp } from "../core/fake-catch-up.js";
import { ALICE, ESCALATIONS, FakeColibri, SPACE } from "../core/fake-client.js";

type Thread = PluginThreadEventPayloads["thread.created"]["thread"];

export const CONFIGURED = {
  identifier: "bot.test",
  password: "hunter2",
  spaceDid: SPACE,
  allowedResponders: ALICE,
  updatesChannel: "proj-foo",
  trackAllProjects: true,
};

/** A plugin whose Colibri connections are fakes. Every connection shares one Space. */
export function colibriPlugin(colibri = new FakeColibri()) {
  const logins: ConnectOptions[] = [];
  const closed: number[] = [];
  const failures: Error[] = [];
  const catchUps: ReturnType<typeof modelCatchUp>[] = [];
  const plugin = createBbPlugin({
    async connect(options) {
      logins.push(options);
      const failure = failures.shift();
      if (failure) throw failure;
      const number = logins.length;
      const catchUp = modelCatchUp(colibri, options);
      catchUps.push(catchUp);
      return new Proxy(colibri, {
        get(target, property) {
          if (property === "close") {
            return () => {
              closed.push(number);
              catchUp.stop();
            };
          }
          if (property === "onMessage") return catchUp.onMessage;
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    },
  });
  return { colibri, logins, closed, failures, catchUps, plugin };
}

/** BB's side of threads and interactions, as far as the plugin sees it. */
export class FakeBb {
  readonly interactions = new Map<string, Interaction>();
  readonly resolved: { interactionId: string; resolution: unknown }[] = [];
  readonly sent: { threadId: string; text: string; input: unknown[] }[] = [];
  readonly uploaded: { projectId: string; filename: string; mimeType?: string; bytes: Uint8Array }[] = [];
  readonly hostFiles = new Map<string, { bytes: Uint8Array; mimeType?: string }>();
  readonly gets: string[] = [];
  readonly watchers = new Set<Parameters<BbPluginApi["sdk"]["subscribe"]>[0]["callback"]>();
  hidden: Pick<Thread, "id" | "visibility">[] = [];
  workspaceRoot = "/repo";
  storageRoot = "/bb-storage/thread-1";
  hostId = "host-local";
  /** Thrown by the next `resolve`, after `onResolve` ran. */
  resolveError: Error | null = null;
  onResolve: () => void = () => {};
  sendError: Error | null = null;
  uploadError: Error | null = null;
  /** Awaited inside `send` and `resolve`, to hold them open. */
  gate: Promise<void> = Promise.resolve();

  readonly sdk = {
    projects: {
      get: async ({ projectId }: { projectId: string }) => {
        if (projectId === "nope") throw httpError(404);
        return { id: projectId, name: "Foo" };
      },
      attachments: {
        upload: async ({
          projectId,
          clientFile,
          filename,
          mimeType,
        }: {
          projectId: string;
          clientFile: Uint8Array | ArrayBuffer | Blob;
          filename?: string;
          mimeType?: string;
        }) => {
          if (this.uploadError) throw this.uploadError;
          const bytes =
            clientFile instanceof Uint8Array
              ? clientFile
              : clientFile instanceof ArrayBuffer
                ? new Uint8Array(clientFile)
                : new Uint8Array(await clientFile.arrayBuffer());
          const name = filename ?? "attachment";
          this.uploaded.push({ projectId, filename: name, ...(mimeType ? { mimeType } : {}), bytes });
          return {
            path: `uploads/${this.uploaded.length}-${name}`,
            name,
            ...(mimeType ? { mimeType } : {}),
            sizeBytes: bytes.byteLength,
          };
        },
      },
    },
    environments: {
      get: async ({ environmentId }: { environmentId: string }) => ({
        id: environmentId,
        hostId: this.hostId,
        path: this.workspaceRoot,
        additionalPaths: [],
      }),
    },
    files: {
      read: async ({ path, rootPath }: { hostId?: string; path: string; rootPath?: string }) => {
        if (rootPath && path !== rootPath && !path.startsWith(`${rootPath}/`)) {
          throw httpError(403);
        }
        const entry = this.hostFiles.get(path);
        if (!entry) throw httpError(404);
        return {
          path,
          content: Buffer.from(entry.bytes).toString("base64"),
          contentEncoding: "base64" as const,
          ...(entry.mimeType ? { mimeType: entry.mimeType } : {}),
          sizeBytes: entry.bytes.byteLength,
          sha256: "fake",
        };
      },
    },
    threads: {
      list: async () => this.hidden,
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        projectId: "project-1",
        environmentId: "env-1",
        workEnvironmentIds: [],
      }),
      storageLocation: async () => ({
        hostId: this.hostId,
        storageRootPath: this.storageRoot,
      }),
      send: async ({ threadId, input }: { threadId: string; input: unknown[] }) => {
        await this.gate;
        if (this.sendError) throw this.sendError;
        this.sent.push({ threadId, text: (input[0] as { text: string }).text, input });
      },
      interactions: {
        get: async ({ interactionId }: { interactionId: string }) => {
          this.gets.push(interactionId);
          const found = this.interactions.get(interactionId);
          if (!found) throw httpError(404);
          return found;
        },
        resolve: async (args: { interactionId: string; resolution: unknown }) => {
          await this.gate;
          this.onResolve();
          if (this.resolveError) throw this.resolveError;
          this.resolved.push({ interactionId: args.interactionId, resolution: args.resolution });
          this.settle(args.interactionId);
          this.changed();
          // As in BB, the announcement can arrive well before the response.
          for (let i = 0; i < 3; i++) await new Promise((resolve) => setImmediate(resolve));
        },
      },
    },
    subscribe: (args: { callback: never }) => {
      this.watchers.add(args.callback);
      return () => this.watchers.delete(args.callback);
    },
  };

  settle(interactionId: string): void {
    const found = this.interactions.get(interactionId);
    if (found) this.interactions.set(interactionId, { ...found, status: "resolved" });
  }

  /** Announces that a thread's interactions changed. */
  changed(threadId = "thread-1"): void {
    for (const watcher of this.watchers) {
      (watcher as (event: unknown) => void)({
        type: "changed",
        entity: "thread",
        id: threadId,
        changes: ["interactions-changed"],
      });
    }
  }
}

/** A promise that settles when the test says so. */
export function deferred() {
  let resolve: () => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<void>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

export const httpError = (status: number): Error =>
  Object.assign(new Error(`HTTP ${status}`), { status });

let count = 0;

export function interaction(
  payload: Record<string, unknown>,
  origin?: Record<string, unknown>,
): Interaction {
  return {
    id: `int-${++count}`,
    threadId: "thread-1",
    turnId: "turn-1",
    providerId: "codex",
    providerRequestId: "req-1",
    providerThreadId: "pt-1",
    status: "pending",
    statusReason: null,
    resolution: null,
    resolvedAt: null,
    createdAt: 0,
    payload,
    ...(origin ? { origin } : {}),
  } as unknown as Interaction;
}

export const approval = (
  subject: Record<string, unknown> = {},
  availableDecisions = ["allow_once", "allow_for_session", "deny"],
): Interaction =>
  interaction({
    kind: "approval",
    reason: null,
    availableDecisions,
    subject: {
      kind: "command",
      itemId: "item-1",
      command: "rm -rf build",
      cwd: "/repo",
      actions: [],
      sessionGrant: null,
      ...subject,
    },
  });

export const PERMISSIONS = {
  fileSystem: { read: ["/etc/hosts"], write: [] },
  network: { enabled: true },
};

export const question = (extra: Record<string, unknown> = {}) => ({
  id: "q-deploy",
  prompt: "Deploy where?",
  required: true,
  multiSelect: false,
  allowFreeText: false,
  options: [
    { value: "stg", label: "Staging", description: "Safe" },
    { value: "prd", label: "Production" },
  ],
  ...extra,
});

export const userQuestion = (...questions: Record<string, unknown>[]): Interaction =>
  interaction({ kind: "user_question", questions });

/** A person's reply to the bot's latest escalation, delivered live. */
export function reply(
  colibri: FakeColibri,
  text: string,
  {
    author = ALICE,
    to,
    attachments = [],
  }: { author?: string; to?: string; attachments?: IncomingAttachment[] } = {},
): IncomingMessage {
  const target = to ?? colibri.sent.findLast((message) => message.channelRef === ESCALATIONS)?.rkey;
  if (!target) throw new Error("there is no escalation to reply to");
  const message = colibri.say(
    ESCALATIONS,
    author,
    text,
    { did: colibri.did, rkey: target },
    attachments,
  );
  colibri.emitMessage(message);
  return message;
}
