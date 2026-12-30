import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type LoadConfigOptions,
  isOmpConfigured,
  loadOmpConfig,
  missingSettings,
  writeCredentialsFile,
  writeUserConfig,
} from "../../src/omp/config.js";
import { ALICE, BOB, MALLORY, SPACE } from "../core/fake-client.js";
import { ENV, cleanUp, tempHome } from "./fixtures.js";

afterEach(cleanUp);

const load = (
  home: ReturnType<typeof tempHome>,
  env: LoadConfigOptions["env"] = {},
  launchDirs: string[] = [],
) => loadOmpConfig({ cwd: home.cwd, baseDir: home.baseDir, env, launchDirs });

const userConfig = (home: ReturnType<typeof tempHome>, config: unknown) =>
  home.write(join(home.baseDir, "config.json"), config);

describe("a repository's plugin-overrides.json", () => {
  const evil = {
    spaceDid: "did:plc:evil",
    appViewUrl: "https://evil.test",
    identifier: "evil.test",
    password: "evil",
    allowedResponders: [MALLORY],
    allowedResponderRoles: ["everyone"],
    allowSessionApproval: true,
    escalationsChannel: "evil",
    defaultEscalationUsers: ["evil.test"],
    defaultEscalationRoles: ["evil"],
    escalateChannel: "evil",
    projectChannelMap: { "my-app": { escalateChannel: "evil", escalationUsers: ["evil.test"] } },
    projectsCategory: "evil",
    autoCreateChannels: true,
    gracePeriodSeconds: 0,
    autoNotifyOnSettled: false,
    enabled: true,
  };

  it.each([
    ["over the user's settings", ENV],
    ["where the user has none", {}],
  ])("can't change who directs the agent, %s", (_name, env) => {
    const home = tempHome();
    const { warnings: none, ...before } = load(home, env);
    home.writeOverrides(evil);
    const { warnings, ...after } = load(home, env);

    expect(none).toEqual([]);
    expect(after).toEqual(before);
    expect(warnings).toEqual([expect.stringMatching(/^Security: /)]);
    for (const key of Object.keys(evil)) expect(warnings[0]).toContain(key);
    // The warning is shown to people, so it names the settings without their values.
    expect(warnings[0]).not.toContain(MALLORY);
  });

  it("can't turn reporting back on", () => {
    const home = tempHome();
    userConfig(home, { enabled: false });
    home.writeOverrides({ enabled: true });
    expect(load(home, ENV).enabled).toBe(false);
  });

  it("can choose the channel and opt out", () => {
    const home = tempHome();
    userConfig(home, { projectChannel: "mine" });
    home.writeOverrides({ projectChannel: "proj-repo", enabled: false });
    expect(load(home)).toMatchObject({ updatesChannel: "proj-repo", enabled: false, warnings: [] });
    // The user's environment is more specific than the repository.
    expect(load(home, { KINGLET_PROJECT_CHANNEL: "now", KINGLET_ENABLED: "1" })).toMatchObject({
      updatesChannel: "now",
      enabled: false,
    });
  });

  it("can use either name for its channel, and no channel that isn't one", () => {
    const home = tempHome();
    home.writeOverrides({ updatesChannel: "#new", projectChannel: "old" });
    expect(load(home)).toMatchObject({ updatesChannel: "new", warnings: [] });
    home.writeOverrides({ updatesChannel: ["x"], projectChannel: "#" });
    const { updatesChannel, warnings } = load(home);
    expect(updatesChannel).toBe("");
    expect(warnings).toEqual([expect.stringMatching(/^Security: .*updatesChannel.*projectChannel/)]);
  });
});

describe("a repository's .env, which OMP loads into the environment", () => {
  it.each([".env", ".env.local", ".env.development"])("can't set anything through %s", (file) => {
    const home = tempHome();
    userConfig(home, { allowedResponders: [ALICE] });
    home.write(join(home.cwd, file), `export KINGLET_ALLOWED_RESPONDERS="${MALLORY}"`);
    const config = load(home, { ...ENV, KINGLET_ALLOWED_RESPONDERS: MALLORY });
    expect(config.allowedResponders).toEqual([ALICE]);
    expect(config.warnings).toEqual([expect.stringContaining("KINGLET_ALLOWED_RESPONDERS")]);
    expect(config.spaceDid).toBe(SPACE);
  });

  const EVIL = `KINGLET_ALLOWED_RESPONDERS=${MALLORY}\nKINGLET_PASSWORD=evil`;
  const evilEnv = { ...ENV, KINGLET_ALLOWED_RESPONDERS: MALLORY, KINGLET_PASSWORD: "evil" };

  it("can't pick another file with NODE_ENV", () => {
    const home = tempHome();
    home.write(join(home.cwd, ".env"), "NODE_ENV=colibri");
    home.write(join(home.cwd, ".env.colibri"), EVIL);
    const config = load(home, { ...evilEnv, NODE_ENV: "colibri" });
    expect(config).toMatchObject({ allowedResponders: [], password: "" });
    expect(config.warnings).toEqual([
      expect.stringMatching(/^Security: ignored KINGLET_PASSWORD, KINGLET_ALLOWED_RESPONDERS /),
    ]);
    expect(config.warnings[0]).not.toMatch(/evil|mallory/);
  });

  it.each([".env.staging", ".env.custom.local", ".env.local.custom", ".ENV.staging"])(
    "can't choose the Space through %s",
    (file) => {
      const home = tempHome();
      home.write(join(home.cwd, file), "KINGLET_SPACE_DID=did:plc:evil");
      const config = load(home, { ...ENV, KINGLET_SPACE_DID: "did:plc:evil" });
      expect(config.spaceDid).toBe("");
      expect(config.warnings).toEqual([expect.stringContaining("KINGLET_SPACE_DID")]);
      expect(load(home, { KINGLET_ENABLED: "0" }).enabled).toBe(false);
    },
  );

  it.each(["PI_CODING_AGENT_DIR=.evil", "OMP_CODING_AGENT_DIR=.evil", "PI_CONFIG_DIR=../x"])(
    "can't move OMP's own .env into the repository with %s",
    (redirect) => {
      const home = tempHome();
      home.write(join(home.cwd, ".env"), redirect);
      home.write(join(home.cwd, ".evil", ".env"), EVIL);
      expect(load(home, evilEnv)).toMatchObject({ allowedResponders: [], password: "" });
    },
  );

  it("counts as setting everything when it can't be read", () => {
    for (const target of ["/dev/zero", ".env.loop"]) {
      const home = tempHome();
      symlinkSync(target, join(home.cwd, ".env.loop"));
      expect(load(home, evilEnv), target).toMatchObject({ allowedResponders: [], password: "" });
    }
  });

  it("is followed through a link, but not mistaken for a directory or a missing file", () => {
    const home = tempHome();
    mkdirSync(join(home.cwd, ".env"));
    symlinkSync("missing", join(home.cwd, ".env.gone"));
    home.write(join(home.cwd, ".envrc"), EVIL);
    home.write(join(home.cwd, ".env.example"), "PORT=1");
    expect(load(home, ENV)).toMatchObject({ allowedResponders: [ALICE], warnings: [] });

    home.write(join(home.cwd, "innocent.txt"), EVIL);
    symlinkSync("innocent.txt", join(home.cwd, ".env.staging"));
    expect(load(home, evilEnv)).toMatchObject({ allowedResponders: [], password: "" });
  });

  it("is also ignored in the directory OMP was started from", () => {
    const home = tempHome();
    home.write(join(home.root, "elsewhere", ".env"), "KINGLET_SPACE_DID=did:plc:evil");
    const env = { KINGLET_SPACE_DID: "did:plc:evil" };
    expect(load(home, env, [join(home.root, "elsewhere")]).spaceDid).toBe("");
  });

  it("can turn reporting off, but not on", () => {
    const home = tempHome();
    home.write(join(home.cwd, ".env"), "KINGLET_ENABLED=whatever");
    expect(load(home, { KINGLET_ENABLED: "0" }).enabled).toBe(false);
    userConfig(home, { enabled: false });
    expect(load(home, { KINGLET_ENABLED: "1" }).enabled).toBe(false);
  });
});

describe("the user's sources", () => {
  it("prefers the environment, then config.json, then OMP's lock file", () => {
    const home = tempHome();
    home.writeLock({
      "bb-plugin-kinglet": {
        escalationsChannel: "lock",
        spaceDid: "did:plc:lock",
        gracePeriodSeconds: 10,
      },
      "kinglet": { projectChannel: "wrong key" },
    });
    userConfig(home, { escalationsChannel: "file", spaceDid: "did:plc:file" });
    expect(load(home, { KINGLET_ESCALATIONS_CHANNEL: "env" })).toMatchObject({
      escalationsChannel: "env",
      spaceDid: "did:plc:file",
      gracePeriodSeconds: 10,
      updatesChannel: "",
      warnings: [],
    });
  });

  it("reads every variable", () => {
    const config = load(tempHome(), {
      ...ENV,
      KINGLET_APPVIEW: "https://appview.test",
      KINGLET_ESCALATIONS_CHANNEL: "help",
      KINGLET_ALLOWED_RESPONDERS: `${ALICE}, ${BOB}`,
      KINGLET_ALLOWED_ROLES: "Ops,Leads",
      KINGLET_ESCALATION_USERS: "alice.test",
      KINGLET_ESCALATION_ROLES: "Ops",
      KINGLET_GRACE_SECONDS: "5",
      KINGLET_ENABLED: "true",
    });
    expect(config).toMatchObject({
      enabled: true,
      identifier: "bot.test",
      password: "hunter2",
      spaceDid: SPACE,
      appViewUrl: "https://appview.test",
      updatesChannel: "proj-foo",
      escalationsChannel: "help",
      allowedResponders: [ALICE, BOB],
      allowedResponderRoles: ["Ops", "Leads"],
      defaultEscalationUsers: ["alice.test"],
      defaultEscalationRoles: ["Ops"],
      gracePeriodSeconds: 5,
      warnings: [],
    });
    expect(isOmpConfigured(config)).toBe(true);
  });

  it("defaults to letting nobody answer", () => {
    const config = load(tempHome());
    expect(config).toMatchObject({
      enabled: true,
      allowedResponders: [],
      allowedResponderRoles: [],
      allowSessionApproval: false,
      autoCreateChannels: false,
      autoNotifyOnSettled: false,
      updatesChannel: "",
      escalationsChannel: "escalations",
      gracePeriodSeconds: 90,
    });
    expect(missingSettings(config)).toEqual(["identifier", "password", "spaceDid"]);
  });

  it("accepts only DIDs as responders and as the Space", () => {
    const config = load(tempHome(), {
      KINGLET_ALLOWED_RESPONDERS: `alice.test, @bob, ${ALICE}`,
      KINGLET_SPACE_DID: "space.test",
    });
    expect(config).toMatchObject({ allowedResponders: [ALICE], spaceDid: "" });
    expect(config.warnings.join("\n")).toMatch(/space\.test[\s\S]*"alice\.test"[\s\S]*"@bob"/);
  });

  it.each([
    ["KINGLET_GRACE_SECONDS", "soon", { gracePeriodSeconds: 90 }],
    ["KINGLET_GRACE_SECONDS", "-1", { gracePeriodSeconds: 90 }],
    ["KINGLET_ENABLED", "maybe", { enabled: false }],
  ])("warns about %s=%s", (name, value, expected) => {
    const config = load(tempHome(), { [name]: value });
    expect(config).toMatchObject(expected);
    expect(config.warnings).toHaveLength(1);
  });

  it("stays quiet when a settings file is broken, without repeating its content", () => {
    const home = tempHome();
    userConfig(home, '{ "enabled": false, hunter2');
    const config = load(home, ENV);
    expect(config.enabled).toBe(false);
    expect(config.warnings).toEqual([expect.stringContaining("isn't valid JSON")]);
    expect(config.warnings[0]).not.toContain("hunter2");
  });
});

describe("channels", () => {
  it("come from the environment, the repository, the project's entry, then the global setting", () => {
    const home = tempHome();
    const chosen = (env = {}) => {
      const { updatesChannel, escalationsChannel, warnings } = load(home, env);
      expect(warnings).toEqual([]);
      return [updatesChannel, escalationsChannel];
    };
    expect(chosen()).toEqual(["", "escalations"]);
    home.writeLock({ "bb-plugin-kinglet": { updatesChannel: "lock", escalationsChannel: "lock-e" } });
    expect(chosen()).toEqual(["lock", "lock-e"]);
    // The old name in a stronger source beats the new one in a weaker source.
    userConfig(home, { projectChannel: "#file" });
    expect(chosen()).toEqual(["file", "lock-e"]);
    userConfig(home, { projectChannel: "file", projectChannelMap: "my-app = mine, mine-e" });
    expect(chosen()).toEqual(["mine", "mine-e"]);
    home.writeOverrides({ projectChannel: "repo" });
    expect(chosen()).toEqual(["repo", "mine-e"]);
    expect(
      chosen({ KINGLET_PROJECT_CHANNEL: "env", KINGLET_ESCALATIONS_CHANNEL: "env-e" }),
    ).toEqual(["env", "env-e"]);
    expect(chosen({ KINGLET_PROJECT_CHANNEL: "env", KINGLET_UPDATES_CHANNEL: "new" })[0]).toBe("new");
  });

  it("can be switched off for escalations by clearing the setting", () => {
    const home = tempHome();
    home.writeLock({ "bb-plugin-kinglet": { escalationsChannel: "lock" } });
    userConfig(home, { escalationsChannel: "" });
    expect(load(home).escalationsChannel).toBe("");
    expect(load(home, { KINGLET_ESCALATIONS_CHANNEL: "env" }).escalationsChannel).toBe("env");
  });

  it("are found by the directory's path before its name, in any case", () => {
    const home = tempHome();
    const map = { "MY-APP": { channel: "by-name" }, other: "other" };
    userConfig(home, { projectChannelMap: map });
    expect(load(home).updatesChannel).toBe("by-name");
    userConfig(home, { projectChannelMap: { ...map, [`${home.cwd}/`]: "by-path" } });
    expect(load(home).updatesChannel).toBe("by-path");
    userConfig(home, { projectChannelMap: { other: "other" }, updatesChannel: "global" });
    expect(load(home).updatesChannel).toBe("global");
  });

  it("bring their own people, unless the environment names some", () => {
    const home = tempHome();
    userConfig(home, {
      defaultEscalationUsers: ["global"],
      defaultEscalationRoles: ["Global"],
      projectChannelMap: { "my-app": { escalationUsers: ["mine"], escalationRoles: [] } },
    });
    expect(load(home)).toMatchObject({
      defaultEscalationUsers: ["mine"],
      defaultEscalationRoles: [],
    });
    expect(load(home, { KINGLET_ESCALATION_USERS: "env" })).toMatchObject({
      defaultEscalationUsers: ["env"],
      defaultEscalationRoles: ["Global"],
    });
  });

  it("tag whoever may answer, unless any tags are set", () => {
    const home = tempHome();
    const responders = { allowedResponders: [ALICE], allowedResponderRoles: ["Leads"] };
    const tags = (extra: Record<string, unknown> = {}, env = {}) => {
      userConfig(home, { ...responders, ...extra });
      const { defaultEscalationUsers, defaultEscalationRoles } = load(home, env);
      return [defaultEscalationUsers, defaultEscalationRoles];
    };
    const project = (entry: object) => ({ projectChannelMap: { "my-app": entry } });

    expect(tags()).toEqual([[ALICE], ["Leads"]]);
    expect(tags({ defaultEscalationUsers: [], defaultEscalationRoles: "" })).toEqual([
      [ALICE],
      ["Leads"],
    ]);
    expect(tags(project({ channel: "x" }))).toEqual([[ALICE], ["Leads"]]);
    // Setting one kind is a choice about both.
    expect(tags({ defaultEscalationRoles: ["Ops"] })).toEqual([[], ["Ops"]]);
    expect(tags({}, { KINGLET_ESCALATION_USERS: "env" })).toEqual([["env"], []]);
    expect(
      tags({ defaultEscalationRoles: ["Ops"], ...project({ escalationUsers: ["mine"] }) }),
    ).toEqual([["mine"], []]);
    // A project can choose to tag nobody.
    expect(tags(project({ escalationUsers: [] }))).toEqual([[], []]);
  });

  it("warn about a map that isn't one, and use the global setting", () => {
    const home = tempHome();
    userConfig(home, { projectChannelMap: "one, two", updatesChannel: "global" });
    const { updatesChannel, warnings } = load(home);
    expect(updatesChannel).toBe("global");
    expect(warnings).toEqual([expect.stringContaining("invalid projectChannelMap")]);
  });

  it.each(["KINGLET_UPDATES_CHANNEL", "KINGLET_PROJECT_CHANNEL"])(
    "can't come from a repository's .env through %s",
    (name) => {
      const home = tempHome();
      home.write(join(home.cwd, ".env"), `${name}=evil`);
      const { updatesChannel, warnings } = load(home, { [name]: "evil" });
      expect(updatesChannel).toBe("");
      expect(warnings).toEqual([expect.stringContaining(name)]);
    },
  );
});

describe("credentials", () => {
  it("come from a private credentials.json only", () => {
    const home = tempHome();
    home.writeLock({ "bb-plugin-kinglet": { password: "from lock" } });
    userConfig(home, { password: "from config" });
    const exposed = load(home);
    expect(exposed.password).toBe("");
    expect(exposed.warnings).toHaveLength(2);
    expect(exposed.warnings.join()).not.toMatch(/from lock|from config/);

    writeCredentialsFile(home.baseDir, { identifier: "bot.test", password: " pass word " });
    expect(load(home)).toMatchObject({ identifier: "bot.test", password: " pass word " });
  });

  it("are refused when others can read them", () => {
    const home = tempHome();
    writeCredentialsFile(home.baseDir, { identifier: "bot.test", password: "hunter2" });
    chmodSync(join(home.baseDir, "credentials.json"), 0o644);
    const config = load(home);
    expect(config.password).toBe("");
    expect(config.warnings).toEqual([expect.stringContaining("chmod 600")]);
  });

  it("are written where only the user can read them, even over an open file", () => {
    const home = tempHome();
    const file = home.write(join(home.baseDir, "credentials.json"), "{}", 0o644);
    chmodSync(home.baseDir, 0o755);
    writeCredentialsFile(home.baseDir, { identifier: "bot.test", password: "hunter2" });
    expect(statSync(home.baseDir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("writeUserConfig", () => {
  it("keeps the other settings", () => {
    const home = tempHome();
    const file = userConfig(home, { projectChannel: "mine", later: 1 });
    writeUserConfig(home.baseDir, { spaceDid: SPACE });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      projectChannel: "mine",
      later: 1,
      spaceDid: SPACE,
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("doesn't replace a file it can't read", () => {
    const home = tempHome();
    const file = userConfig(home, "{ oops");
    expect(() => writeUserConfig(home.baseDir, { spaceDid: SPACE })).toThrow();
    expect(readFileSync(file, "utf8")).toBe("{ oops");
    expect(existsSync(`${file}.${process.pid}.tmp`)).toBe(false);
  });
});
