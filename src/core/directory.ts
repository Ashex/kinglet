import { canonicalSpaceUri, isChannelSpace, parseSpace } from "@colibri-social/lib";
import { MAX_CHANNEL_NAME_BYTES, type RichToken, truncateUtf8, utf8Length } from "./facets.js";
import {
  type ChannelInfo,
  type ColibriClientLike,
  type CoreLogger,
  DidSchema,
  type MemberInfo,
  type RoleInfo,
  isDid,
} from "./types.js";

const TEXT_CHANNEL = "social.colibri.beta.channel.text";
const CREATE_CHANNEL = "channel.create";
const MAX_CHANNEL_DESCRIPTION_BYTES = 256;

const DEFAULT_TTL_MS = 5 * 60_000;
const MIN_REFRESH_COOLDOWN_MS = 60_000;
const FAILURE_BACKOFF_MS = 10_000;
const MEMBER_PAGE_SIZE = 100;
const MAX_MEMBER_PAGES = 100;

export interface SpaceDirectoryOptions {
  client: ColibriClientLike;
  spaceDid: string;
  /** Canonical DIDs only. Handles and nicknames change hands, so they throw. */
  allowedResponderDids: readonly string[];
  /** Role record keys, or role names that match exactly one role. */
  allowedResponderRoles: readonly string[];
  logger: CoreLogger;
  cacheTtlMs?: number;
  /** Shortest time between lookups for unknown members or names. At least 60 seconds. */
  refreshCooldownMs?: number;
  now?: () => number;
}

export interface ResolvedChannel {
  ref: string;
  name: string;
  /** The channel's space key, as `#channel` facets carry it. */
  skey: string;
}

export interface EnsureChannelInput {
  slug: string;
  description?: string;
  categoryRkey?: string;
  autoCreate: boolean;
}

export type MentionToken = Extract<RichToken, { kind: "mention" }>;
export type RoleToken = Extract<RichToken, { kind: "role" }>;

export interface MentionTargets {
  users: MentionToken[];
  roles: RoleToken[];
  /** Why a target was dropped, or won't be notified. */
  warnings: string[];
}

/** What a live event says changed about one member. */
export type MemberChange =
  | { member: MemberInfo }
  | { did: string; roles: string[] }
  | { did: string; removed: true };

type Members = Map<string, MemberInfo>;

/** Channels, members and roles of one Space, and who may answer the bot. */
export class SpaceDirectory {
  readonly spaceDid: string;

  readonly #client: ColibriClientLike;
  readonly #logger: CoreLogger;
  readonly #responderDids: ReadonlySet<string>;
  readonly #responderRoles: readonly string[];
  readonly #channels: Snapshot<ChannelInfo[]>;
  readonly #members: Snapshot<Members>;
  readonly #roles: Snapshot<RoleInfo[]>;
  readonly #creating = new Map<string, Promise<ResolvedChannel>>();

  constructor(options: SpaceDirectoryOptions) {
    const { client, allowedResponderDids } = options;
    const invalid = allowedResponderDids.filter((entry) => !isDid(entry));
    if (invalid.length > 0) {
      throw new TypeError(
        `allowed responders must be DIDs, not handles or nicknames: ${invalid.map((entry) => JSON.stringify(entry)).join(", ")}`,
      );
    }

    this.spaceDid = DidSchema.parse(options.spaceDid);
    this.#client = client;
    this.#logger = options.logger;
    this.#responderDids = new Set(allowedResponderDids);
    this.#responderRoles = options.allowedResponderRoles.filter((role) => role.trim() !== "");

    const timing: SnapshotTiming = {
      ttlMs: options.cacheTtlMs ?? DEFAULT_TTL_MS,
      cooldownMs: Math.max(MIN_REFRESH_COOLDOWN_MS, options.refreshCooldownMs ?? 0),
      now: options.now ?? Date.now,
    };
    this.#channels = new Snapshot(() => client.listChannels(this.spaceDid), timing);
    this.#members = new Snapshot(() => this.#loadMembers(), timing);
    this.#roles = new Snapshot(() => client.listRoles(this.spaceDid), timing);
  }

  // Channels ---------------------------------------------------------------

  /**
   * Finds a text channel by `at:space/...` reference or name.
   *
   * @throws When the reference points outside the Space, or the name is ambiguous.
   */
  async resolveChannel(nameOrRef: string): Promise<ResolvedChannel | null> {
    const wanted = nameOrRef.trim();
    const parsed = parseSpace(wanted);

    if (parsed) {
      if (parsed.authority !== this.spaceDid) {
        throw new Error(`channel ${wanted} belongs to a different Space`);
      }
      if (!isChannelSpace(wanted)) throw new Error(`${wanted} is not a channel`);
      const ref = canonicalSpaceUri(wanted);
      return this.#findChannel((channels) =>
        channels.filter((channel) => canonicalSpaceUri(channel.space) === ref),
      );
    }

    const name = wanted.replace(/^#/, "");
    return this.#findChannel((channels) => {
      const text = channels.filter((channel) => channel.type === TEXT_CHANNEL);
      const exact = text.filter((channel) => channel.name === name);
      const matches =
        exact.length > 0 ? exact : text.filter((channel) => sameName(channel.name, name));
      if (matches.length > 1) {
        throw new Error(`more than one channel is named #${name}, use its at:space/... reference`);
      }
      return matches;
    });
  }

  /** Returns the named channel, creating it when `autoCreate` is set and the bot may. */
  async ensureProjectChannel(input: EnsureChannelInput): Promise<ResolvedChannel> {
    const pending = this.#creating.get(input.slug);
    if (pending) return pending;

    const ensured = this.#ensureChannel(input).finally(() => this.#creating.delete(input.slug));
    this.#creating.set(input.slug, ensured);
    return ensured;
  }

  async #ensureChannel(input: EnsureChannelInput): Promise<ResolvedChannel> {
    const { slug, description, categoryRkey } = input;
    if (slug === "" || utf8Length(slug) > MAX_CHANNEL_NAME_BYTES) {
      throw new RangeError(`channel name ${JSON.stringify(slug)} must be 1 to 32 bytes`);
    }

    const existing = await this.resolveChannel(slug);
    if (existing) return existing;
    if (!input.autoCreate) {
      throw new Error(`channel #${slug} doesn't exist, and creating channels is turned off`);
    }

    const channels = await this.#channels.get();
    if (!channels.some((channel) => channel.viewer.permissions?.includes(CREATE_CHANNEL))) {
      throw new Error(`channel #${slug} doesn't exist, and the bot lacks ${CREATE_CHANNEL}`);
    }

    const created = await this.#client.createChannel(this.spaceDid, {
      name: slug,
      ...(description
        ? { description: truncateUtf8(description, MAX_CHANNEL_DESCRIPTION_BYTES) }
        : {}),
      ...(categoryRkey ? { categoryRkey } : {}),
    });
    this.#channels.update((known) => [
      ...known.filter((channel) => channel.space !== created.space),
      created,
    ]);
    return toResolved(created);
  }

  async #findChannel(
    select: (channels: ChannelInfo[]) => ChannelInfo[],
  ): Promise<ResolvedChannel | null> {
    const found = await this.#channels.find((channels) => select(channels)[0]);
    return found ? toResolved(found) : null;
  }

  // Outbound mentions --------------------------------------------------------

  /**
   * Resolves people and roles to tag. Users can be DIDs, handles, nicknames or
   * display names. Ambiguous names are dropped with a warning, so the wrong
   * person never gets tagged.
   */
  async resolveMentionTargets(input: {
    users: readonly string[];
    roles: readonly string[];
    escalationsChannelCanMentionRoles: boolean;
  }): Promise<MentionTargets> {
    const users = new Map<string, MentionToken>();
    const roles = new Map<string, RoleToken>();
    const warnings: string[] = [];

    for (const wanted of input.users) {
      const matches = (await this.#members.find((members) => matchMembers(members, wanted))) ?? [];
      const [member] = matches;
      if (matches.length > 1) {
        warnings.push(`"${wanted}" matches ${matches.length} members, use a DID or handle instead.`);
      } else if (member) {
        users.set(member.actor.did, {
          kind: "mention",
          did: member.actor.did,
          label: `@${memberLabel(member)}`,
        });
      } else {
        warnings.push(`"${wanted}" is not a member of the Space and was not tagged.`);
      }
    }

    for (const wanted of input.roles) {
      const matches = (await this.#roles.find((all) => matchRoles(all, wanted))) ?? [];
      const [role] = matches;
      if (matches.length > 1) {
        warnings.push(`"${wanted}" matches ${matches.length} roles, use a role key instead.`);
      } else if (role) {
        roles.set(role.rkey, { kind: "role", role: role.rkey, label: `@${role.name}` });
        if (!role.mentionable && !input.escalationsChannelCanMentionRoles) {
          warnings.push(
            `Role "${role.name}" is not mentionable and the bot lacks mention.roles, so its members won't be notified.`,
          );
        }
      } else {
        warnings.push(`Role "${wanted}" doesn't exist and was not tagged.`);
      }
    }

    return { users: [...users.values()], roles: [...roles.values()], warnings };
  }

  // Responder authorization ---------------------------------------------------

  /**
   * Whether an account may answer the bot. Denies by default: with nobody
   * allowed, for messages a bridge wrote as the Space, and for unknown members.
   *
   * @throws When a role has to be checked and the members can't be loaded.
   */
  async isAuthorizedResponder(did: string): Promise<boolean> {
    if (!isDid(did) || did === this.spaceDid) return false;
    if (this.#responderDids.has(did)) return true;
    if (this.#responderRoles.length === 0) return false;

    const allowed = this.#responderRoleKeys(await this.#roles.get());
    if (allowed.size === 0) return false;

    const member = await this.#members.find((members) => members.get(did));
    return member?.roles.some((role) => allowed.has(role)) ?? false;
  }

  #responderRoleKeys(roles: RoleInfo[]): Set<string> {
    const keys = new Set<string>();
    for (const wanted of this.#responderRoles) {
      const byKey = roles.find((role) => role.rkey === wanted);
      const matches = byKey ? [byKey] : roles.filter((role) => role.name === wanted);
      if (matches.length === 1 && matches[0]) keys.add(matches[0].rkey);
      else {
        this.#logger.warn("ignoring an allowed responder role that doesn't match one role", {
          role: wanted,
          matches: matches.length,
        });
      }
    }
    return keys;
  }

  // Live updates --------------------------------------------------------------

  /**
   * Applies a member change to the cache, so a revoked role stops working at
   * once. Without a change, the next lookup reloads all members.
   */
  invalidateMembers(change?: MemberChange): void {
    if (!change) {
      this.#members.invalidate();
      return;
    }
    this.#members.update((members) => {
      const next = new Map(members);
      if ("member" in change) next.set(change.member.actor.did, change.member);
      else if ("removed" in change) next.delete(change.did);
      else {
        const known = next.get(change.did);
        if (known) next.set(change.did, { ...known, roles: change.roles });
      }
      return next;
    });
  }

  invalidateRoles(): void {
    this.#roles.invalidate();
  }

  invalidateChannels(): void {
    this.#channels.invalidate();
  }

  async #loadMembers(): Promise<Members> {
    const members: Members = new Map();
    let cursor: string | undefined;

    for (let page = 0; page < MAX_MEMBER_PAGES; page++) {
      const result = await this.#client.listMembers(this.spaceDid, {
        limit: MEMBER_PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      });
      for (const member of result.items) members.set(member.actor.did, member);
      cursor = result.cursor;
      if (!cursor) return members;
    }

    this.#logger.warn("the Space has more members than the directory loads", {
      loaded: members.size,
    });
    return members;
  }
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

function toResolved(channel: ChannelInfo): ResolvedChannel {
  const ref = canonicalSpaceUri(channel.space);
  const skey = parseSpace(ref)?.skey;
  if (!skey) throw new Error(`the AppView returned an invalid channel reference: ${ref}`);
  return { ref, name: channel.name, skey };
}

const memberLabel = ({ actor, nickname }: MemberInfo): string =>
  nickname || (actor.handle === "handle.invalid" ? actor.displayName : actor.handle);

/** The matches of the strongest kind: DID, handle, nickname, then display name. */
function matchMembers(members: Members, wanted: string): MemberInfo[] | undefined {
  const name = wanted.trim().replace(/^@/, "");
  const byDid = members.get(name);
  if (byDid) return [byDid];

  const fields: ((member: MemberInfo) => string | undefined)[] = [
    (member) => member.actor.handle,
    (member) => member.nickname,
    (member) => member.actor.displayName,
  ];
  for (const field of fields) {
    const matches = [...members.values()].filter((member) => sameName(field(member) ?? "", name));
    if (name !== "" && matches.length > 0) return matches;
  }
  return undefined;
}

function matchRoles(roles: RoleInfo[], wanted: string): RoleInfo[] | undefined {
  const name = wanted.trim().replace(/^@/, "");
  const byKey = roles.find((role) => role.rkey === name);
  if (byKey) return [byKey];
  const matches = roles.filter((role) => sameName(role.name, name));
  return matches.length > 0 ? matches : undefined;
}

interface SnapshotTiming {
  ttlMs: number;
  cooldownMs: number;
  now: () => number;
}

/** A cached listing with one load at a time and limits on how often it reloads. */
class Snapshot<T> {
  readonly #load: () => Promise<T>;
  readonly #timing: SnapshotTiming;
  #loaded: { value: T; at: number } | undefined;
  #failed: { error: unknown; at: number } | undefined;
  #loading: Promise<T> | undefined;
  #stale = false;
  /** Changes that arrived during a load, which its result may predate. */
  #missedUpdates: ((value: T) => T)[] = [];

  constructor(load: () => Promise<T>, timing: SnapshotTiming) {
    this.#load = load;
    this.#timing = timing;
  }

  async get(): Promise<T> {
    const loaded = this.#loaded;
    if (loaded && !this.#stale && this.#timing.now() - loaded.at < this.#timing.ttlMs) {
      return loaded.value;
    }
    const value = await this.#reload();
    // An invalidation during the load means the result may already be outdated.
    return this.#stale ? this.#reload() : value;
  }

  /** Looks something up, reloading once for a miss unless a load happened recently. */
  async find<R>(select: (value: T) => R | undefined): Promise<R | undefined> {
    const found = select(await this.get());
    if (found !== undefined) return found;

    const age = this.#timing.now() - (this.#loaded?.at ?? 0);
    return age < this.#timing.cooldownMs ? undefined : select(await this.#reload());
  }

  invalidate(): void {
    this.#stale = true;
  }

  update(change: (value: T) => T): void {
    if (this.#loading) this.#missedUpdates.push(change);
    if (this.#loaded) this.#loaded = { ...this.#loaded, value: change(this.#loaded.value) };
  }

  #reload(): Promise<T> {
    if (this.#loading) return this.#loading;

    const failed = this.#failed;
    if (failed && this.#timing.now() - failed.at < FAILURE_BACKOFF_MS) {
      return Promise.reject(failed.error);
    }

    this.#stale = false;
    this.#missedUpdates = [];
    const loading = this.#load()
      .then(
        (value) => {
          const current = this.#missedUpdates.reduce((next, change) => change(next), value);
          this.#loaded = { value: current, at: this.#timing.now() };
          this.#failed = undefined;
          return current;
        },
        (error: unknown) => {
          this.#stale = true;
          this.#failed = { error, at: this.#timing.now() };
          throw error;
        },
      )
      .finally(() => {
        this.#loading = undefined;
      });
    this.#loading = loading;
    return loading;
  }
}
