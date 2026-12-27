import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import { compileRichMessage } from "../core/index.js";
import { configurationMessage, isOmpConfigured, writeUserConfig } from "./config.js";
import { errorMessage } from "./files.js";
import { type OmpRuntime, SCOPE_KEY } from "./runtime.js";
import { SessionStore } from "./session-store.js";

const MENTION_ROLES = "mention.roles";
const USAGE = [
  "/kinglet status: show the connection, who may answer, and open escalations",
  "/kinglet join <invite>: join a Space with the bot account",
  "/kinglet channel <name or reference>: choose where this session posts",
  "/kinglet test [message]: post a test message and check who escalations would notify",
  "/kinglet enable | disable: turn reporting on or off for this session",
];
const SUBCOMMANDS = ["status", "join", "channel", "test", "enable", "disable"];

export function registerCommands(pi: ExtensionAPI, runtime: OmpRuntime, baseDir: string): void {
  pi.registerCommand("kinglet", {
    description: "Check and set up Kinglet's Colibri connection",
    getArgumentCompletions: (prefix) =>
      SUBCOMMANDS.filter((name) => name.startsWith(prefix)).map((name) => ({
        value: name,
        label: name,
      })),
    async handler(args, ctx) {
      if (ctx.agent.kind !== "main") return;
      const [, name = "", rest = ""] = /^\s*(\S*)\s*([\s\S]*)$/.exec(args) ?? [];
      try {
        const lines = await run(runtime, baseDir, ctx, name, rest.trim());
        ctx.ui.notify(lines.join("\n"), "info");
      } catch (error) {
        ctx.ui.notify(errorMessage(error), "error");
      }
    },
  });
}

async function run(
  runtime: OmpRuntime,
  baseDir: string,
  ctx: ExtensionCommandContext,
  name: string,
  argument: string,
): Promise<string[]> {
  switch (name) {
    case "":
    case "status":
      return describeStatus(runtime);
    case "join":
      return join(runtime, baseDir, ctx, argument);
    case "channel":
      return chooseChannel(runtime, argument);
    case "test":
      return sendTest(runtime, argument);
    case "enable":
      await runtime.setReporting(true);
      return [
        isOmpConfigured(runtime.config)
          ? "Kinglet reporting is on for this session."
          : `Kinglet reporting is on, but nothing can be posted yet. ${configurationMessage(runtime.config)}`,
      ];
    case "disable":
      await runtime.setReporting(false);
      return ["Kinglet reporting is off for this session."];
    default:
      return USAGE;
  }
}

function describeStatus(runtime: OmpRuntime): string[] {
  const { config, connection, session, authSlot } = runtime;
  const state = !isOmpConfigured(config)
    ? configurationMessage(config)
    : !runtime.reporting
      ? "Kinglet: reporting is off in this session"
      : connection
        ? `Kinglet: connected as ${connection.client.did}`
        : `Kinglet: not connected${runtime.lastError ? `: ${runtime.lastError}` : " yet"}`;
  const open = session?.coordinator.listOpenEscalations() ?? [];
  const latest = session?.coordinator.getLatestAnchorForScope(SCOPE_KEY);
  const mayAnswer = [
    `${config.allowedResponders.length} accounts`,
    `${config.allowedResponderRoles.length} roles`,
  ].join(", ");
  const nobody = config.allowedResponders.length + config.allowedResponderRoles.length === 0;
  return [
    state,
    `Space: ${config.spaceDid || "none"}`,
    `Project channel: ${runtime.projectChannel}${latest ? ` (last post in #${latest.channelName})` : ""}`,
    `Escalations: ${config.escalationsChannel}`,
    `Sign-in: ${
      authSlot ? (authSlot.index === null ? "in memory only" : `slot ${authSlot.index}`) : "none"
    }`,
    `Session state: ${session?.persistent ? "saved" : "in memory only"}`,
    `May answer: ${nobody ? "nobody, so replies are ignored" : mayAnswer}`,
    `Open escalations: ${open.length}`,
    ...open.map(({ escalationRkey, kind }) => `  ${escalationRkey}  ${kind}`),
    ...config.warnings.map((warning) => `Warning: ${warning}`),
  ];
}

/** Works before a Space is set, which is when joining one is needed. */
async function join(
  runtime: OmpRuntime,
  baseDir: string,
  ctx: ExtensionCommandContext,
  invite: string,
): Promise<string[]> {
  if (!invite) throw new Error("Usage: /kinglet join <invite>");
  const { config, connection } = runtime;
  if (!config.identifier || !config.password) throw new Error(configurationMessage(config));

  const client =
    connection?.client ?? (await runtime.signIn({}, SessionStore.inMemory("joining")));
  let joined: Awaited<ReturnType<typeof client.joinSpace>>;
  try {
    joined = await client.joinSpace(invite);
  } finally {
    if (!connection) client.close();
  }

  const { spaceDid, status } = joined;
  const lines = [
    status === "joined"
      ? `Joined ${spaceDid} (status: joined).`
      : `Asked to join ${spaceDid} (status: pending). Someone in the Space has to let the bot in.`,
  ];
  if (config.spaceDid === "") {
    writeUserConfig(baseDir, { spaceDid });
    lines.push("Saved it as spaceDid in config.json.");
  } else if (config.spaceDid !== spaceDid) {
    lines.push(`This session posts in ${config.spaceDid}. Change spaceDid to post there instead.`);
    return lines;
  }
  // Everything that failed or was cached before the bot was a member is outdated.
  if (status === "joined") await runtime.restart(ctx);
  return lines;
}

async function chooseChannel(runtime: OmpRuntime, nameOrRef: string): Promise<string[]> {
  if (!nameOrRef) return [`This session posts in ${runtime.projectChannel}.`];
  const { directory } = await runtime.ready();
  const channel = await directory.resolveChannel(nameOrRef);
  if (!channel) throw new Error(`Channel "${nameOrRef}" doesn't exist or isn't visible to the bot.`);
  runtime.setChannel(channel.ref);
  return [`This session now posts in #${channel.name}.`];
}

async function sendTest(runtime: OmpRuntime, message: string): Promise<string[]> {
  const { client, coordinator, directory } = await runtime.ready();
  const { escalationsChannel, defaultEscalationUsers, defaultEscalationRoles } = runtime.config;
  const channel = await directory.resolveChannel(escalationsChannel);
  if (!channel) throw new Error(`The escalations channel "${escalationsChannel}" doesn't exist.`);

  const text = message || "Test message from Kinglet in OMP. The Colibri connection works.";
  const rkey = await coordinator.sendDirect(channel.ref, compileRichMessage([text]));
  const { warnings } = await directory.resolveMentionTargets({
    users: defaultEscalationUsers,
    roles: defaultEscalationRoles,
    escalationsChannelCanMentionRoles: await client.canInChannel(channel.ref, MENTION_ROLES),
  });
  return [
    `Posted ${rkey} in #${channel.name}.`,
    ...warnings.map((warning) => `Warning: ${warning}`),
  ];
}
