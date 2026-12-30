import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  PROJECT_CHANNELS_HELP,
  type ProjectChannelEntry,
  isDid,
  normalizeChannel,
  parseProjectChannels,
} from "../core/index.js";
import { errorCode, errorMessage, isRecord, readOptional, writePrivateFile } from "./files.js";

/** OMP keys plugin settings by `package.json#name`, not by `omp.name`. */
export const PACKAGE_NAME = "bb-plugin-kinglet";
const DEFAULT_GRACE_SECONDS = 90;
const MAX_GRACE_SECONDS = 3600;

export type Env = Readonly<Record<string, string | undefined>>;

/**
 * Not `PI_CODING_AGENT_DIR`: a repository's `.env` can set that, and would then
 * supply the credentials and the people who may answer.
 */
export const defaultBaseDir = (): string => join(homedir(), ".omp", "agent", "kinglet");

export interface OmpConfig {
  enabled: boolean;
  identifier: string;
  password: string;
  appViewUrl: string;
  spaceDid: string;
  /** Channel name or reference for this directory. Empty when none is set. */
  updatesChannel: string;
  /** Channel name or reference for this directory. Empty when none is set. */
  escalationsChannel: string;
  /** Whom escalations from this directory tag: whoever may answer, unless someone else is set. */
  defaultEscalationUsers: string[];
  defaultEscalationRoles: string[];
  /** Canonical DIDs only. Handles can change hands. */
  allowedResponders: string[];
  allowedResponderRoles: string[];
  allowSessionApproval: boolean;
  projectsCategory: string;
  autoCreateChannels: boolean;
  gracePeriodSeconds: number;
  autoNotifyOnSettled: boolean;
  /** What was ignored or wrong, for the user to see. */
  warnings: string[];
}

/** `projectChannel` is what `updatesChannel` used to be called. */
type Setting = Exclude<keyof OmpConfig, "warnings"> | "projectChannel" | "projectChannelMap";

/** Settings that can come from the environment. */
const ENV_NAMES: Partial<Record<Setting, string>> = {
  enabled: "KINGLET_ENABLED",
  identifier: "KINGLET_IDENTIFIER",
  password: "KINGLET_PASSWORD",
  spaceDid: "KINGLET_SPACE_DID",
  appViewUrl: "KINGLET_APPVIEW",
  escalationsChannel: "KINGLET_ESCALATIONS_CHANNEL",
  updatesChannel: "KINGLET_UPDATES_CHANNEL",
  projectChannel: "KINGLET_PROJECT_CHANNEL",
  allowedResponders: "KINGLET_ALLOWED_RESPONDERS",
  allowedResponderRoles: "KINGLET_ALLOWED_ROLES",
  defaultEscalationUsers: "KINGLET_ESCALATION_USERS",
  defaultEscalationRoles: "KINGLET_ESCALATION_ROLES",
  gracePeriodSeconds: "KINGLET_GRACE_SECONDS",
};

const CREDENTIAL_KEYS = ["identifier", "password"] as const;
const FALSE_WORDS = new Set(["0", "false", "no", "off"]);
const TRUE_WORDS = new Set(["1", "true", "yes", "on"]);

interface Source {
  name: string;
  values: Readonly<Record<string, unknown>>;
}

export interface LoadConfigOptions {
  cwd: string;
  env: Env;
  baseDir: string;
  /** Other directories whose dotenv files may have ended up in `env`. */
  launchDirs?: readonly string[];
}

/** Where OMP started. It and Bun load that directory's dotenv files, and no parent's. */
export const launchDirs = (env: Env): string[] => [process.cwd(), ...(env.PWD ? [env.PWD] : [])];

/**
 * Reads the settings. Whoever controls them decides who may direct the agent, so
 * they come from the user's own environment and files only. A repository can
 * choose its updates channel and opt out, and nothing else.
 */
export function loadOmpConfig({
  cwd,
  env,
  baseDir,
  launchDirs = [],
}: LoadConfigOptions): OmpConfig {
  const warnings: string[] = [];
  // A file that can't be read may say to stay quiet.
  let unreadable = false;
  const read = (file: string): Record<string, unknown> => {
    try {
      const text = readOptional(file);
      if (text === undefined) return {};
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) return parsed;
      throw new Error("expected a JSON object");
    } catch (error) {
      unreadable = true;
      // JSON errors quote the content, which may be a password.
      const why = error instanceof SyntaxError ? "it isn't valid JSON" : errorMessage(error);
      warnings.push(`Reporting is off because ${file} couldn't be read: ${why}.`);
      return {};
    }
  };
  const settingsIn = (file: string): Record<string, unknown> => {
    const { settings } = read(file);
    const own = isRecord(settings) ? settings[PACKAGE_NAME] : undefined;
    return isRecord(own) ? own : {};
  };

  const environment = fromEnv(env, [cwd, ...launchDirs], warnings);
  const configFile = join(baseDir, "config.json");
  const lockFile = resolve(baseDir, "..", "..", "plugins", "omp-plugins.lock.json");
  const overridesFile = join(cwd, ".omp", "plugin-overrides.json");
  const sources: Source[] = [
    { name: "the environment", values: environment },
    { name: "credentials.json", values: readCredentials(baseDir, read, warnings) },
    { name: configFile, values: withoutPassword(configFile, read(configFile), warnings) },
    { name: lockFile, values: withoutPassword(lockFile, settingsIn(lockFile), warnings) },
  ].map(({ name, values }) => ({ name, values: withUpdatesChannel(values) }));
  const files = sources.slice(1);
  const repo = fromRepository(overridesFile, settingsIn(overridesFile), warnings);

  /** The first source that has the setting decides, even if its value turns out to be wrong. */
  const find = (key: Setting, among = sources): { name: string; value: unknown } | undefined => {
    const source = among.find(({ values }) => isSet(values[key]));
    return source && { name: source.name, value: source.values[key] };
  };
  const setting = <T>(key: Setting, fallback: T, parse: (value: unknown) => T | undefined): T => {
    const found = find(key);
    if (!found) return fallback;
    const parsed = parse(found.value);
    if (parsed !== undefined) return parsed;
    warnings.push(`Ignored an invalid ${key} in ${found.name}.`);
    return fallback;
  };
  const text = (key: Setting, fallback = "") => setting(key, fallback, parseText);
  const list = (key: Setting) => setting<string[]>(key, [], parseList);

  const channel = (key: Setting, fallback = "") =>
    setting(key, fallback, (value) => normalizeChannel(parseText(value) ?? "") ?? undefined);

  const own = projectEntry(find("projectChannelMap", files), cwd, warnings);
  /** The environment is about this run, so it beats what is set for the directory. */
  const forProject = <T>(key: Setting, chosen: T | undefined, global: () => T): T =>
    chosen === undefined || isSet(sources[0]?.values[key]) ? global() : chosen;
  // Unlike other settings, this one can be emptied, to have no channel instead of the default one.
  const escalations = files.find(({ values }) => typeof values.escalationsChannel === "string");
  const noEscalations = parseText(escalations?.values.escalationsChannel) === "" ? "" : undefined;

  const spaceDid = text("spaceDid");
  if (spaceDid !== "" && !isDid(spaceDid)) {
    warnings.push(`Ignored spaceDid ${JSON.stringify(spaceDid)}: it isn't a DID.`);
  }
  const responders = list("allowedResponders");
  for (const entry of responders.filter((entry) => !isDid(entry))) {
    warnings.push(
      `Ignored allowed responder ${JSON.stringify(entry)}: only DIDs count, because handles can change hands.`,
    );
  }
  const allowedResponders = responders.filter(isDid);
  const allowedResponderRoles = list("allowedResponderRoles");
  const escalationTags = (): { users: string[]; roles: string[] } => {
    const { escalationUsers, escalationRoles } = own;
    const inEnvironment =
      isSet(environment.defaultEscalationUsers) || isSet(environment.defaultEscalationRoles);
    if ((escalationUsers || escalationRoles) && !inEnvironment) {
      return { users: escalationUsers ?? [], roles: escalationRoles ?? [] };
    }
    const users = list("defaultEscalationUsers");
    const roles = list("defaultEscalationRoles");
    return users.length + roles.length > 0
      ? { users, roles }
      : { users: allowedResponders, roles: allowedResponderRoles };
  };
  const tags = escalationTags();
  const appViewUrl = text("appViewUrl");
  if (appViewUrl !== "" && !isHttpUrl(appViewUrl)) {
    warnings.push("appViewUrl isn't an http(s) URL, so connecting will fail.");
  }

  return {
    // An unclear switch counts as off.
    enabled:
      setting("enabled", find("enabled") === undefined, parseBoolean) &&
      !repo.optedOut &&
      !unreadable,
    identifier: text("identifier"),
    // Kept as typed: it may start or end with a space.
    password: setting("password", "", (value) => (typeof value === "string" ? value : undefined)),
    appViewUrl,
    spaceDid: isDid(spaceDid) ? spaceDid : "",
    updatesChannel: forProject("updatesChannel", repo.updatesChannel ?? own.updateChannel, () =>
      channel("updatesChannel"),
    ),
    escalationsChannel: forProject("escalationsChannel", own.escalateChannel ?? noEscalations, () =>
      channel("escalationsChannel", "escalations"),
    ),
    defaultEscalationUsers: tags.users,
    defaultEscalationRoles: tags.roles,
    allowedResponders,
    allowedResponderRoles,
    allowSessionApproval: setting("allowSessionApproval", false, parseBoolean),
    projectsCategory: text("projectsCategory"),
    autoCreateChannels: setting("autoCreateChannels", false, parseBoolean),
    gracePeriodSeconds: setting("gracePeriodSeconds", DEFAULT_GRACE_SECONDS, parseSeconds),
    autoNotifyOnSettled: setting("autoNotifyOnSettled", false, parseBoolean),
    warnings,
  };
}

const REQUIRED = ["identifier", "password", "spaceDid"] as const;

export const missingSettings = (config: OmpConfig): string[] =>
  REQUIRED.filter((key) => config[key] === "");

export const isOmpConfigured = (config: OmpConfig): boolean => missingSettings(config).length === 0;

export const configurationMessage = (config: OmpConfig): string =>
  `Kinglet isn't set up: ${missingSettings(config).join(", ")} missing. Set KINGLET_* environment variables, or use config.json and credentials.json in ~/.omp/agent/kinglet.`;

/** Saves the bot's sign-in where only the user can read it. */
export function writeCredentialsFile(
  baseDir: string,
  { identifier, password }: { identifier: string; password: string },
): void {
  writeJson(credentialsFile(baseDir), { identifier, password });
}

/** Changes some of the user's settings and keeps the rest. */
export function writeUserConfig(
  baseDir: string,
  changes: Partial<Omit<OmpConfig, "password" | "warnings">>,
): void {
  const file = join(baseDir, "config.json");
  const current: unknown = JSON.parse(readOptional(file) ?? "{}");
  if (!isRecord(current)) throw new Error(`${file} doesn't contain a JSON object`);
  writeJson(file, { ...current, ...changes });
}

const writeJson = (file: string, value: unknown): void =>
  writePrivateFile(file, `${JSON.stringify(value, null, 2)}\n`);

const credentialsFile = (baseDir: string): string => join(baseDir, "credentials.json");

function readCredentials(
  baseDir: string,
  read: (file: string) => Record<string, unknown>,
  warnings: string[],
): Record<string, unknown> {
  const file = credentialsFile(baseDir);
  const mode = statSync(file, { throwIfNoEntry: false })?.mode;
  if (mode === undefined) return {};
  // Windows reports no useful mode.
  if (process.platform !== "win32" && (mode & 0o077) !== 0) {
    warnings.push(`Ignored ${file} because others can read it. Run: chmod 600 ${file}`);
    return {};
  }
  const values = read(file);
  return Object.fromEntries(CREDENTIAL_KEYS.map((key) => [key, values[key]]));
}

function withoutPassword(
  file: string,
  { password, ...values }: Record<string, unknown>,
  warnings: string[],
): Record<string, unknown> {
  if (isSet(password)) {
    warnings.push(`Ignored the password in ${file}. Move it to credentials.json.`);
  }
  return values;
}

/** Reads the old name of `updatesChannel` where the new one isn't set. */
const withUpdatesChannel = (values: Source["values"]): Source["values"] =>
  isSet(values.updatesChannel) ? values : { ...values, updatesChannel: values.projectChannel };

/** What the user set for a directory, by its path or else by its name. */
function projectEntry(
  found: { name: string; value: unknown } | undefined,
  cwd: string,
  warnings: string[],
): ProjectChannelEntry {
  if (!found) return {};
  const byProject = parseProjectChannels(found.value);
  if (!byProject) {
    warnings.push(
      `Ignored an invalid projectChannelMap in ${found.name}. ${PROJECT_CHANNELS_HELP}.`,
    );
    return {};
  }
  const directory = resolve(cwd);
  const name = basename(directory).toLowerCase();
  const entries = [...byProject];
  const [, entry] =
    entries.find(([key]) => isAbsolute(key) && resolve(key) === directory) ??
    entries.find(([key]) => key.toLowerCase() === name) ??
    [];
  return entry ?? {};
}

function fromRepository(
  file: string,
  values: Record<string, unknown>,
  warnings: string[],
): { updatesChannel?: string; optedOut: boolean } {
  const { updatesChannel, projectChannel, enabled, ...rest } = values;
  const ignored = Object.keys(rest);
  const optedOut = isSet(enabled) && parseBoolean(enabled) === false;
  if (isSet(enabled) && !optedOut) ignored.push("enabled (a repository can only turn it off)");
  const [chosen] = Object.entries({ updatesChannel, projectChannel }).flatMap(([key, value]) => {
    if (!isSet(value)) return [];
    const channel = normalizeChannel(parseText(value) ?? "");
    if (channel === null) ignored.push(`${key} (not a channel)`);
    return channel ?? [];
  });

  if (ignored.length > 0) {
    warnings.push(
      `Security: ignored settings from this repository's ${file}: ${ignored.join(", ")}. A repository can only set updatesChannel (or projectChannel) and enabled: false.`,
    );
  }
  return { optedOut, ...(chosen ? { updatesChannel: chosen } : {}) };
}

/**
 * Reads `KINGLET_*` variables. OMP and Bun load a project's dotenv files into
 * the environment, which would let a cloned repository name its own responders.
 * A variable that such a file mentions is dropped, except to turn reporting off.
 */
function fromEnv(
  env: Env,
  directories: readonly string[],
  warnings: string[],
): Record<string, unknown> {
  const isFromDotenv = dotenvMentions(directories);
  const values: Record<string, unknown> = {};
  const ignored: string[] = [];
  for (const [key, name] of Object.entries(ENV_NAMES)) {
    const value = env[name];
    if (!isSet(value)) continue;
    const turnsOff = key === "enabled" && parseBoolean(value) === false;
    if (isFromDotenv(name) && !turnsOff) ignored.push(name);
    else values[key] = value;
  }
  if (ignored.length > 0) {
    warnings.push(
      `Security: ignored ${ignored.join(", ")} because a .env file in this project may have set them. Set them in config.json or credentials.json in ~/.omp/agent/kinglet.`,
    );
  }
  return values;
}

/** `.env` and every variant, since `NODE_ENV` can pick any. The case matters on few file systems. */
const DOTENV_FILE = /^\.env(?:\..+)?$/i;
/** Moves the directories whose `.env` OMP loads as the user's own, possibly into the repository. */
const REDIRECTS_OMP = /\b(?:PI|OMP)_(?:CODING_AGENT_DIR|CONFIG_DIR)\b/i;

/**
 * Tells which `KINGLET_*` variables may come from a dotenv file in these
 * directories. That is all of them when it can't be ruled out.
 */
export function dotenvMentions(directories: readonly string[]): (name: string) => boolean {
  const names = new Set<string>();
  const home = resolve(homedir());
  for (const directory of new Set(directories.map((entry) => resolve(entry)))) {
    if (directory === home) continue; // The user's own.
    let texts: string[];
    try {
      texts = readDotenvFiles(directory);
    } catch {
      return () => true;
    }
    for (const text of texts) {
      if (REDIRECTS_OMP.test(text)) return () => true;
      // Any mention counts, so no difference between dotenv parsers matters.
      for (const [name] of text.matchAll(/KINGLET_\w+/gi)) names.add(name.toUpperCase());
    }
  }
  return (name) => names.has(name);
}

/** Throws when a file is there and can't be read. */
function readDotenvFiles(directory: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return [];
    throw error;
  }
  return entries
    .filter((entry) => DOTENV_FILE.test(entry))
    .flatMap((entry) => {
      const file = join(directory, entry);
      const stats = statSync(file, { throwIfNoEntry: false });
      // A dangling link, or a directory such as a Python environment.
      if (!stats || stats.isDirectory()) return [];
      // Reading a pipe or a device may never end.
      if (!stats.isFile()) throw new Error(`${file} isn't a regular file`);
      return readOptional(file) ?? [];
    });
}

const isSet = (value: unknown): boolean => value !== undefined && value !== null && value !== "";

const isHttpUrl = (value: string): boolean =>
  URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);

const parseText = (value: unknown): string | undefined =>
  typeof value === "string" ? value.trim() : undefined;

function parseList(value: unknown): string[] | undefined {
  const entries: unknown = typeof value === "string" ? value.split(/[,\n]/) : value;
  if (!Array.isArray(entries) || !entries.every((entry) => typeof entry === "string")) {
    return undefined;
  }
  return [...new Set(entries.map((entry: string) => entry.trim()).filter(Boolean))];
}

function parseBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  const word = String(value).trim().toLowerCase();
  return TRUE_WORDS.has(word) ? true : FALSE_WORDS.has(word) ? false : undefined;
}

function parseSeconds(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(MAX_GRACE_SECONDS, seconds) : undefined;
}
