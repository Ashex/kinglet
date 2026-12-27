import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import {
  type ColibriClientLike,
  ColibriCoordinator,
  type ColibriCoordinatorOptions,
  type CoreLogger,
  type PostStatusInput,
  type PostStatusResult,
  type ResolvedChannel,
  SpaceDirectory,
  type connectColibri,
  externalUrl,
} from "../core/index.js";
import {
  type ProjectRef,
  type ProjectTarget,
  isBound,
  resolveProjectTarget,
} from "./projects.js";
import {
  type BbSettings,
  configurationMessage,
  connectionSettingsChanged,
  credentialsChanged,
  isConfigured,
} from "./settings.js";
import type { BbStorage, ProjectBinding } from "./storage.js";

export type Thread = PluginThreadEventPayloads["thread.created"]["thread"];

export interface Connection {
  client: ColibriClientLike;
  directory: SpaceDirectory;
  coordinator: ColibriCoordinator;
}

export interface RuntimeDeps {
  connect: typeof connectColibri;
  now: () => number;
}

/** What the connection needs from the part that handles interactions. */
export interface InboundHandler {
  onInboundReply: ColibriCoordinatorOptions["onInboundReply"];
  reconcile(): Promise<void>;
}

const SIDE_CHAT = "side-chat";
const MIN_RETRY_MS = 5_000;
const MAX_RETRY_MS = 5 * 60_000;
// BB gives a stopping service five seconds, which these two have to share.
const INBOUND_DEADLINE_MS = 1_500;
const OUTBOX_DEADLINE_MS = 3_000;
const THREAD_PAGE_SIZE = 200;
const MAX_THREAD_PAGES = 10;

export const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The live settings, project bindings and Colibri connection that all surfaces share. */
export class ColibriRuntime {
  readonly bb: BbPluginApi;
  readonly storage: BbStorage;
  readonly logger: CoreLogger;
  readonly #deps: RuntimeDeps;
  readonly #hiddenThreads = new Set<string>();
  readonly #threadProjects = new Map<string, string>();
  readonly #projectNames = new Map<string, string>();
  #settings: BbSettings;
  #bindings: ReadonlyMap<string, ProjectBinding>;
  #connection: Connection | null = null;
  /** The last coordinator. It may still be delivering a reply after its connection is gone. */
  #previous: ColibriCoordinator | null = null;
  #lastError: string | null = null;
  #run = new AbortController();

  constructor(bb: BbPluginApi, storage: BbStorage, settings: BbSettings, deps: RuntimeDeps) {
    this.bb = bb;
    this.storage = storage;
    this.logger = createLogger(bb);
    this.#deps = deps;
    this.#settings = settings;
    this.#bindings = loadBindings(storage);
  }

  get settings(): BbSettings {
    return this.#settings;
  }

  get bindings(): ReadonlyMap<string, ProjectBinding> {
    return this.#bindings;
  }

  get connection(): Connection | null {
    return this.#connection;
  }

  /** Why the last attempt to connect failed. */
  get lastError(): string | null {
    return this.#lastError;
  }

  /** @throws With what to do about it when there is no connection. */
  requireConnection(): Connection {
    if (this.#connection) return this.#connection;
    if (!isConfigured(this.#settings)) throw new Error(configurationMessage(this.#settings));
    throw new Error(
      this.#lastError
        ? `Colibri isn't connected: ${this.#lastError}`
        : "Colibri isn't connected yet. Try again in a moment.",
    );
  }

  /** BB doesn't reload a healthy plugin when its settings change, so the connection restarts here. */
  updateSettings(next: BbSettings): void {
    const previous = this.#settings;
    this.#settings = next;
    if (credentialsChanged(previous, next)) this.storage.clearSessionKeys();
    if (connectionSettingsChanged(previous, next)) this.restart();
  }

  bindProject(binding: ProjectBinding): void {
    this.storage.upsertProjectBinding(binding);
    this.#bindings = loadBindings(this.storage);
  }

  // Threads and projects ------------------------------------------------------

  /** Remembers which threads are hidden, because `configure` isn't told. */
  noteThread(thread: Pick<Thread, "id" | "visibility"> & { projectId?: string }): void {
    if (thread.visibility === "hidden") this.#hiddenThreads.add(thread.id);
    else this.#hiddenThreads.delete(thread.id);
    if (thread.projectId) this.#threadProjects.set(thread.id, thread.projectId);
  }

  noteThreadProject(threadId: string, projectId: string): void {
    this.#threadProjects.set(threadId, projectId);
  }

  projectIdForThread(threadId: string): string | null {
    return this.#threadProjects.get(threadId) ?? null;
  }

  forgetThread(threadId: string): void {
    this.#hiddenThreads.delete(threadId);
    this.#threadProjects.delete(threadId);
  }

  isHidden(threadId: string): boolean {
    return this.#hiddenThreads.has(threadId);
  }

  async projectRef(projectId: string): Promise<ProjectRef> {
    try {
      const { name } = await this.bb.sdk.projects.get({ projectId });
      this.#projectNames.set(projectId, name);
    } catch (error) {
      this.logger.warn("couldn't look up a project", { projectId, error: errorMessage(error) });
    }
    return { id: projectId, name: this.#projectNames.get(projectId) ?? null };
  }

  async projectTarget(projectId: string): Promise<ProjectTarget> {
    return resolveProjectTarget(await this.projectRef(projectId), this.#settings, this.#bindings);
  }

  /** Whether approvals and failures in a thread are anyone's business in Colibri. */
  async isEligible(thread: Thread): Promise<boolean> {
    if (!isConfigured(this.#settings) || isInternal(thread)) return false;
    if (this.#settings.trackAllProjects) return true;
    if (this.storage.coordinator.hasActivity(thread.id)) return true;
    // A name is only worth a request when the setting could match one.
    const byId: ProjectRef = { id: thread.projectId, name: null };
    if (isBound(byId, this.#settings, this.#bindings)) return true;
    if (this.#settings.projectChannelMap.size === 0 && this.#settings.projectChannels.length === 0) {
      return false;
    }
    return isBound(await this.projectRef(thread.projectId), this.#settings, this.#bindings);
  }

  /** A link that works on another machine, or null. Never a loopback address. */
  threadUrl(threadId: string): string | null {
    const base =
      externalUrl(this.#settings.publicAppUrl) ?? externalUrl(this.bb.server.experimental_appUrl);
    if (!base) return null;
    const url = new URL(base);
    url.search = "";
    url.hash = "";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/threads/${encodeURIComponent(threadId)}`;
    return url.href;
  }

  /** Finds a project's channel, creating it when that is turned on. */
  async ensureChannel(channel: string, projectName?: string | null): Promise<ResolvedChannel> {
    const { directory } = this.requireConnection();
    if (channel.startsWith("at:")) {
      const found = await directory.resolveChannel(channel);
      if (!found) throw new Error(`channel ${channel} doesn't exist or isn't visible to the bot`);
      return found;
    }
    return directory.ensureProjectChannel({
      slug: channel.replace(/^#/, ""),
      autoCreate: this.#settings.autoCreateChannels,
      ...(projectName ? { description: `Agent updates for ${projectName}` } : {}),
      ...(this.#settings.projectsCategory ? { categoryRkey: this.#settings.projectsCategory } : {}),
    });
  }

  /** Posts for a thread. Follow-ups stay with the update they follow, whatever the project's channel. */
  async postStatus(
    projectId: string,
    input: Omit<PostStatusInput, "projectChannel"> & { channel?: string },
  ): Promise<PostStatusResult> {
    const { coordinator } = this.requireConnection();
    const { channel, ...status } = input;
    const joinsThread =
      status.followUpTo !== undefined ||
      (status.followUp && this.storage.coordinator.getLatestAnchorForScope(status.scopeKey) !== null);
    if (joinsThread) return coordinator.postStatus({ ...status, projectChannel: "" });

    const project = channel ? null : await this.projectRef(projectId);
    const target =
      channel ??
      resolveProjectTarget(project ?? { id: projectId, name: null }, this.#settings, this.#bindings)
        .channel;
    const { ref } = await this.ensureChannel(target, project?.name);
    return coordinator.postStatus({ ...status, projectChannel: ref });
  }

  // Connection ----------------------------------------------------------------

  /** Drops the connection. The service then connects again with the current settings. */
  restart(): void {
    // At once, so nobody who was just removed can still answer.
    this.#connection?.coordinator.dispose();
    this.#run.abort();
  }

  /** Stays connected until `signal` aborts, across restarts and failures. */
  async serve(signal: AbortSignal, handler: InboundHandler): Promise<void> {
    await this.#findHiddenThreads();
    let failures = 0;

    while (!signal.aborted) {
      const settings = this.#settings;
      if (!isConfigured(settings)) {
        throw Object.assign(new Error(configurationMessage(settings)), {
          name: "NeedsConfigurationError",
        });
      }

      this.#run = new AbortController();
      const stop = AbortSignal.any([signal, this.#run.signal]);
      try {
        await this.#connectAndServe(settings, stop, handler, () => {
          failures = 0;
        });
      } catch (error) {
        if (stop.aborted) {
          failures = 0; // New settings deserve a quick first attempt.
          continue;
        }
        this.#lastError = errorMessage(error);
        const delay = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** failures++);
        this.logger.error("couldn't connect to Colibri", { error: this.#lastError, retryMs: delay });
        await sleep(delay, stop);
      }
    }
  }

  async #connectAndServe(
    settings: BbSettings,
    stop: AbortSignal,
    handler: InboundHandler,
    onConnected: () => void,
  ): Promise<void> {
    // Its replies would be delivered twice if their claims were dropped now.
    await untilAborted(this.#previous?.drained() ?? Promise.resolve(), stop);
    if (stop.aborted) return;
    this.storage.coordinator.dropUndeliveredClaims();

    let coordinator: ColibriCoordinator | undefined;
    const connecting = this.#deps.connect({
      identifier: settings.identifier,
      password: settings.password,
      spaceDid: settings.spaceDid,
      // Nothing is handled anymore once it has to stop, even though the SDK still receives.
      store: this.storage.sdkStore({
        holdCursors: () => stop.aborted || (coordinator?.hasUnsettledReplies ?? false),
      }),
      ...(settings.appViewUrl ? { appView: settings.appViewUrl } : {}),
    });
    const client = await untilAborted(connecting, stop);
    if (!client) {
      connecting.then((late) => late.close()).catch(() => {});
      return;
    }

    const retry = new RetryTimer(stop, async () => {
      this.logger.debug("trying replies again that couldn't be delivered");
      await coordinator?.reconcileOpenThreads();
    });
    try {
      const directory = new SpaceDirectory({
        client,
        spaceDid: settings.spaceDid,
        allowedResponderDids: settings.allowedResponders,
        allowedResponderRoles: settings.allowedResponderRoles,
        logger: this.logger,
        now: this.#deps.now,
      });
      coordinator = new ColibriCoordinator({
        client,
        directory,
        store: this.storage.coordinator,
        logger: this.logger,
        onInboundReply: handler.onInboundReply,
        onDeliveryFailed: () => retry.schedule(),
        now: this.#deps.now,
      });
      this.#previous = coordinator;
      // Starting delivers missed replies, and those already need the connection.
      this.#connection = { client, directory, coordinator };
      this.#lastError = null;
      const started = coordinator.start().then(() => handler.reconcile());
      started.catch(() => {});
      await untilAborted(started, stop);
      if (!stop.aborted) {
        onConnected();
        this.logger.info("connected to Colibri", { did: client.did });
        await aborted(stop);
      }
    } finally {
      retry.cancel();
      coordinator?.dispose();
      if (coordinator?.hasUnsettledReplies) await within(coordinator.drained(), INBOUND_DEADLINE_MS);
      this.#connection = null;
      await client.drainOutbox(OUTBOX_DEADLINE_MS).catch(() => false);
      client.close();
    }
  }

  /** `configure` runs before any event for threads that were hidden before this load. */
  async #findHiddenThreads(): Promise<void> {
    try {
      for (let page = 0; page < MAX_THREAD_PAGES; page++) {
        const threads = await this.bb.sdk.threads.list({
          includeHidden: true,
          limit: THREAD_PAGE_SIZE,
          offset: page * THREAD_PAGE_SIZE,
        });
        for (const thread of threads) this.noteThread(thread);
        if (threads.length < THREAD_PAGE_SIZE) return;
      }
    } catch (error) {
      this.logger.debug("couldn't list hidden threads", { error: errorMessage(error) });
    }
  }
}

export const isInternal = (thread: Pick<Thread, "visibility" | "originPluginId">): boolean =>
  thread.visibility === "hidden" || thread.originPluginId === SIDE_CHAT;

const loadBindings = (storage: BbStorage): ReadonlyMap<string, ProjectBinding> =>
  new Map(storage.listProjectBindings().map((binding) => [binding.projectId, binding]));

function createLogger(bb: BbPluginApi): CoreLogger {
  const at = (level: keyof CoreLogger) => (message: string, fields?: Record<string, unknown>) => {
    try {
      bb.log[level](fields ? `${message} ${JSON.stringify(fields)}` : message);
    } catch {
      // Work that outlives a reload finds its `bb` gone, and has nobody left to tell.
    }
  };
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}

function aborted(signal: AbortSignal): Promise<undefined> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve(undefined);
    else signal.addEventListener("abort", () => resolve(undefined), { once: true });
  });
}

const untilAborted = <T>(work: Promise<T>, signal: AbortSignal): Promise<T | undefined> =>
  Promise.race([work, aborted(signal)]);

const sleep = (ms: number, signal: AbortSignal): Promise<void> => within(aborted(signal), ms);

/** Waits for `work`, but no longer than `ms`. */
async function within(work: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([work, elapsed]);
  clearTimeout(timer);
}

/** Runs work again after a failure, waiting longer each time until nothing fails. */
class RetryTimer {
  readonly #signal: AbortSignal;
  readonly #work: () => Promise<void>;
  #timer: NodeJS.Timeout | undefined;
  #failures = 0;

  constructor(signal: AbortSignal, work: () => Promise<void>) {
    this.#signal = signal;
    this.#work = work;
    signal.addEventListener("abort", () => this.cancel(), { once: true });
  }

  /** Does nothing while an attempt is already planned. */
  schedule(): void {
    if (this.#timer || this.#signal.aborted) return;
    const delay = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** this.#failures++);
    this.#timer = setTimeout(() => void this.#run(), delay);
  }

  cancel(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  async #run(): Promise<void> {
    this.#timer = undefined;
    await this.#work().catch(() => this.schedule());
    // Another failure would have planned the next attempt by now.
    if (!this.#timer) this.#failures = 0;
  }
}
