import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  type ColibriClientLike,
  ColibriCoordinator,
  type CoordinatorStore,
  type CoreLogger,
  type EscalateInput,
  type EscalateResult,
  type PostStatusInput,
  type PostStatusResult,
  type ResolvedChannel,
  SpaceDirectory,
  type connectColibri,
  slugifyProjectChannel,
} from "../core/index.js";
import {
  type Env,
  type OmpConfig,
  configurationMessage,
  isOmpConfigured,
  launchDirs,
  loadOmpConfig,
} from "./config.js";
import { errorMessage } from "./files.js";
import { OmpInteractions } from "./interactions.js";
import {
  type AuthSlot,
  SessionStore,
  acquireAuthSlot,
  createOmpSdkStore,
  isBotLabeled,
  memorySlot,
  pruneStaleSessions,
  rememberBotLabel,
} from "./session-store.js";

export const TOOL_NAMES = [
  "colibri_post_status",
  "colibri_escalate",
  "colibri_resolve_escalation",
] as const;

/** Every session has its own store, so one key covers it, also after the session was branched. */
export const SCOPE_KEY = "omp-session";

/** OMP gives a closing session two seconds in total. */
const DRAIN_MS = 1_200;
const READY_MS = 20_000;
const MIN_RETRY_MS = 5_000;
const MAX_RETRY_MS = 15 * 60_000;

const CHANNEL_KEY = "colibri.omp.channel";
const REPORTING_KEY = "colibri.omp.reporting";
const POSTED_KEY = "colibri.omp.posted";

export interface OmpDeps {
  connect: typeof connectColibri;
  env: Env;
  argv: readonly string[];
  baseDir: string;
  now: () => number;
}

export interface Connection {
  client: ColibriClientLike;
  directory: SpaceDirectory;
  coordinator: ColibriCoordinator;
  store: CoordinatorStore;
}

/** The settings, session state and Colibri connection of one main-agent session. */
export class OmpRuntime {
  readonly logger: CoreLogger;
  readonly interactions: OmpInteractions;
  readonly #pi: ExtensionAPI;
  readonly #deps: OmpDeps;
  /** Where OMP started. It may have loaded that directory's dotenv files. */
  readonly #launchDirs: readonly string[];
  readonly #background = new Set<Promise<unknown>>();
  #ctx: ExtensionContext | null = null;
  #config: OmpConfig | null = null;
  #session: SessionStore | null = null;
  #slot: AuthSlot | null = null;
  #connection: Connection | null = null;
  #connecting: Promise<Connection> | null = null;
  #run = new AbortController();
  #retry: NodeJS.Timeout | undefined;
  #lastError: string | null = null;
  #closed = false;

  constructor(pi: ExtensionAPI, deps: OmpDeps) {
    this.#pi = pi;
    this.#deps = deps;
    this.#launchDirs = launchDirs(deps.env);
    this.logger = createLogger(pi);
    this.interactions = new OmpInteractions(pi, this);
  }

  get config(): OmpConfig {
    if (!this.#config) throw new Error("Colibri isn't running in this session.");
    return this.#config;
  }

  get connection(): Connection | null {
    return this.#connection;
  }

  get session(): SessionStore | null {
    return this.#session;
  }

  get authSlot(): AuthSlot | null {
    return this.#slot;
  }

  get lastError(): string | null {
    return this.#lastError;
  }

  /** Whether this session reports: the user's choice for the session, or else the settings. */
  get reporting(): boolean {
    if (!this.#config || !this.#ctx || this.#closed || this.#ctx.mode === "print") return false;
    const chosen = this.#session?.kv.get(REPORTING_KEY);
    return chosen === undefined ? this.#config.enabled : chosen === "on";
  }

  get active(): boolean {
    return this.reporting && isOmpConfigured(this.config);
  }

  /** Whether this session ever posted. Only then are its goals, end and failures reported. */
  get hasPosted(): boolean {
    return this.#session?.kv.get(POSTED_KEY) !== undefined;
  }

  // Session -------------------------------------------------------------------------

  /** Serves the context's session, and lets go of another one it served before. */
  async bind(ctx: ExtensionContext): Promise<void> {
    this.#closed = false;
    const sessionId = ctx.sessionManager.getSessionId();
    if (this.#session?.sessionId === sessionId) {
      this.#ctx = ctx;
      return;
    }
    await this.#leaveSession();
    if (this.#closed) return;

    this.#ctx = ctx;
    this.#lastError = null;
    this.#reloadConfig();
    const { warnings } = this.config;
    for (const warning of warnings) this.logger.warn(warning);
    if (warnings.length > 0) {
      ctx.ui?.notify?.(
        `Colibri: ${warnings[0]}${warnings.length > 1 ? " Run /colibri status for more." : ""}`,
        "warning",
      );
    }
    // A print run is over after one answer, so nobody could reply to it.
    if (ctx.mode === "print") return;
    this.#session = this.#openSession(sessionId, ctx);
    await this.#syncTools();
    this.#begin(ctx);
  }

  #begin(ctx: ExtensionContext): void {
    if (this.active && !this.#connection && !this.#connecting) {
      this.#connect();
      this.interactions.adoptPending(ctx);
    }
    this.#showStatus();
  }

  /** Starts over with new settings, such as after joining a Space. */
  async restart(ctx: ExtensionContext): Promise<void> {
    await this.#leaveSession();
    if (!this.#closed) await this.bind(ctx);
  }

  async #leaveSession(): Promise<void> {
    if (!this.#session) return;
    this.interactions.cancelAll();
    await this.#disconnect();
    this.#session?.release();
    this.#session = null;
  }

  /** Keeps going in the session a branch led to, with all state and the same connection. */
  follow(ctx: ExtensionContext): void {
    this.#ctx = ctx;
    this.#session?.moveTo(ctx.sessionManager.getSessionId());
  }

  #reloadConfig(): void {
    const { env, baseDir } = this.#deps;
    const cwd = this.#ctx?.cwd ?? process.cwd();
    this.#config = loadOmpConfig({ cwd, env, baseDir, launchDirs: this.#launchDirs });
  }

  /** Turns reporting on or off for this session, also after it is resumed. */
  async setReporting(on: boolean): Promise<void> {
    this.#session?.kv.set(REPORTING_KEY, on ? "on" : "off");
    if (!on) {
      this.interactions.cancelAll();
      await this.#disconnect();
    }
    await this.#syncTools();
    if (this.#ctx) this.#begin(this.#ctx);
  }

  setChannel(ref: string): void {
    this.#session?.kv.set(CHANNEL_KEY, ref);
  }

  /** Makes the agent's tools match whether this session can report. */
  async #syncTools(): Promise<void> {
    const active = this.#pi.getActiveTools();
    const others = active.filter((name) => !isOwnTool(name));
    const wanted = this.active ? [...others, ...TOOL_NAMES] : others;
    if (wanted.length !== active.length) await this.#pi.setActiveTools(wanted);
  }

  /** Stays below OMP's limit, and frees the locks whatever happens. */
  async shutdown(): Promise<void> {
    this.interactions.cancelAll();
    this.#closed = true;
    try {
      await this.#disconnect();
    } finally {
      this.#session?.release();
      this.#session = null;
      this.#slot?.release();
      this.#slot = null;
    }
  }

  #openSession(sessionId: string, ctx: ExtensionContext): SessionStore {
    const { baseDir, now } = this.#deps;
    // Nothing is written for people who installed the extension and never set it up.
    if (!isOmpConfigured(this.config)) return SessionStore.inMemory(sessionId);
    const warn = (message: string) => this.logger.warn(message);
    let session: SessionStore;
    try {
      session = SessionStore.open(baseDir, sessionId, {
        persist: ctx.sessionManager.getSessionFile() !== undefined,
        now,
        warn,
      });
    } catch (error) {
      warn(`couldn't open the session's Colibri state: ${errorMessage(error)}`);
      return SessionStore.inMemory(sessionId);
    }
    try {
      pruneStaleSessions(baseDir, undefined, now);
    } catch (error) {
      warn(`couldn't remove old sessions: ${errorMessage(error)}`);
    }
    return session;
  }

  // Connection ------------------------------------------------------------------------

  /** Connects in the background, and tries again until it works. */
  #connect(failures = 0): void {
    clearTimeout(this.#retry);
    const { signal } = this.#run;
    const connecting = this.#connectOnce(signal);
    this.#connecting = connecting;
    this.#showStatus();
    connecting.then(
      () => {
        if (this.#connecting === connecting) this.#connecting = null;
      },
      (error: unknown) => {
        if (signal.aborted || this.#connecting !== connecting) return;
        this.#connecting = null;
        this.#lastError = errorMessage(error);
        const retryMs = Math.min(MAX_RETRY_MS, MIN_RETRY_MS * 2 ** failures);
        this.logger.error("couldn't connect to Colibri", { error: this.#lastError, retryMs });
        this.#retry = setTimeout(() => this.#connect(failures + 1), retryMs);
        this.#retry.unref();
        this.#showStatus();
      },
    );
  }

  async #connectOnce(signal: AbortSignal): Promise<Connection> {
    const { config } = this;
    const session = this.#session;
    const ctx = this.#ctx;
    if (!session || !ctx) throw new Error("Colibri isn't running in this session.");

    const client = await this.signIn({ spaceDid: config.spaceDid }, session, {
      holdCursors: () => signal.aborted || this.interactions.isMissingReplies,
    });
    try {
      if (signal.aborted) throw new Error("the connection isn't needed anymore");
      const directory = new SpaceDirectory({
        client,
        spaceDid: config.spaceDid,
        allowedResponderDids: config.allowedResponders,
        allowedResponderRoles: config.allowedResponderRoles,
        logger: this.logger,
        now: this.#deps.now,
      });
      const store = session.coordinator;
      const connection: Connection = {
        client,
        directory,
        store,
        coordinator: new ColibriCoordinator({
          client,
          directory,
          store,
          logger: this.logger,
          onInboundReply: async (match, message) => {
            if (signal.aborted) throw new Error("the session is closing");
            return this.interactions.onInboundReply(match, message, connection, this.#ctx ?? ctx);
          },
          now: this.#deps.now,
        }),
      };
      this.#connection = connection;
      this.#lastError = null;
      // First, so that no missed reply answers a prompt that is gone.
      this.interactions.closeOutdated(connection, ctx);
      this.background("catch up with Colibri", connection.coordinator.start());
      this.#showStatus();
      this.logger.info("connected to Colibri", { did: client.did });
      return connection;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  /** Signs in with this process's slot. The caller closes the client. */
  async signIn(
    { spaceDid }: { spaceDid?: string },
    session: SessionStore,
    options: { holdCursors?: () => boolean } = {},
  ): Promise<ColibriClientLike> {
    const { baseDir, connect } = this.#deps;
    const { identifier, password, appViewUrl } = this.config;
    const slot = this.#leaseSlot();
    const client = await connect({
      identifier,
      password,
      store: createOmpSdkStore(session, slot, options),
      bot: !isBotLabeled(baseDir, identifier, slot),
      ...(spaceDid ? { spaceDid } : {}),
      ...(appViewUrl ? { appView: appViewUrl } : {}),
    });
    try {
      if (slot.index !== null) rememberBotLabel(baseDir, client.did);
    } catch (error) {
      this.logger.warn("couldn't note that the bot is labeled", { error: errorMessage(error) });
    }
    return client;
  }

  #leaseSlot(): AuthSlot {
    if (this.#slot) return this.#slot;
    const { baseDir, now } = this.#deps;
    try {
      this.#slot = acquireAuthSlot(baseDir, now);
    } catch (error) {
      this.logger.warn("couldn't save the sign-in", { error: errorMessage(error) });
      this.#slot = memorySlot();
    }
    return this.#slot;
  }

  /** @throws With what to do about it when there is no connection. */
  async ready(): Promise<Connection> {
    if (this.#connection) return this.#connection;
    if (!this.#config || !this.reporting) {
      throw new Error("Colibri reporting is off in this session. `/colibri enable` turns it on.");
    }
    if (!isOmpConfigured(this.#config)) throw new Error(configurationMessage(this.#config));
    if (!this.#connecting) {
      throw new Error(`Colibri isn't connected: ${this.#lastError ?? "try again in a moment"}`);
    }
    const connection = await within(this.#connecting, READY_MS);
    if (!connection) throw new Error("Colibri is still connecting. Try again in a moment.");
    return connection;
  }

  async #disconnect(): Promise<void> {
    this.#run.abort();
    this.#run = new AbortController();
    clearTimeout(this.#retry);
    const connection = this.#connection;
    // A sign-in that is still going on closes its client itself.
    this.#connecting?.catch(() => {});
    this.#connecting = null;
    if (!connection) return;

    // It stays usable meanwhile, for posts that are already on their way.
    const { client, coordinator } = connection;
    try {
      const posts = Promise.allSettled([...this.#background]);
      await within(Promise.all([client.drainOutbox(DRAIN_MS), posts]), DRAIN_MS);
    } catch (error) {
      this.logger.warn("couldn't send everything before closing", { error: errorMessage(error) });
    } finally {
      if (this.#connection === connection) this.#connection = null;
      coordinator.dispose();
      client.close();
    }
  }

  /** Runs work that OMP shouldn't wait for. Closing gives it a moment to finish. */
  background(what: string, work: Promise<unknown>): void {
    const settled = work
      .catch((error: unknown) => {
        this.logger.error(`couldn't ${what}`, { error: errorMessage(error) });
      })
      .finally(() => this.#background.delete(settled));
    this.#background.add(settled);
  }

  // Posting ------------------------------------------------------------------------------

  /** Where this session posts: `/colibri channel`, the settings, or `#proj-<directory>`. */
  get projectChannel(): string {
    return (
      this.#session?.kv.get(CHANNEL_KEY) ||
      this.config.projectChannel ||
      slugifyProjectChannel(basename(this.#ctx?.cwd ?? process.cwd()))
    );
  }

  /** Finds a channel, creating it when that is turned on. */
  async ensureChannel(channel: string): Promise<ResolvedChannel> {
    const { directory } = await this.ready();
    if (channel.startsWith("at:")) {
      const found = await directory.resolveChannel(channel);
      if (!found) throw new Error(`channel ${channel} doesn't exist or isn't visible to the bot`);
      return found;
    }
    const { autoCreateChannels, projectsCategory } = this.config;
    return directory.ensureProjectChannel({
      slug: channel.replace(/^#/, ""),
      autoCreate: autoCreateChannels,
      ...(projectsCategory ? { categoryRkey: projectsCategory } : {}),
    });
  }

  /** Follow-ups stay with the update they follow, whatever the project's channel. */
  async postStatus(
    input: Omit<PostStatusInput, "projectChannel" | "scopeKey"> & { channel?: string },
  ): Promise<PostStatusResult> {
    const { coordinator, store } = await this.ready();
    const { channel, ...status } = input;
    const joinsThread =
      status.followUpTo !== undefined ||
      (status.followUp && store.getLatestAnchorForScope(SCOPE_KEY) !== null);
    const projectChannel = joinsThread
      ? ""
      : (await this.ensureChannel(channel ?? this.projectChannel)).ref;
    const result = await coordinator.postStatus({ ...status, scopeKey: SCOPE_KEY, projectChannel });
    this.#session?.kv.set(POSTED_KEY, "1");
    return result;
  }

  async escalate(
    input: Omit<EscalateInput, "scopeKey" | "projectChannel" | "escalationsChannel"> & {
      channel?: string;
    },
  ): Promise<EscalateResult> {
    const { coordinator } = await this.ready();
    const { config } = this;
    const { channel, ...escalation } = input;
    // The link to the project channel is optional, so a missing one doesn't stop an escalation.
    const notes: string[] = [];
    const project = await this.ensureChannel(this.projectChannel).catch((error: unknown) => {
      notes.push(`The project channel was not linked: ${errorMessage(error)}.`);
      return null;
    });
    const result = await coordinator.escalate({
      mentionUsers: config.defaultEscalationUsers,
      mentionRoles: config.defaultEscalationRoles,
      ...escalation,
      scopeKey: SCOPE_KEY,
      escalationsChannel: channel ?? config.escalationsChannel,
      ...(project ? { projectChannel: project.ref } : {}),
    });
    this.#session?.kv.set(POSTED_KEY, "1");
    return { ...result, warnings: [...notes, ...result.warnings] };
  }

  #showStatus(): void {
    const text = !this.active
      ? undefined
      : this.#connection
        ? "Colibri: connected"
        : this.#connecting
          ? "Colibri: connecting"
          : "Colibri: offline";
    this.#ctx?.ui?.setStatus?.("colibri", text);
  }
}

export const isOwnTool = (name: string): boolean =>
  (TOOL_NAMES as readonly string[]).includes(name);

/** The result, or undefined when it takes longer than `ms`. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([work, elapsed]);
  } finally {
    clearTimeout(timer);
  }
}

/** OMP's log file. Writing to the terminal would break its interface. */
function createLogger(pi: ExtensionAPI): CoreLogger {
  const at = (level: keyof CoreLogger) => (message: string, fields?: Record<string, unknown>) =>
    pi.logger[level](`colibri: ${message}`, fields);
  return { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
}
