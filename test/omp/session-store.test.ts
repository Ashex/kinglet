import { existsSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  EscalationRecord,
  InboundResponseRecord,
  StatusAnchorRecord,
} from "../../src/core/index.js";
import {
  type AuthSlot,
  SessionStore,
  acquireAuthSlot,
  acquireLock,
  createOmpSdkStore,
  isBotLabeled,
  pruneStaleSessions,
  rememberBotLabel,
} from "../../src/omp/session-store.js";
import { FileCoordinatorStore } from "../../src/omp/state.js";
import { ALICE, BOT, ESCALATIONS, PROJECT } from "../core/fake-client.js";
import { DEAD_PID, cleanUp, onCleanup, tempHome } from "./fixtures.js";

afterEach(cleanUp);

const SESSION = "colibri.session.v1:bot.test";
const CATCH_UP = "colibri.catchup.v1:did:plc:bot";
const DAY = 86_400_000;

const lease = (baseDir: string): AuthSlot => {
  const slot = acquireAuthSlot(baseDir);
  onCleanup(() => slot.release());
  return slot;
};
const open = (baseDir: string, sessionId: string, persist = true): SessionStore => {
  const session = SessionStore.open(baseDir, sessionId, { persist });
  onCleanup(() => session.release());
  return session;
};
const modeOf = (file: string) => statSync(file).mode & 0o777;

const anchor = (anchorRkey: string): StatusAnchorRecord => ({
  anchorRkey,
  scopeKey: "s",
  channelRef: PROJECT,
  channelName: "proj-foo",
  threadSpaceRef: null,
  threadTitle: null,
  lastThreadPlacement: null,
  createdAt: 1,
  updatedAt: 1,
});
const escalation = (escalationRkey: string): EscalationRecord => ({
  escalationRkey,
  scopeKey: "s",
  channelRef: ESCALATIONS,
  channelName: "escalations",
  projectChannelRef: null,
  projectChannelName: null,
  threadSpaceRef: null,
  lastThreadPlacement: null,
  kind: "agent_escalation",
  interactionId: null,
  status: "open",
  taggedDids: [],
  metadataJson: null,
  createdAt: 1,
  resolvedAt: null,
});
const response = (rkey: string): InboundResponseRecord => ({
  responseId: rkey,
  uri: `uri-${rkey}`,
  rkey,
  scopeKey: "s",
  channelRef: PROJECT,
  channelName: "proj-foo",
  inThread: false,
  authorDid: ALICE,
  authorHandle: "alice.test",
  text: "hi",
  createdAt: "2026-01-01T00:00:00.000Z",
  receivedAt: 1,
  targetKind: "update",
  targetRkey: "a",
  parentRkey: "a",
  attachmentCount: 0,
});

describe("locks", () => {
  const lockFile = (content?: unknown) => {
    const home = tempHome();
    const file = join(home.baseDir, "x.lock");
    if (content !== undefined) home.write(file, content);
    return file;
  };

  it("records its owner, and goes away on release", () => {
    const file = lockFile();
    const lock = acquireLock(file, () => 42);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ pid: process.pid, createdAt: 42 });
    expect(modeOf(file)).toBe(0o600);
    expect(acquireLock(file)).toBeNull();
    lock?.release();
    expect(existsSync(file)).toBe(false);
  });

  it("takes over from a process that is gone", () => {
    const file = lockFile({ pid: DEAD_PID, createdAt: 0 });
    const lock = acquireLock(file);
    expect(lock).not.toBeNull();
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pid: process.pid });
    lock?.release();
  });

  it("respects a live process, also one of another user", () => {
    const file = lockFile({ pid: 4242, createdAt: 0 });
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("not permitted"), { code: "EPERM" });
    });
    onCleanup(() => kill.mockRestore());
    expect(acquireLock(file)).toBeNull();
    expect(kill).toHaveBeenCalledWith(4242, 0);

    kill.mockImplementation(() => true);
    expect(acquireLock(file)).toBeNull();
    expect(existsSync(file)).toBe(true);
  });

  it("takes over from an earlier process with the same ID", () => {
    const lock = acquireLock(lockFile({ pid: process.pid, createdAt: 0 }));
    expect(lock).not.toBeNull();
    lock?.release();
  });

  it("gives a lock without content a moment to be written", () => {
    const file = lockFile("");
    expect(acquireLock(file)).toBeNull();
    const old = Date.now() / 1000 - 6;
    utimesSync(file, old, old);
    const lock = acquireLock(file);
    expect(lock).not.toBeNull();
    lock?.release();
  });

  it("leaves a stale lock to the process that is already taking it over", () => {
    const home = tempHome();
    const file = home.write(join(home.baseDir, "x.lock"), { pid: DEAD_PID, createdAt: 0 });
    const guard = home.write(`${file}.takeover`, "");
    expect(acquireLock(file)).toBeNull();
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ pid: DEAD_PID });

    // Unless that process crashed on the way.
    const old = Date.now() / 1000 - 6;
    utimesSync(guard, old, old);
    expect(acquireLock(file)).toBeNull();
    const lock = acquireLock(file);
    expect(lock).not.toBeNull();
    expect(existsSync(guard)).toBe(false);
    lock?.release();
  });

  it("doesn't remove a lock that someone else holds by now", () => {
    const home = tempHome();
    const file = join(home.baseDir, "x.lock");
    const lock = acquireLock(file);
    home.write(file, { pid: 1, createdAt: 7 });
    lock?.release();
    expect(existsSync(file)).toBe(true);
  });

  it("frees locks when the process exits without releasing them", () => {
    const listeners = process.listenerCount("exit");
    const file = lockFile();
    acquireLock(file);
    const [added] = process.listeners("exit").slice(listeners);
    added?.(0);
    expect(existsSync(file)).toBe(false);
    expect(process.listenerCount("exit")).toBe(listeners);
  });
});

describe("auth slots", () => {
  it("lets one session after the other reuse the sign-in in slot 0", () => {
    const { baseDir } = tempHome();
    const first = acquireAuthSlot(baseDir);
    first.store.set(SESSION, "token");
    first.release();
    const second = lease(baseDir);
    expect(second.index).toBe(0);
    expect(second.store.get(SESSION)).toBe("token");
  });

  it("gives concurrent sessions separate sign-ins", () => {
    const { baseDir } = tempHome();
    const [first, second] = [lease(baseDir), lease(baseDir)];
    expect([first.index, second.index]).toEqual([0, 1]);
    first.store.set(SESSION, "one");
    second.store.set(SESSION, "two");
    first.release();
    second.release();
    expect(lease(baseDir).store.get(SESSION)).toBe("one");
    expect(lease(baseDir).store.get(SESSION)).toBe("two");
  });

  it("ignores tokens that a closing client saves after the release", () => {
    const { baseDir } = tempHome();
    const first = acquireAuthSlot(baseDir);
    first.store.set(SESSION, "old");
    first.release();
    const second = acquireAuthSlot(baseDir);
    second.store.set(SESSION, "new");
    first.store.set(SESSION, "late");
    second.release();
    expect(lease(baseDir).store.get(SESSION)).toBe("new");
  });

  it("keeps the sign-in in memory when every slot is taken", () => {
    const home = tempHome();
    for (let index = 0; index < 64; index++) {
      home.write(join(home.baseDir, "auth-slots", `slot-${index}.lock`), { pid: process.ppid });
    }
    const slot = lease(home.baseDir);
    expect(slot.index).toBeNull();
    slot.store.set(SESSION, "token");
    expect(slot.store.get(SESSION)).toBe("token");
    expect(readdirSync(join(home.baseDir, "auth-slots"))).toHaveLength(64);
  });

  it("remembers which accounts have the bot label, across slots", () => {
    const { baseDir } = tempHome();
    const slot = lease(baseDir);
    expect(isBotLabeled(baseDir, "bot.test", slot)).toBe(false);
    rememberBotLabel(baseDir, BOT);
    slot.store.set(SESSION, JSON.stringify({ session: { did: BOT } }));
    expect(isBotLabeled(baseDir, "@Bot.test", slot)).toBe(true);
    expect(isBotLabeled(baseDir, BOT, lease(baseDir))).toBe(true);
    expect(isBotLabeled(baseDir, "other.test", slot)).toBe(false);
  });
});

describe("session files", () => {
  it("separates catch-up cursors from the sign-in, and keeps everything private", () => {
    const { baseDir } = tempHome();
    const session = open(baseDir, "s1");
    const slot = lease(baseDir);
    const store = createOmpSdkStore(session, slot);
    store.set(CATCH_UP, "cursor");
    store.set(SESSION, "token");
    store.set("colibri.nodes.v1", "nodes");
    session.coordinator.saveAnchor(anchor("a"));

    const read = (...path: string[]) =>
      JSON.parse(readFileSync(join(baseDir, ...path), "utf8")) as Record<string, unknown>;
    expect(read("sessions", "s1.catchup.json")).toEqual({ [CATCH_UP]: "cursor" });
    expect(read("auth-slots", "slot-0.json")).toEqual({
      [SESSION]: "token",
      "colibri.nodes.v1": "nodes",
    });
    store.delete(CATCH_UP);
    expect(store.get(CATCH_UP)).toBeUndefined();

    for (const directory of [".", "sessions", "auth-slots"]) {
      expect(modeOf(join(baseDir, directory)), directory).toBe(0o700);
    }
    for (const directory of ["sessions", "auth-slots"]) {
      const files = readdirSync(join(baseDir, directory));
      expect(files.length).toBeGreaterThanOrEqual(2);
      for (const file of files) expect(modeOf(join(baseDir, directory, file)), file).toBe(0o600);
    }
  });

  it("writes nothing for a session that OMP doesn't save", () => {
    const { baseDir } = tempHome();
    const session = open(baseDir, "s1", false);
    session.kv.set(CATCH_UP, "cursor");
    session.coordinator.saveAnchor(anchor("a"));
    expect(session.kv.get(CATCH_UP)).toBe("cursor");
    expect(session.persistent).toBe(false);
    expect(existsSync(baseDir)).toBe(false);
  });

  it("falls back to memory when the session is open elsewhere", () => {
    const { baseDir } = tempHome();
    const first = open(baseDir, "s1");
    const second = open(baseDir, "s1");
    expect([first.persistent, second.persistent]).toEqual([true, false]);
    first.coordinator.saveAnchor(anchor("a"));
    second.coordinator.saveAnchor(anchor("b"));
    first.release();
    const third = open(baseDir, "s1");
    expect(third.coordinator.getAnchor("a")).not.toBeNull();
    expect(third.coordinator.getAnchor("b")).toBeNull();
  });

  it("can't be led out of its directory by a session ID", () => {
    const { baseDir } = tempHome();
    for (const id of ["../../escape", "..", ".hidden"]) {
      open(baseDir, id).coordinator.saveAnchor(anchor("a"));
    }
    expect(readdirSync(join(baseDir, "sessions"))).toHaveLength(6);
    expect(readdirSync(baseDir)).toEqual(["sessions"]);
  });

  it("moves with a branch, so that a reply reaches one session only", () => {
    const { baseDir } = tempHome();
    const session = open(baseDir, "s1");
    session.coordinator.saveAnchor(anchor("a"));
    session.coordinator.claimReply("r");
    session.coordinator.markReplyDelivered("r");
    session.kv.set(CATCH_UP, "cursor");
    session.moveTo("s2");
    session.coordinator.saveAnchor(anchor("b"));
    session.release();

    expect(readdirSync(join(baseDir, "sessions")).sort()).toEqual([
      "s2.catchup.json",
      "s2.state.json",
    ]);
    const branched = open(baseDir, "s2");
    expect(branched.coordinator.claimReply("r")).toBe(false);
    expect(branched.coordinator.getAnchor("b")).not.toBeNull();
    expect(branched.kv.get(CATCH_UP)).toBe("cursor");
  });

  it("moves, prunes, and cleans up session attachment directories", () => {
    const { baseDir } = tempHome();
    const session = open(baseDir, "s1");
    const attDir = session.attachmentsDir();
    writeFileSync(join(attDir, "pic.png"), "png");
    session.moveTo("s2");
    expect(existsSync(attDir)).toBe(false);
    const moved = join(baseDir, "sessions", "s2.attachments");
    expect(existsSync(join(moved, "pic.png"))).toBe(true);
    session.release();

    const farFuture = () => Date.now() + 31 * 86_400_000;
    expect(pruneStaleSessions(baseDir, undefined, farFuture)).toEqual(["s2"]);
    expect(existsSync(moved)).toBe(false);

    const ephemeral = open(baseDir, "ephem", false);
    const tempDir = ephemeral.attachmentsDir();
    writeFileSync(join(tempDir, "tmp.bin"), "bin");
    expect(existsSync(tempDir)).toBe(true);
    ephemeral.release();
    expect(existsSync(tempDir)).toBe(false);

    // If a branch target is locked by another process, attachmentsDir stays on the locked session.
    const lockedTarget = open(baseDir, "s-locked");
    const mover = open(baseDir, "s-origin");
    mover.moveTo("s-locked");
    expect(mover.attachmentsDir()).toBe(join(baseDir, "sessions", "s-origin.attachments"));
    mover.release();
    lockedTarget.release();
  });
});

describe("FileCoordinatorStore", () => {
  it("keeps everything but replies that were never delivered", () => {
    const file = join(tempHome().baseDir, "s.state.json");
    const before = new FileCoordinatorStore(file);
    before.saveAnchor(anchor("a"));
    before.bindAnchorThread("a", { space: `${PROJECT}x`, title: "T" }, 5);
    before.updateAnchorThreadCursor("a", "p1", 6);
    before.saveEscalation(escalation("e1"));
    before.saveEscalation(escalation("e2"));
    before.resolveEscalation("e1", 9);
    before.saveReplyAlias({
      replyRkey: "alias",
      targetKind: "anchor",
      targetRkey: "a",
      channelRef: PROJECT,
      createdAt: 1,
    });
    for (const key of ["delivered", "crashed", "released"]) before.claimReply(key);
    before.markReplyDelivered("delivered");
    before.releaseReplyClaim("released");
    before.releaseReplyClaim("delivered");

    // No close: the process is gone from one moment to the next.
    const after = new FileCoordinatorStore(file);
    expect(after.getAnchor("a")).toEqual(before.getAnchor("a"));
    expect(after.getAnchor("a")).toMatchObject({ lastThreadPlacement: "p1", threadTitle: "T" });
    expect(after.getEscalation("e1")).toMatchObject({ status: "resolved", resolvedAt: 9 });
    expect(after.listOpenEscalations().map((entry) => entry.escalationRkey)).toEqual(["e2"]);
    expect(after.getReplyAlias("alias")).toEqual(before.getReplyAlias("alias"));
    expect(after.claimReply("delivered")).toBe(false);
    expect(after.claimReply("crashed")).toBe(true);
    expect(after.claimReply("released")).toBe(true);
  });

  it("deletes a response from the file too", () => {
    const file = join(tempHome().baseDir, "s.state.json");
    const store = new FileCoordinatorStore(file);
    store.saveResponse(response("r1"));
    store.saveResponse(response("r2"));
    store.deleteResponse("uri-r1");
    expect(store.listResponses("s")).toEqual([response("r2")]);
    expect(new FileCoordinatorStore(file).listResponses("s")).toEqual([response("r2")]);
  });

  it("starts empty on a broken file, and sets it aside", () => {
    const home = tempHome();
    const file = home.write(join(home.baseDir, "s.state.json"), "{ oops");
    const warnings: string[] = [];
    const store = new FileCoordinatorStore(file, (message) => warnings.push(message));
    store.saveAnchor(anchor("a"));
    expect(warnings).toHaveLength(1);
    expect(readFileSync(`${file}.corrupt`, "utf8")).toBe("{ oops");
    expect(new FileCoordinatorStore(file).getAnchor("a")).not.toBeNull();
  });

  it("skips a record it doesn't understand", () => {
    const home = tempHome();
    const file = home.write(join(home.baseDir, "s.state.json"), {
      escalations: [{ ...escalation("new"), kind: "from the future" }, escalation("e")],
    });
    expect(new FileCoordinatorStore(file).listOpenEscalations()).toHaveLength(1);
  });
});

describe("pruneStaleSessions", () => {
  it("removes only what is old, unlocked, and waits for no answer", () => {
    const { baseDir } = tempHome();
    const sessions = join(baseDir, "sessions");
    const write = (id: string, fill: (session: SessionStore) => void) => {
      const session = open(baseDir, id);
      fill(session);
      if (id !== "locked") session.release();
    };
    const visit = ({ coordinator, kv }: SessionStore) => {
      coordinator.saveEscalation(escalation("e"));
      coordinator.resolveEscalation("e", 1);
      kv.set(CATCH_UP, "cursor");
    };
    write("old", visit);
    write("locked", visit);
    write("recent", visit);
    write("half-recent", visit);
    write("waiting", ({ coordinator }) => coordinator.saveEscalation(escalation("e")));
    write("cursor-only", ({ kv }) => kv.set(CATCH_UP, "cursor"));

    const now = Date.now();
    const age = (file: string) => {
      const at = (now - 31 * DAY) / 1000;
      utimesSync(join(sessions, file), at, at);
    };
    for (const file of readdirSync(sessions)) {
      if (!file.startsWith("recent") && file !== "half-recent.catchup.json") age(file);
    }

    expect(pruneStaleSessions(baseDir, 30 * DAY, () => now).sort()).toEqual(["cursor-only", "old"]);
    const left = readdirSync(sessions).filter((file) => file.endsWith(".json"));
    expect(new Set(left.map((file) => file.split(".")[0]))).toEqual(
      new Set(["half-recent", "locked", "recent", "waiting"]),
    );
  });

  it("has nothing to do on the first start", () => {
    expect(pruneStaleSessions(tempHome().baseDir)).toEqual([]);
  });
});
