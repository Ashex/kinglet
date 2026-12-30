import { threadSpace } from "@colibri-social/lib";
import { beforeEach, describe, expect, it } from "vitest";
import { SpaceDirectory, type SpaceDirectoryOptions } from "../../src/core/index.js";
import {
  ALICE,
  BOB,
  FakeColibri,
  MALLORY,
  PROJECT,
  SPACE,
  channel,
  channelRef,
  member,
  recordingLogger,
} from "./fake-client.js";

const MINUTE = 60_000;

let client: FakeColibri;
let logger: ReturnType<typeof recordingLogger>;
let now: number;

beforeEach(() => {
  client = new FakeColibri();
  logger = recordingLogger();
  now = 1_000_000_000;
});

const directory = (options: Partial<SpaceDirectoryOptions> = {}) =>
  new SpaceDirectory({
    client,
    spaceDid: SPACE,
    allowedResponderDids: [],
    allowedResponderRoles: [],
    logger,
    now: () => now,
    ...options,
  });

describe("isAuthorizedResponder", () => {
  it("lets nobody in when nobody is configured", async () => {
    client.members = [member(ALICE, "alice.test", { roles: ["admin"] })];
    client.roles = [{ rkey: "admin", name: "Admin" }];
    expect(await directory().isAuthorizedResponder(ALICE)).toBe(false);
  });

  it.each(["alice.test", "@alice.test", "Alice", "did:plc:", "did:plc:alice extra", " did:plc:alice"])(
    "refuses %j as an allowed responder",
    (entry) => {
      expect(() => directory({ allowedResponderDids: [BOB, entry] })).toThrow(TypeError);
    },
  );

  it("doesn't match a nickname or handle that looks like an allowed DID", async () => {
    client.members = [member(MALLORY, "mallory.test", { nickname: ALICE, displayName: ALICE })];
    const dir = directory({ allowedResponderDids: [ALICE], allowedResponderRoles: ["ops"] });
    client.roles = [{ rkey: "ops", name: "Ops" }];
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(true);
    expect(await dir.isAuthorizedResponder(MALLORY)).toBe(false);
  });

  it("refuses bridged messages, even with the Space's DID on the list", async () => {
    client.members = [member(SPACE, "space.test", { roles: ["ops"] })];
    client.roles = [{ rkey: "ops", name: "Ops" }];
    const dir = directory({ allowedResponderDids: [SPACE], allowedResponderRoles: ["ops"] });
    expect(await dir.isAuthorizedResponder(SPACE)).toBe(false);
  });

  it("accepts role holders by role key or name", async () => {
    client.members = [
      member(ALICE, "alice.test", { roles: ["r-ops"] }),
      member(BOB, "bob.test", { roles: ["r-other"] }),
    ];
    client.roles = [
      { rkey: "r-ops", name: "Ops" },
      { rkey: "r-other", name: "Other" },
    ];
    for (const role of ["r-ops", "Ops"]) {
      const dir = directory({ allowedResponderRoles: [role] });
      expect(await dir.isAuthorizedResponder(ALICE)).toBe(true);
      expect(await dir.isAuthorizedResponder(BOB)).toBe(false);
    }
  });

  it("refuses a role name that more than one role has", async () => {
    client.members = [member(MALLORY, "mallory.test", { roles: ["fake"] })];
    client.roles = [
      { rkey: "real", name: "Ops" },
      { rkey: "fake", name: "Ops" },
    ];
    expect(await directory({ allowedResponderRoles: ["Ops"] }).isAuthorizedResponder(MALLORY)).toBe(
      false,
    );
    expect(logger.entries).toContainEqual(expect.objectContaining({ level: "warn" }));
  });

  it("reads every page of members", async () => {
    client.members = Array.from({ length: 250 }, (_, i) => member(`did:plc:m${i}`, `m${i}.test`));
    client.members.push(member(ALICE, "alice.test", { roles: ["ops"] }));
    client.roles = [{ rkey: "ops", name: "Ops" }];
    expect(await directory({ allowedResponderRoles: ["ops"] }).isAuthorizedResponder(ALICE)).toBe(
      true,
    );
    expect(client.calls.listMembers).toBe(3);
  });

  it("doesn't let unknown accounts trigger more than one reload per cooldown", async () => {
    client.members = [];
    client.roles = [{ rkey: "ops", name: "Ops" }];
    // A shorter cooldown than 60 seconds isn't honored.
    const dir = directory({ allowedResponderRoles: ["ops"], refreshCooldownMs: 1 });
    for (let i = 0; i < 20; i++) await dir.isAuthorizedResponder(`did:plc:spam${i}`);
    expect(client.calls.listMembers).toBe(1);

    client.members = [member(ALICE, "alice.test", { roles: ["ops"] })];
    now += MINUTE - 1;
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(false);
    now += 1;
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(true);
    expect(client.calls.listMembers).toBe(2);
  });

  it("throws rather than guesses when members can't be loaded, and backs off", async () => {
    client.roles = [{ rkey: "ops", name: "Ops" }];
    client.failures.listMembers = new Error("down");
    const dir = directory({ allowedResponderRoles: ["ops"] });
    await expect(dir.isAuthorizedResponder(ALICE)).rejects.toThrow("down");
    await expect(dir.isAuthorizedResponder(ALICE)).rejects.toThrow("down");
    expect(client.calls.listMembers).toBe(1);
  });
});

describe("live cache updates", () => {
  beforeEach(() => {
    client.members = [member(ALICE, "alice.test", { roles: ["ops"] })];
    client.roles = [{ rkey: "ops", name: "Ops" }];
  });

  it("applies role grants, revocations and departures without a reload", async () => {
    const dir = directory({ allowedResponderRoles: ["ops"] });
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(true);

    dir.invalidateMembers({ did: ALICE, roles: [] });
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(false);

    dir.invalidateMembers({ member: member(BOB, "bob.test", { roles: ["ops"] }) });
    expect(await dir.isAuthorizedResponder(BOB)).toBe(true);

    dir.invalidateMembers({ did: BOB, removed: true });
    expect(await dir.isAuthorizedResponder(BOB)).toBe(false);
    expect(client.calls.listMembers).toBe(1);
  });

  it("doesn't let a load in progress undo a revocation", async () => {
    const dir = directory({ allowedResponderRoles: ["ops"] });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const list = client.listMembers.bind(client);
    client.listMembers = async (space, paging) => {
      const page = await list(space, paging);
      await gate;
      return page;
    };

    const check = dir.isAuthorizedResponder(ALICE);
    await new Promise((resolve) => setImmediate(resolve));
    dir.invalidateMembers({ did: ALICE, roles: [] });
    release();
    expect(await check).toBe(false);
  });

  it("reloads members and roles after a plain invalidation", async () => {
    const dir = directory({ allowedResponderRoles: ["Ops"] });
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(true);

    client.roles = [{ rkey: "ops", name: "Renamed" }];
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(true);
    dir.invalidateRoles();
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(false);

    client.roles = [{ rkey: "ops", name: "Ops" }];
    client.members = [];
    dir.invalidateRoles();
    dir.invalidateMembers();
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(false);
  });

  it("reloads once the cache is five minutes old", async () => {
    const dir = directory({ allowedResponderRoles: ["ops"] });
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(true);
    client.members = [];
    now += 5 * MINUTE - 1;
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(true);
    now += 1;
    expect(await dir.isAuthorizedResponder(ALICE)).toBe(false);
  });
});

describe("resolveMentionTargets", () => {
  const resolve = (users: string[], roles: string[] = [], canMention = false) =>
    directory().resolveMentionTargets({
      users,
      roles,
      escalationsChannelCanMentionRoles: canMention,
    });

  it("finds people by DID, handle, nickname and display name, once each", async () => {
    client.members = [
      member(ALICE, "alice.test", { nickname: "alice_dev" }),
      member(BOB, "bob.test", { displayName: "Bob Ops" }),
    ];
    const found = await resolve([ALICE, "@Alice.test", "alice_dev", "bob ops"]);
    expect(found.users).toEqual([
      { kind: "mention", did: ALICE, label: "@alice_dev" },
      { kind: "mention", did: BOB, label: "@bob.test" },
    ]);
    expect(found.warnings).toEqual([]);
  });

  it("prefers a handle over someone else's nickname", async () => {
    client.members = [
      member(MALLORY, "mallory.test", { nickname: "alice.test" }),
      member(ALICE, "alice.test"),
    ];
    expect((await resolve(["alice.test"])).users.map((user) => user.did)).toEqual([ALICE]);
  });

  it("warns about ambiguous and unknown people instead of guessing", async () => {
    client.members = [
      member(ALICE, "alice.test", { nickname: "ops" }),
      member(BOB, "bob.test", { nickname: "ops" }),
    ];
    const found = await resolve(["ops", "nobody"]);
    expect(found.users).toEqual([]);
    expect(found.warnings).toEqual([
      expect.stringContaining('"ops" matches 2 members'),
      expect.stringContaining('"nobody" is not a member'),
    ]);
  });

  it("warns when tagging a role won't notify anyone", async () => {
    client.roles = [
      { rkey: "r1", name: "Quiet" },
      { rkey: "r2", name: "Loud", mentionable: true },
    ];
    const found = await resolve([], ["quiet", "r2", "ghost"]);
    expect(found.roles.map((role) => role.role)).toEqual(["r1", "r2"]);
    expect(found.warnings).toEqual([
      expect.stringMatching(/"Quiet" is not mentionable.*won't be notified/),
      expect.stringContaining('"ghost" doesn\'t exist'),
    ]);
    expect((await resolve([], ["Quiet"], true)).warnings).toEqual([]);
  });
});

describe("channels", () => {
  it("resolves names and references", async () => {
    const expected = { ref: PROJECT, name: "proj-foo", skey: "project" };
    const dir = directory();
    expect(await dir.resolveChannel("#proj-foo")).toEqual(expected);
    expect(await dir.resolveChannel("Proj-Foo")).toEqual(expected);
    expect(await dir.resolveChannel(PROJECT)).toEqual(expected);
    expect(await dir.resolveChannel("nope")).toBeNull();
  });

  it("refuses other Spaces, threads and ambiguous names", async () => {
    client.channels.push(channel("other", "proj-foo"));
    const dir = directory();
    await expect(dir.resolveChannel(PROJECT.replace(SPACE, "did:plc:else"))).rejects.toThrow(
      "different Space",
    );
    await expect(dir.resolveChannel(threadSpace(SPACE, "t1"))).rejects.toThrow("not a channel");
    await expect(dir.resolveChannel("proj-foo")).rejects.toThrow("more than one channel");
  });

  it("creates a channel once for concurrent requests, within the limits", async () => {
    client.channels = [channel("general", "general", ["channel.create"])];
    const dir = directory();
    const input = {
      slug: "proj-new",
      description: "é".repeat(200),
      categoryRkey: "cat",
      autoCreate: true,
    };
    const [first, second] = await Promise.all([
      dir.ensureProjectChannel(input),
      dir.ensureProjectChannel(input),
    ]);
    expect(first).toEqual({ ref: channelRef("proj-new"), name: "proj-new", skey: "proj-new" });
    expect(second).toEqual(first);
    expect(await dir.ensureProjectChannel(input)).toEqual(first);
    expect(client.calls.createChannel).toBe(1);
    expect(client.channels.at(-1)).toMatchObject({
      description: "é".repeat(128),
      category: "cat",
    });
  });

  it("explains why it won't create a channel", async () => {
    const dir = directory();
    const ensure = (slug: string, autoCreate: boolean) =>
      dir.ensureProjectChannel({ slug, autoCreate });
    await expect(ensure("proj-new", false)).rejects.toThrow("turned off");
    await expect(ensure("proj-new", true)).rejects.toThrow("lacks channel.create");
    await expect(ensure("x".repeat(33), true)).rejects.toThrow(RangeError);
    expect(client.calls.createChannel).toBe(0);
  });
});
