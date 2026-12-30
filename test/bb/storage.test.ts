import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { type FakePluginHost, createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type EscalationRecord,
  type InboundResponseRecord,
  type StatusAnchorRecord,
  InMemoryCoordinatorStore,
} from "../../src/core/index.js";
import { BbStorage, MIGRATIONS, SqliteCoordinatorStore } from "../../src/bb/storage.js";
import { ALICE, BOB, ESCALATIONS, PROJECT, SPACE } from "../core/fake-client.js";
import { threadSpace } from "@colibri-social/lib";

const SESSION = "colibri.session.v1:bot.test";
const THREAD = threadSpace(SPACE, "t1");

const anchor = (extra: Partial<StatusAnchorRecord> = {}): StatusAnchorRecord => ({
  anchorRkey: "a1",
  scopeKey: "thread-1",
  channelRef: PROJECT,
  channelName: "proj-foo",
  threadSpaceRef: null,
  threadTitle: "Title",
  lastThreadPlacement: null,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const escalation = (extra: Partial<EscalationRecord> = {}): EscalationRecord => ({
  escalationRkey: "e1",
  scopeKey: "thread-1",
  channelRef: ESCALATIONS,
  channelName: "escalations",
  projectChannelRef: PROJECT,
  projectChannelName: "proj-foo",
  threadSpaceRef: null,
  lastThreadPlacement: null,
  kind: "bb_approval",
  interactionId: "int-1",
  status: "open",
  taggedDids: [ALICE],
  metadataJson: '{"a":1}',
  createdAt: 1,
  resolvedAt: null,
  ...extra,
});

const response = (extra: Partial<InboundResponseRecord> = {}): InboundResponseRecord => ({
  responseId: "r1",
  uri: "uri-1",
  rkey: "r1",
  scopeKey: "thread-1",
  channelRef: ESCALATIONS,
  channelName: "escalations",
  inThread: false,
  authorDid: ALICE,
  authorHandle: "alice.test",
  text: "Take B",
  createdAt: "2026-01-01T00:00:00.000Z",
  receivedAt: 1,
  targetKind: "escalation",
  targetRkey: "e1",
  parentRkey: "e1",
  attachmentCount: 0,
  ...extra,
});

let host: FakePluginHost;
let storage: BbStorage;
const mode = (path: string) => statSync(path).mode & 0o777;
const files = () => host.bb.storage.experimental_directory();
const sessionFile = () => join(files(), "session.json");

beforeEach(() => {
  host = createFakePluginHost();
  storage = new BbStorage(host.bb);
});
afterEach(() => host.harness.lifecycle.dispose());

describe("SDK keys", () => {
  it("keeps session tokens in a private file and out of the database", () => {
    const store = storage.sdkStore();
    store.set(SESSION, "secret-jwt");
    store.set("colibri.cursor.v1", "42");

    expect(JSON.parse(readFileSync(sessionFile(), "utf8"))).toEqual({ [SESSION]: "secret-jwt" });
    expect(mode(sessionFile())).toBe(0o600);
    expect(mode(files())).toBe(0o700);
    expect(host.bb.storage.database().prepare("SELECT * FROM sdk_kv").all()).toEqual([
      { key: "colibri.cursor.v1", value: "42" },
    ]);
    expect(host.bb.storage.database().serialize().includes("secret-jwt")).toBe(false);
  });

  it("tightens permissions that were too open", () => {
    mkdirSync(files(), { recursive: true });
    writeFileSync(sessionFile(), JSON.stringify({ [SESSION]: "jwt" }), { mode: 0o644 });
    chmodSync(files(), 0o755);

    const reopened = new BbStorage(host.bb);
    expect(mode(files())).toBe(0o700);
    expect(mode(sessionFile())).toBe(0o600);
    expect(reopened.sdkStore().get(SESSION)).toBe("jwt");
  });

  it("deletes from wherever the key is", () => {
    const store = storage.sdkStore();
    for (const key of [SESSION, "cursor"]) {
      store.set(key, "x");
      store.delete(key);
      expect(store.get(key)).toBeUndefined();
    }
  });

  it("reads tokens that an earlier connection refreshed", () => {
    const candidate = new BbStorage(host.bb);
    storage.sdkStore().set(SESSION, "refreshed");
    expect(candidate.sdkStore().get(SESSION)).toBe("refreshed");
  });

  it("signs out for good, even while an old connection is still closing", () => {
    const old = storage.sdkStore();
    old.set(SESSION, "old-jwt");
    old.set("cursor", "42");
    storage.clearSessionKeys();

    expect(existsSync(sessionFile())).toBe(false);
    old.set(SESSION, "refreshed-old-jwt");
    expect(existsSync(sessionFile())).toBe(false);
    expect(old.get(SESSION)).toBeUndefined();

    const next = storage.sdkStore();
    expect(next.get(SESSION)).toBeUndefined();
    expect(next.get("cursor")).toBe("42");
    next.set(SESSION, "new-jwt");
    expect(next.get(SESSION)).toBe("new-jwt");
  });
});

describe("catch-up cursors", () => {
  const CURSOR = "colibri.catchup.v1:did:plc:bot";

  it("stay back while they are held, and nothing else does", () => {
    let held = false;
    const store = storage.sdkStore({ holdCursors: () => held });
    store.set(CURSOR, "1");
    held = true;
    store.set(CURSOR, "2");
    store.set("colibri.other.v1", "saved");
    store.set(SESSION, "jwt");
    expect(storage.sdkStore().get(CURSOR)).toBe("1");
    expect(store.get("colibri.other.v1")).toBe("saved");
    expect(store.get(SESSION)).toBe("jwt");

    held = false;
    store.set(CURSOR, "3");
    expect(storage.sdkStore().get(CURSOR)).toBe("3");
  });
});

describe("project bindings", () => {
  it("replaces a project's binding", () => {
    const binding = {
      projectId: "p1",
      channelRef: PROJECT,
      channelName: "proj-foo",
      escalateChannelRef: ESCALATIONS,
      escalateChannelName: "escalations",
      escalationUsers: ["alice.test"],
      escalationRoles: ["On call"],
      updatedAt: 1,
    };
    storage.upsertProjectBinding(binding);
    storage.upsertProjectBinding({ ...binding, escalationUsers: [], updatedAt: 2 });
    expect(storage.listProjectBindings()).toEqual([
      { ...binding, escalationUsers: [], updatedAt: 2 },
    ]);
  });
});

describe("migrations", () => {
  it("keep what version 0.3.0 stored, and never change its statements", () => {
    const released = MIGRATIONS.slice(0, 12);
    // BB refuses to open a database whose earlier statements differ.
    expect(createHash("sha256").update(released.join("\n;\n")).digest("hex")).toBe(
      "e2b20affa4ebbcf152b2b77564bb5bc0c9c060a694a76ba8d0899ad456b98c77",
    );

    const old = createFakePluginHost();
    try {
      const db = old.bb.storage.database();
      old.bb.storage.migrate(db, released);
      db.prepare("INSERT INTO project_bindings VALUES (?, ?, ?, ?, ?, ?)").run(
        "p1",
        PROJECT,
        "proj-foo",
        '["alice.test"]',
        "[]",
        1,
      );
      const upgraded = new BbStorage(old.bb);
      expect(upgraded.listProjectBindings()).toEqual([
        {
          projectId: "p1",
          channelRef: PROJECT,
          channelName: "proj-foo",
          escalateChannelRef: null,
          escalateChannelName: null,
          escalationUsers: ["alice.test"],
          escalationRoles: [],
          updatedAt: 1,
        },
      ]);
      upgraded.coordinator.saveResponse(response());
      expect(new BbStorage(old.bb).coordinator.listResponses("thread-1")).toEqual([response()]);
    } finally {
      void old.harness.lifecycle.dispose();
    }
  });
});

describe("reply claims", () => {
  it("lets only one claim win", () => {
    const { coordinator } = storage;
    expect(coordinator.claimReply("r1")).toBe(true);
    expect(coordinator.claimReply("r1")).toBe(false);
    coordinator.releaseReplyClaim("r1");
    expect(coordinator.claimReply("r1")).toBe(true);
    coordinator.markReplyDelivered("r1");
    coordinator.releaseReplyClaim("r1");
    expect(coordinator.claimReply("r1")).toBe(false);
  });

  it("frees claims a crash left behind, but not delivered replies", () => {
    storage.coordinator.claimReply("crashed");
    storage.coordinator.claimReply("done");
    storage.coordinator.markReplyDelivered("done");

    const reopened = new BbStorage(host.bb).coordinator;
    reopened.dropUndeliveredClaims();
    expect(reopened.claimReply("crashed")).toBe(true);
    expect(reopened.claimReply("done")).toBe(false);
  });

  it("stay with a delivery that is still going on while BB loads a new version", () => {
    storage.coordinator.claimReply("going on");
    expect(new BbStorage(host.bb).coordinator.claimReply("going on")).toBe(false);
  });
});

// The in-memory store is the reference, so both have to pass.
describe.each([
  ["SqliteCoordinatorStore", () => new SqliteCoordinatorStore(host.bb.storage.database())],
  ["InMemoryCoordinatorStore", () => new InMemoryCoordinatorStore()],
])("%s", (_name, create) => {
  it("tracks status updates and their threads", () => {
    const store = create();
    store.saveAnchor(anchor());
    store.saveAnchor(anchor({ anchorRkey: "a2", createdAt: 2, updatedAt: 5 }));
    store.saveAnchor(anchor({ anchorRkey: "a3", createdAt: 2, updatedAt: 5 }));
    store.saveAnchor(anchor({ anchorRkey: "b1", scopeKey: "thread-2", createdAt: 9 }));

    expect(store.getAnchor("a1")).toEqual(anchor());
    expect(store.getAnchor("nope")).toBeNull();
    expect(store.getLatestAnchorForScope("thread-1")?.anchorRkey).toBe("a3");
    expect(store.listAnchorsWithoutThreads(5).map((entry) => entry.anchorRkey)).toEqual([
      "a2",
      "a3",
    ]);

    store.bindAnchorThread("a1", { space: THREAD, title: "Renamed" }, 7);
    store.updateAnchorThreadCursor("a1", "p1", 8);
    expect(store.findAnchorByThread(THREAD)).toEqual(
      anchor({
        threadSpaceRef: THREAD,
        threadTitle: "Renamed",
        lastThreadPlacement: "p1",
        updatedAt: 8,
      }),
    );
    expect(store.listOpenAnchorsWithThreads(8)).toHaveLength(1);
    expect(store.listOpenAnchorsWithThreads(9)).toHaveLength(0);

    store.bindAnchorThread("a1", null, 9);
    expect(store.getAnchor("a1")).toEqual(anchor({ threadTitle: "Renamed", updatedAt: 9 }));
  });

  it("tracks escalations until they are resolved", () => {
    const store = create();
    store.saveEscalation(escalation());
    expect(store.getEscalation("e1")).toEqual(escalation());
    expect(store.getOpenEscalationByInteraction("int-1")?.escalationRkey).toBe("e1");

    store.bindEscalationThread("e1", THREAD);
    store.updateEscalationThreadCursor("e1", "p1");
    expect(store.findEscalationByThread(THREAD)?.lastThreadPlacement).toBe("p1");

    expect(store.resolveEscalation("e1", 5)).toBe(true);
    expect(store.resolveEscalation("e1", 6)).toBe(false);
    expect(store.getEscalation("e1")).toMatchObject({ status: "resolved", resolvedAt: 5 });
    expect(store.listOpenEscalations()).toEqual([]);
    expect(store.getOpenEscalationByInteraction("int-1")).toBeNull();
  });

  it("finds responses by ID, URI, key or message, within their scope", () => {
    const store = create();
    const inThread = response({ channelRef: THREAD, inThread: true, parentRkey: null });
    store.saveResponse(response({ text: "Draft" }));
    store.saveResponse(inThread);
    expect(store.listResponses("thread-1")).toEqual([inThread]);
    expect(store.getResponse("thread-1", "uri-1")).toEqual(inThread);
    expect(store.getResponse("thread-2", "r1")).toBeNull();
    expect(store.findResponseByMessage(THREAD, ALICE, "r1")).toEqual(inThread);
    expect(store.findResponseByMessage(THREAD, BOB, "r1")).toBeNull();
    expect(store.findResponseByMessage(ESCALATIONS, ALICE, "r1")).toBeNull();

    // An ID counts before a key that others share.
    const suffixed = response({ uri: "uri-2", responseId: "r1-ab12", authorDid: BOB });
    store.saveResponse(suffixed);
    expect(store.getResponse("thread-1", "r1")).toEqual(inThread);
    expect(store.getResponse("thread-1", "r1-ab12")).toEqual(suffixed);
    store.saveResponse(response({ uri: "uri-3", responseId: "x-1", rkey: "x" }));
    expect(store.getResponse("thread-1", "x")?.uri).toBe("uri-3");
    store.saveResponse(response({ uri: "uri-4", responseId: "x-2", rkey: "x" }));
    expect(() => store.getResponse("thread-1", "x")).toThrow(/Multiple responses share key "x"/);
  });

  it("deletes one response by URI, and can store it again", () => {
    const store = create();
    const other = response({ uri: "uri-2", responseId: "r2", rkey: "r2" });
    store.saveResponse(response());
    store.saveResponse(other);

    store.deleteResponse("uri-1");
    store.deleteResponse("unknown");
    expect(store.listResponses("thread-1")).toEqual([other]);
    expect(store.getResponse("thread-1", "r1")).toBeNull();

    store.saveResponse(response());
    expect(store.getResponse("thread-1", "r1")).toEqual(response());
  });

  it("lists the latest responses, oldest first", () => {
    const store = create();
    const save = (rkey: string, receivedAt: number, extra: Partial<InboundResponseRecord> = {}) =>
      store.saveResponse(response({ responseId: rkey, uri: rkey, rkey, receivedAt, ...extra }));
    save("c", 2);
    save("b", 2, { targetRkey: "e2" });
    save("a", 3);
    save("d", 1);
    save("other", 9, { scopeKey: "thread-2" });
    const keys = (options?: { targetRkey?: string; limit?: number }) =>
      store.listResponses("thread-1", options).map(({ rkey }) => rkey);
    expect(keys()).toEqual(["d", "b", "c", "a"]);
    expect(keys({ limit: 2 })).toEqual(["c", "a"]);
    expect(keys({ targetRkey: "e1", limit: 2 })).toEqual(["c", "a"]);
    expect(keys({ targetRkey: "e2" })).toEqual(["b"]);
    expect(keys({ limit: 0 })).toEqual([]);
  });

  it("remembers what a reply stands in for", () => {
    const store = create();
    const alias = {
      replyRkey: "r1",
      targetKind: "escalation" as const,
      targetRkey: "e1",
      channelRef: ESCALATIONS,
      createdAt: 1,
    };
    store.saveReplyAlias(alias);
    expect(store.getReplyAlias("r1")).toEqual(alias);
    expect(store.getReplyAlias("r2")).toBeNull();
  });
});

it("knows which threads have used Colibri", () => {
  storage.coordinator.saveAnchor(anchor());
  storage.coordinator.saveEscalation(escalation({ scopeKey: "thread-2", status: "resolved" }));
  expect(["thread-1", "thread-2", "thread-3"].map((id) => storage.coordinator.hasActivity(id))).toEqual(
    [true, true, false],
  );
});
