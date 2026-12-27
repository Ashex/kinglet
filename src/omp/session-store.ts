import {
  chmodSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type KeyValueStore, MemoryStore } from "@colibri-social/sdk";
import { type CoordinatorStore, InMemoryCoordinatorStore } from "../core/index.js";
import { ensurePrivateDir, errorCode, isRecord, readOptional, writePrivateFile } from "./files.js";
import { FileCoordinatorStore, countOpenEscalations } from "./state.js";

const MAX_AUTH_SLOTS = 64;
/** How long a lock may be without content, for the moment between creating and writing it. */
const LOCK_WRITE_MS = 5_000;
const MAX_SESSION_AGE_MS = 30 * 86_400_000;
const SESSION_KEY_PREFIX = "colibri.session.v1:";
const CATCH_UP_KEY_PREFIX = "colibri.catchup.v1:";

type Warn = (message: string) => void;

// Locks -------------------------------------------------------------------------

export interface Lock {
  release(): void;
}

/**
 * The lock files this process holds. Global, because OMP can load the extension
 * more than once, and a lock with this process's ID is only live if it is here.
 */
const HELD = Symbol.for("kinglet.omp.held-locks");
const shared = globalThis as { [HELD]?: Set<string> };
const heldLocks = (shared[HELD] ??= new Set<string>());

/** Takes a lock file, also from a process that is gone. Null when a live process has it. */
export function acquireLock(file: string, now: () => number = Date.now): Lock | null {
  ensurePrivateDir(dirname(file));
  const lock = createLock(file, now);
  if (lock) return lock;
  return removeStaleLock(file) ? createLock(file, now) : null;
}

function createLock(file: string, now: () => number): Lock | null {
  let descriptor: number;
  try {
    descriptor = openSync(file, "wx", 0o600);
  } catch (error) {
    if (errorCode(error) === "EEXIST") return null;
    throw error;
  }
  const content = JSON.stringify({ pid: process.pid, createdAt: now() });
  try {
    writeSync(descriptor, content);
  } finally {
    closeSync(descriptor);
  }
  heldLocks.add(file);

  const release = (): void => {
    process.removeListener("exit", release);
    if (!heldLocks.delete(file)) return;
    try {
      if (readFileSync(file, "utf8") === content) rmSync(file, { force: true });
    } catch {
      // Already gone, or left for the next process to find stale.
    }
  };
  // Covers exits that skip `session_shutdown`, or cut it short.
  process.once("exit", release);
  return { release };
}

/**
 * Returns whether the lock is out of the way. Only one process at a time may look
 * at a lock and remove it. Otherwise a second one could remove the live lock that
 * the first one has put in its place by then.
 */
function removeStaleLock(file: string): boolean {
  const guard = `${file}.takeover`;
  try {
    closeSync(openSync(guard, "wx", 0o600));
  } catch (error) {
    if (errorCode(error) !== "EEXIST") throw error;
    // Left behind by a crash, if it is old. The next attempt can go ahead then.
    if (isOld(guard)) rmSync(guard, { force: true });
    return false;
  }
  try {
    const content = readOptional(file);
    if (content === undefined) return true;
    if (!isStale(file, content)) return false;
    rmSync(file, { force: true });
    return true;
  } catch (error) {
    // Released in the meantime. Creating it settles who is next.
    if (errorCode(error) === "ENOENT") return true;
    throw error;
  } finally {
    rmSync(guard, { force: true });
  }
}

function isOld(file: string): boolean {
  const modifiedAt = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return modifiedAt !== undefined && Date.now() - modifiedAt > LOCK_WRITE_MS;
}

function isStale(file: string, content: string): boolean {
  let pid: unknown;
  try {
    const lock: unknown = JSON.parse(content);
    pid = isRecord(lock) ? lock.pid : undefined;
  } catch {
    // Judged by its age below.
  }
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return isOld(file);
  }
  // This ID belonged to another process before, which happens a lot in containers.
  if (pid === process.pid) return !heldLocks.has(file);
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // EPERM means that it runs as someone else.
    return errorCode(error) === "ESRCH";
  }
}

// Key-value files -----------------------------------------------------------------

/** A `KeyValueStore` in a private JSON file. */
export class PrivateFileStore implements KeyValueStore {
  #file: string;
  #open = true;
  readonly #values: Map<string, string>;

  constructor(file: string) {
    this.#file = file;
    this.#values = readValues(file);
  }

  readonly get = (key: string): string | undefined => this.#values.get(key);

  readonly set = (key: string, value: string): void => {
    if (this.#values.get(key) === value) return;
    this.#values.set(key, value);
    this.#write();
  };

  readonly delete = (key: string): void => {
    if (this.#values.delete(key)) this.#write();
  };

  moveTo(file: string): void {
    const previous = this.#file;
    this.#file = file;
    this.#write();
    if (previous !== file) rmSync(previous, { force: true });
  }

  /**
   * Stops writing. Call it before the lock is released: a client that is still
   * closing must not replace the tokens of the next process.
   */
  close(): void {
    this.#open = false;
  }

  #write(): void {
    if (!this.#open) return;
    writePrivateFile(this.#file, JSON.stringify(Object.fromEntries(this.#values)));
  }
}

function readValues(file: string): Map<string, string> {
  try {
    const values: unknown = JSON.parse(readOptional(file) ?? "{}");
    if (!isRecord(values)) return new Map();
    return new Map(
      Object.entries(values).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
  } catch {
    return new Map(); // Costs a new sign-in or a longer catch-up, and nothing else.
  }
}

// Sign-ins --------------------------------------------------------------------------

/**
 * A place for one process's sign-in. Refresh tokens work once, so two processes
 * can't share one, but the next process can go on with it. That saves sign-ins,
 * which are rate limited.
 */
export interface AuthSlot {
  /** Null when every slot was taken and the sign-in stays in memory. */
  readonly index: number | null;
  readonly store: KeyValueStore;
  release(): void;
}

/** Leases the lowest free slot. */
export function acquireAuthSlot(baseDir: string, now: () => number = Date.now): AuthSlot {
  ensurePrivateDir(baseDir);
  const directory = join(baseDir, "auth-slots");
  for (let index = 0; index < MAX_AUTH_SLOTS; index++) {
    const lock = acquireLock(join(directory, `slot-${index}.lock`), now);
    if (!lock) continue;
    const store = new PrivateFileStore(join(directory, `slot-${index}.json`));
    return {
      index,
      store,
      release() {
        store.close();
        lock.release();
      },
    };
  }
  return memorySlot();
}

export const memorySlot = (): AuthSlot => ({
  index: null,
  store: new MemoryStore(),
  release() {},
});

const metaFile = (baseDir: string): string => join(baseDir, "auth-slots", "meta.json");

function botLabeledDids(baseDir: string): string[] {
  try {
    const meta: unknown = JSON.parse(readOptional(metaFile(baseDir)) ?? "{}");
    const dids = isRecord(meta) ? meta.botLabeledDids : undefined;
    return Array.isArray(dids) ? dids.filter((did) => typeof did === "string") : [];
  } catch {
    return [];
  }
}

/** Whether the account behind a slot's sign-in already has the bot label. */
export function isBotLabeled(baseDir: string, identifier: string, slot: AuthSlot): boolean {
  const labeled = botLabeledDids(baseDir);
  if (labeled.includes(identifier)) return true;
  const key = `${SESSION_KEY_PREFIX}${identifier.trim().replace(/^@/, "").toLowerCase()}`;
  try {
    const stored = JSON.parse(slot.store.get(key) ?? "{}") as { session?: { did?: unknown } };
    const did = stored.session?.did;
    return typeof did === "string" && labeled.includes(did);
  } catch {
    return false;
  }
}

export function rememberBotLabel(baseDir: string, did: string): void {
  const labeled = botLabeledDids(baseDir);
  if (labeled.includes(did)) return;
  writePrivateFile(metaFile(baseDir), JSON.stringify({ botLabeledDids: [...labeled, did] }));
}

// Sessions ----------------------------------------------------------------------------

const sessionsDir = (baseDir: string): string => join(baseDir, "sessions");

/** Session IDs can be chosen by the user, and must not lead out of the directory. */
const fileNameOf = (sessionId: string): string =>
  encodeURIComponent(sessionId).replace(/^\./, "%2E");

const sessionFiles = (baseDir: string, name: string) => {
  const base = join(sessionsDir(baseDir), name);
  return {
    state: `${base}.state.json`,
    catchUp: `${base}.catchup.json`,
    lock: `${base}.lock`,
    attachments: `${base}.attachments`,
  };
};

/** What the extension keeps for one OMP session. */
export class SessionStore {
  readonly coordinator: CoordinatorStore;
  /** Catch-up cursors, and what the user chose for this session. */
  readonly kv: KeyValueStore;
  readonly #baseDir: string;
  readonly #now: () => number;
  #sessionId: string;
  #files: {
    sessionId: string;
    state: FileCoordinatorStore;
    kv: PrivateFileStore;
    lock: Lock;
  } | null = null;
  #ephemeralAttachmentsDir: string | null = null;

  private constructor(
    baseDir: string,
    sessionId: string,
    now: () => number,
    lock: Lock | null,
    warn: Warn,
  ) {
    this.#baseDir = baseDir;
    this.#sessionId = sessionId;
    this.#now = now;
    if (!lock) {
      this.coordinator = new InMemoryCoordinatorStore();
      this.kv = new MemoryStore();
      return;
    }
    const paths = sessionFiles(baseDir, fileNameOf(sessionId));
    const state = new FileCoordinatorStore(paths.state, warn);
    const kv = new PrivateFileStore(paths.catchUp);
    this.coordinator = state;
    this.kv = kv;
    this.#files = { sessionId, state, kv, lock };
  }

  /**
   * Opens a session's files. Keeps everything in memory for a session that OMP
   * doesn't save, and for one that another live process has open.
   */
  static open(
    baseDir: string,
    sessionId: string,
    options: { persist: boolean; now?: () => number; warn?: Warn },
  ): SessionStore {
    const { persist, now = Date.now, warn = () => {} } = options;
    let lock: Lock | null = null;
    if (persist) {
      ensurePrivateDir(baseDir);
      lock = acquireLock(sessionFiles(baseDir, fileNameOf(sessionId)).lock, now);
      if (!lock) warn("another OMP process has this session open, so its Colibri state isn't saved");
    }
    try {
      return new SessionStore(baseDir, sessionId, now, lock, warn);
    } catch (error) {
      lock?.release();
      throw error;
    }
  }

  static inMemory(sessionId: string): SessionStore {
    return new SessionStore("", sessionId, Date.now, null, () => {});
  }

  get sessionId(): string {
    return this.#sessionId;
  }

  get persistent(): boolean {
    return this.#files !== null;
  }

  /** Private directory (`0700`) holding attachments received in this session. */
  attachmentsDir(): string {
    if (this.#files) {
      const dir = sessionFiles(this.#baseDir, fileNameOf(this.#files.sessionId)).attachments;
      ensurePrivateDir(dir);
      return dir;
    }
    if (!this.#ephemeralAttachmentsDir) {
      const dir = mkdtempSync(join(tmpdir(), "kinglet-att-"));
      chmodSync(dir, 0o700);
      this.#ephemeralAttachmentsDir = dir;
    }
    return this.#ephemeralAttachmentsDir;
  }

  /** Returns the session's attachment directory only if it already exists on disk. */
  attachmentsDirIfExists(): string | null {
    if (this.#files) {
      const dir = sessionFiles(this.#baseDir, fileNameOf(this.#files.sessionId)).attachments;
      return existsSync(dir) ? dir : null;
    }
    return this.#ephemeralAttachmentsDir && existsSync(this.#ephemeralAttachmentsDir)
      ? this.#ephemeralAttachmentsDir
      : null;
  }

  /**
   * Follows a branch to its new session. The state moves instead of being
   * copied, or a reply could reach both sessions.
   */
  moveTo(sessionId: string): void {
    if (sessionId === this.#sessionId) return;
    this.#sessionId = sessionId;
    if (!this.#files) return;
    const prevPaths = sessionFiles(this.#baseDir, fileNameOf(this.#files.sessionId));
    const paths = sessionFiles(this.#baseDir, fileNameOf(sessionId));
    const lock = acquireLock(paths.lock, this.#now);
    if (!lock) return; // The old files stay locked and in use.
    this.#files.state.moveTo(paths.state);
    this.#files.kv.moveTo(paths.catchUp);
    if (existsSync(prevPaths.attachments) && prevPaths.attachments !== paths.attachments) {
      try {
        renameSync(prevPaths.attachments, paths.attachments);
      } catch {
        // Leave in place if another handle holds it.
      }
    }
    this.#files.lock.release();
    this.#files.lock = lock;
    this.#files.sessionId = sessionId;
  }

  release(): void {
    if (this.#ephemeralAttachmentsDir) {
      rmSync(this.#ephemeralAttachmentsDir, { recursive: true, force: true });
      this.#ephemeralAttachmentsDir = null;
    }
    if (!this.#files) return;
    this.#files.state.close();
    this.#files.kv.close();
    this.#files.lock.release();
    this.#files = null;
  }
}

/**
 * Catch-up cursors belong to the session. The sign-in and all else belong to the slot.
 *
 * The SDK moves a cursor when it receives a message, which is before the agent has
 * it. `holdCursors` keeps the saved one back until then, so the message comes again
 * after a restart. Replies that did get through are recognized and skipped.
 */
export function createOmpSdkStore(
  session: Pick<SessionStore, "kv">,
  slot: Pick<AuthSlot, "store">,
  { holdCursors = () => false }: { holdCursors?: () => boolean } = {},
): KeyValueStore {
  const storeFor = (key: string): KeyValueStore =>
    key.startsWith(CATCH_UP_KEY_PREFIX) ? session.kv : slot.store;
  return {
    get: (key) => storeFor(key).get(key),
    set: (key, value) => {
      const store = storeFor(key);
      if (store !== session.kv || !holdCursors()) store.set(key, value);
    },
    delete: (key) => storeFor(key).delete(key),
  };
}

/** Removes files of sessions that weren't used for a while and wait for no answer. */
export function pruneStaleSessions(
  baseDir: string,
  maxAgeMs = MAX_SESSION_AGE_MS,
  now: () => number = Date.now,
): string[] {
  let entries: string[];
  try {
    entries = readdirSync(sessionsDir(baseDir));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  }
  const names = new Set(
    entries.flatMap(
      (entry) => /^(.+)\.(?:(?:state|catchup)\.json|attachments)$/.exec(entry)?.[1] ?? [],
    ),
  );
  return [...names].filter((name) => pruneSession(sessionFiles(baseDir, name), maxAgeMs, now));
}

function pruneSession(
  paths: ReturnType<typeof sessionFiles>,
  maxAgeMs: number,
  now: () => number,
): boolean {
  const isOld = () => {
    const times = [paths.state, paths.catchUp, paths.attachments].map(
      (file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0,
    );
    return now() - Math.max(...times) > maxAgeMs;
  };
  if (!isOld()) return false;
  const lock = acquireLock(paths.lock, now);
  if (!lock) return false;
  try {
    // Someone may have used it just before the lock was taken.
    if (!isOld() || countOpenEscalations(paths.state) !== 0) return false;
    rmSync(paths.state, { force: true });
    rmSync(paths.catchUp, { force: true });
    rmSync(paths.attachments, { recursive: true, force: true });
    return true;
  } finally {
    lock.release();
  }
}
