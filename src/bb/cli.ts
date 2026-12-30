import {
  type PluginCliRegistration,
  type PluginCliResult,
  PluginCliError,
  cliCommand,
  defineCli,
} from "@get-bb/plugin-sdk";
import { type ColibriClientLike, compileRichMessage } from "../core/index.js";
import { type ProjectTarget, entryTags, globalTags, resolveProjectTarget } from "./projects.js";
import { type ColibriRuntime, type Connection, type RuntimeDeps, errorMessage } from "./runtime.js";
import { missingSettings, splitList } from "./settings.js";
import type { ProjectBinding } from "./storage.js";

const MENTION_ROLES = "mention.roles";
const JSON_OPTION = {
  json: { type: "boolean", description: "Print machine-readable JSON" },
} as const;

const printed = (lines: readonly string[]): PluginCliResult => ({
  exitCode: 0,
  stdout: `${lines.join("\n")}\n`,
});

const printedJson = (value: unknown): PluginCliResult => ({
  exitCode: 0,
  stdout: `${JSON.stringify(value, null, 2)}\n`,
});

export function createCli(runtime: ColibriRuntime, deps: RuntimeDeps): PluginCliRegistration {
  const connected = (): Connection => {
    try {
      return runtime.requireConnection();
    } catch (error) {
      throw new PluginCliError(errorMessage(error), {
        code: "not_connected",
        hint: "Run `bb kinglet status` to see what is missing.",
      });
    }
  };

  return defineCli({
    name: "kinglet",
    summary: "Check and set up Kinglet's Colibri connection",
    commands: {
      status: cliCommand({
        summary: "Show the connection, who may answer, and open escalations",
        options: JSON_OPTION,
        run: ({ options }) => {
          const status = readStatus(runtime);
          return options.json ? printedJson(status) : printed(describeStatus(status));
        },
      }),

      join: cliCommand({
        summary: "Join a Space with the bot account",
        positionals: [
          { name: "invite", description: "Invite code or invite link", required: true },
        ],
        run: ({ positionals }) => join(runtime, deps, positionals.invite),
      }),

      channels: cliCommand({
        summary: "List the Space's channels that the bot can see",
        options: JSON_OPTION,
        async run({ options }) {
          const { client, directory } = connected();
          const channels = (await client.listChannels(directory.spaceDid)).map(
            ({ name, space, type, category }) => ({
              name,
              ref: space,
              type,
              category: category ?? null,
            }),
          );
          if (options.json) return printedJson({ channels });
          if (channels.length === 0) return printed(["The bot can't see any channels."]);
          return printed(channels.map(({ name, ref }) => `#${name}  ${ref}`));
        },
      }),

      "bind-project": cliCommand({
        summary: "Choose the channels a project posts and escalates in",
        positionals: [{ name: "channel", description: "Same as --update", required: false }],
        options: {
          update: {
            type: "string",
            placeholder: "channel",
            description: "Channel name or at:space/... reference for updates",
          },
          escalate: {
            type: "string",
            placeholder: "channel",
            description: "Channel name or at:space/... reference for escalations",
          },
          project: {
            type: "string",
            description: "Project ID. Defaults to the current project",
          },
          users: {
            type: "string",
            placeholder: "csv",
            description: "Handles or DIDs to tag in escalations. Kept as they are when left out",
          },
          roles: {
            type: "string",
            placeholder: "csv",
            description: "Role names to tag in escalations. Kept as they are when left out",
          },
        },
        async run({ positionals, options }, { projectId: currentProject }) {
          const projectId = options.project ?? currentProject;
          if (!projectId) {
            throw new PluginCliError("no project given", {
              code: "missing_project",
              hint: "Add `--project <id>`. `bb project list` shows the IDs.",
            });
          }
          if (positionals.channel !== undefined && options.update !== undefined) {
            throw new PluginCliError("the updates channel is given twice", {
              code: "conflicting_channels",
              hint: "Use either the positional channel or `--update <channel>`.",
            });
          }
          const { escalate, users, roles } = options;
          const changes = { update: positionals.channel ?? options.update, escalate, users, roles };
          if (Object.values(changes).every((change) => change === undefined)) {
            throw new PluginCliError("nothing to change", {
              code: "missing_change",
              hint: "Give a channel, `--update`, `--escalate`, `--users` or `--roles`.",
            });
          }
          return bindProject(runtime, deps, connected(), projectId, changes);
        },
      }),

      test: cliCommand({
        summary: "Post a test message and check who escalations would notify",
        options: {
          channel: {
            type: "string",
            description: "Channel name or reference. Defaults to the global escalations channel, then the updates one",
          },
          message: { type: "string", description: "Text to post instead of the default" },
        },
        run: ({ options }) => sendTest(runtime, connected(), options),
      }),
    },
  });
}

type Status = ReturnType<typeof readStatus>;

function readStatus(runtime: ColibriRuntime) {
  const { settings, connection, storage } = runtime;
  return {
    configured: missingSettings(settings).length === 0,
    missingSettings: missingSettings(settings),
    connected: connection !== null,
    lastError: runtime.lastError,
    did: connection?.client.did ?? null,
    spaceDid: settings.spaceDid || null,
    updatesChannel: settings.updatesChannel || null,
    escalationsChannel: settings.escalationsChannel || null,
    warnings: settings.projectChannelMapError ? [settings.projectChannelMapError] : [],
    allowedResponders: settings.allowedResponders,
    allowedResponderRoles: settings.allowedResponderRoles,
    projects: [...runtime.bindings.values()].map((binding) => ({
      projectId: binding.projectId,
      channelName: binding.channelName || null,
      channelRef: binding.channelRef || null,
      escalateChannelName: binding.escalateChannelName || null,
      escalateChannelRef: binding.escalateChannelRef || null,
    })),
    openEscalations: storage.coordinator
      .listOpenEscalations()
      .map(({ escalationRkey, kind, scopeKey, channelName, createdAt }) => ({
        escalationRkey,
        kind,
        threadId: scopeKey,
        channelName,
        createdAt,
      })),
  };
}

function describeStatus(status: Status): string[] {
  const responders = [
    ...status.allowedResponders,
    ...status.allowedResponderRoles.map((role) => `@${role}`),
  ];
  const connection = status.connected
    ? `connected as ${status.did}`
    : status.configured
      ? `not connected${status.lastError ? `: ${status.lastError}` : ""}`
      : `not set up, missing ${status.missingSettings.join(", ")}`;
  return [
    `Kinglet: ${connection}`,
    `Space: ${status.spaceDid ?? "none"}`,
    `Updates: ${shownChannel(status.updatesChannel)}`,
    `Escalations: ${shownChannel(status.escalationsChannel)}`,
    `May answer: ${responders.join(", ") || "nobody, so replies are ignored"}`,
    ...status.projects.map(
      ({ projectId, channelName, escalateChannelName }) =>
        `Project ${projectId}: updates ${shownChannel(channelName, "not bound")}, escalations ${shownChannel(escalateChannelName, "not bound")}`,
    ),
    `Open escalations: ${status.openEscalations.length}`,
    ...status.openEscalations.map(
      ({ escalationRkey, kind, threadId }) => `  ${escalationRkey}  ${kind}  thread ${threadId}`,
    ),
    ...status.warnings.map((warning) => `Warning: ${warning}`),
  ];
}

const shownChannel = (
  channel: string | null,
  otherwise = "none, except for projects with their own",
): string => (!channel ? otherwise : channel.startsWith("at:") ? channel : `#${channel}`);

/** Works before a Space is set, which is when joining one is needed. */
async function join(
  runtime: ColibriRuntime,
  deps: RuntimeDeps,
  invite: string,
): Promise<PluginCliResult> {
  const { settings } = runtime;
  let temporary: ColibriClientLike | undefined;
  let client = runtime.connection?.client;
  if (!client) {
    const { identifier, password, appViewUrl } = settings;
    if (!identifier || !password) {
      throw new PluginCliError("the bot account isn't set up", {
        code: "not_configured",
        hint: "Set identifier and password in the plugin's settings first.",
      });
    }
    temporary = await deps.connect({
      identifier,
      password,
      // Nobody handles messages here, so the ones it receives still have to come again.
      store: runtime.storage.sdkStore({ holdCursors: () => true }),
      ...(appViewUrl ? { appView: appViewUrl } : {}),
    });
    client = temporary;
  }

  let joined: Awaited<ReturnType<ColibriClientLike["joinSpace"]>>;
  try {
    joined = await client.joinSpace(invite);
  } finally {
    temporary?.close();
  }

  const { spaceDid, status } = joined;
  // Everything that failed or was cached before the bot was a member is outdated.
  if (status === "joined" && spaceDid === settings.spaceDid) runtime.restart();
  return printed([
    status === "joined"
      ? `Joined ${spaceDid}.`
      : `Asked to join ${spaceDid}. Someone in the Space has to let the bot in.`,
    ...(spaceDid === settings.spaceDid
      ? []
      : [
          `To post there, run: bb plugin config ${runtime.bb.pluginId} set spaceDid ${spaceDid}`,
        ]),
  ]);
}

interface BindingChanges {
  update: string | undefined;
  escalate: string | undefined;
  users: string | undefined;
  roles: string | undefined;
}

/** Changes a project's binding. Whatever isn't mentioned stays as it is. */
async function bindProject(
  runtime: ColibriRuntime,
  deps: RuntimeDeps,
  connection: Connection,
  projectId: string,
  changes: BindingChanges,
): Promise<PluginCliResult> {
  const project = await runtime.projectRef(projectId);
  if (project.name === null) {
    throw new PluginCliError(`no project ${projectId}`, {
      code: "project_not_found",
      hint: "`bb project list` shows the IDs.",
    });
  }
  const find = async (channel: string | undefined) =>
    channel === undefined ? undefined : resolveChannel(connection.directory, channel);
  const update = await find(changes.update);
  const escalate = await find(changes.escalate);

  const current = runtime.bindings.get(projectId);
  const binding: ProjectBinding = {
    projectId,
    channelRef: update?.ref ?? current?.channelRef ?? "",
    channelName: update?.name ?? current?.channelName ?? "",
    escalateChannelRef: escalate?.ref ?? current?.escalateChannelRef ?? null,
    escalateChannelName: escalate?.name ?? current?.escalateChannelName ?? null,
    escalationUsers: splitCsv(changes.users) ?? current?.escalationUsers ?? [],
    escalationRoles: splitCsv(changes.roles) ?? current?.escalationRoles ?? [],
    updatedAt: deps.now(),
  };
  runtime.bindProject(binding);

  const target = resolveProjectTarget(project, runtime.settings, runtime.bindings);
  const overridden = (what: string, channel: string | null) =>
    `The projectChannelMap setting sends this project's ${what} to ${channel}, and it wins.`;
  const warnings = [
    ...(binding.channelRef && target.updateSource === "setting"
      ? [overridden("updates", target.updateChannel)]
      : []),
    ...(binding.escalateChannelRef && target.escalateSource === "setting"
      ? [overridden("escalations", target.escalateChannel)]
      : []),
    ...(target.escalateChannel
      ? await mentionWarnings(connection, [target])
      : ["No escalations channel is set for this project, so it can't escalate."]),
  ];
  return printed([
    ...(update ? [`${project.name} now posts in #${update.name}.`] : []),
    ...(escalate ? [`${project.name} now escalates in #${escalate.name}.`] : []),
    ...(update || escalate ? [] : [`Changed who ${project.name}'s escalations tag.`]),
    ...warnings.map((warning) => `Warning: ${warning}`),
  ]);
}

async function sendTest(
  runtime: ColibriRuntime,
  connection: Connection,
  options: { channel: string | undefined; message: string | undefined },
): Promise<PluginCliResult> {
  const { settings } = runtime;
  const wanted = options.channel ?? (settings.escalationsChannel || settings.updatesChannel);
  if (!wanted) {
    throw new PluginCliError("no channel to post in", {
      code: "missing_channel",
      hint: "Add `--channel <channel>`, or set escalationsChannel or updatesChannel.",
    });
  }
  const channel = await resolveChannel(connection.directory, wanted);
  const text =
    options.message?.trim() || "Test message from Kinglet in BB. The Colibri connection works.";
  const rkey = await connection.coordinator.sendDirect(channel.ref, compileRichMessage([text]));

  const warnings = await mentionWarnings(connection, await escalationTargets(runtime));
  return printed([
    `Posted ${rkey} in #${channel.name}.`,
    ...warnings.map((warning) => `Warning: ${warning}`),
  ]);
}

type EscalationTarget = Pick<
  ProjectTarget,
  "escalateChannel" | "escalationUsers" | "escalationRoles"
>;

/** Everywhere escalations can go with the current settings and bindings, and whom they tag. */
async function escalationTargets(runtime: ColibriRuntime): Promise<EscalationTarget[]> {
  const { settings, bindings } = runtime;
  const global: EscalationTarget = {
    escalateChannel: settings.escalationsChannel || null,
    ...globalTags(settings),
  };
  return [
    global,
    ...[...settings.projectChannelMap.values()].map((entry) => ({
      escalateChannel: entry.escalateChannel ?? global.escalateChannel,
      ...(entryTags(entry) ?? globalTags(settings)),
    })),
    ...(await Promise.all([...bindings.keys()].map((id) => runtime.projectTarget(id)))),
  ];
}

async function resolveChannel(directory: Connection["directory"], nameOrRef: string) {
  const channel = await directory.resolveChannel(nameOrRef);
  if (channel) return channel;
  throw new PluginCliError(`channel "${nameOrRef}" doesn't exist or isn't visible to the bot`, {
    code: "channel_not_found",
    hint: "`bb kinglet channels` lists the channels.",
  });
}

/** Whom escalations would fail to notify, and why. */
async function mentionWarnings(
  { client, directory }: Pick<Connection, "client" | "directory">,
  targets: readonly EscalationTarget[],
): Promise<string[]> {
  const byChannel = new Map<string, { users: Set<string>; roles: Set<string> }>();
  for (const { escalateChannel, escalationUsers, escalationRoles } of targets) {
    if (!escalateChannel) continue;
    const people = byChannel.get(escalateChannel) ?? { users: new Set(), roles: new Set() };
    for (const user of escalationUsers) people.users.add(user);
    for (const role of escalationRoles) people.roles.add(role);
    byChannel.set(escalateChannel, people);
  }

  const warnings = new Set<string>();
  for (const [nameOrRef, people] of byChannel) {
    // One unusable channel shouldn't hide what is wrong with the others.
    const channel = await directory.resolveChannel(nameOrRef).catch((error: unknown) => {
      warnings.add(`The escalations channel "${nameOrRef}" can't be used: ${errorMessage(error)}.`);
      return undefined;
    });
    if (channel === undefined) continue;
    if (channel === null) warnings.add(`The escalations channel "${nameOrRef}" doesn't exist.`);
    const found = await directory.resolveMentionTargets({
      users: [...people.users],
      roles: [...people.roles],
      escalationsChannelCanMentionRoles:
        channel !== null && (await client.canInChannel(channel.ref, MENTION_ROLES)),
    });
    for (const warning of found.warnings) {
      warnings.add(byChannel.size > 1 ? `In #${channel?.name ?? nameOrRef}: ${warning}` : warning);
    }
  }
  return [...warnings];
}

const splitCsv = (value: string | undefined): string[] | undefined =>
  value === undefined ? undefined : splitList(value);
