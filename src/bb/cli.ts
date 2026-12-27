import {
  type PluginCliRegistration,
  type PluginCliResult,
  PluginCliError,
  cliCommand,
  defineCli,
} from "@get-bb/plugin-sdk";
import { type ColibriClientLike, compileRichMessage } from "../core/index.js";
import { resolveProjectTarget } from "./projects.js";
import { type ColibriRuntime, type Connection, type RuntimeDeps, errorMessage } from "./runtime.js";
import { missingSettings, splitList } from "./settings.js";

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
        summary: "Choose the channel a project posts in",
        positionals: [
          { name: "channel", description: "Channel name or at:space/... reference", required: true },
        ],
        options: {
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
          return bindProject(runtime, deps, connected(), positionals.channel, projectId, options);
        },
      }),

      test: cliCommand({
        summary: "Post a test message and check who escalations would notify",
        options: {
          channel: {
            type: "string",
            description: "Channel name or reference. Defaults to the escalations channel",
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
    escalationsChannel: settings.escalationsChannel,
    allowedResponders: settings.allowedResponders,
    allowedResponderRoles: settings.allowedResponderRoles,
    projects: [...runtime.bindings.values()].map(({ projectId, channelName, channelRef }) => ({
      projectId,
      channelName,
      channelRef,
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
    `Escalations: #${status.escalationsChannel.replace(/^#/, "")}`,
    `May answer: ${responders.join(", ") || "nobody, so replies are ignored"}`,
    ...status.projects.map(
      ({ projectId, channelName }) => `Project ${projectId}: #${channelName}`,
    ),
    `Open escalations: ${status.openEscalations.length}`,
    ...status.openEscalations.map(
      ({ escalationRkey, kind, threadId }) => `  ${escalationRkey}  ${kind}  thread ${threadId}`,
    ),
  ];
}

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

async function bindProject(
  runtime: ColibriRuntime,
  deps: RuntimeDeps,
  { client, directory }: Connection,
  channel: string,
  projectId: string,
  people: { users: string | undefined; roles: string | undefined },
): Promise<PluginCliResult> {
  const project = await runtime.projectRef(projectId);
  if (project.name === null) {
    throw new PluginCliError(`no project ${projectId}`, {
      code: "project_not_found",
      hint: "`bb project list` shows the IDs.",
    });
  }
  const found = await resolveChannel(directory, channel);

  const current = runtime.bindings.get(projectId);
  const escalationUsers = splitCsv(people.users) ?? current?.escalationUsers ?? [];
  const escalationRoles = splitCsv(people.roles) ?? current?.escalationRoles ?? [];
  runtime.bindProject({
    projectId,
    channelRef: found.ref,
    channelName: found.name,
    escalationUsers,
    escalationRoles,
    updatedAt: deps.now(),
  });

  const target = resolveProjectTarget(project, runtime.settings, runtime.bindings);
  const warnings = await mentionWarnings(
    runtime,
    { client, directory },
    escalationUsers,
    escalationRoles,
  );
  if (target.source === "setting") {
    warnings.unshift(
      `The projectChannelMap setting sends this project to ${target.channel}, and it wins.`,
    );
  }
  return printed([
    `${project.name} now posts in #${found.name}.`,
    ...warnings.map((warning) => `Warning: ${warning}`),
  ]);
}

async function sendTest(
  runtime: ColibriRuntime,
  connection: Connection,
  options: { channel: string | undefined; message: string | undefined },
): Promise<PluginCliResult> {
  const { settings, bindings } = runtime;
  const channel = await resolveChannel(
    connection.directory,
    options.channel ?? settings.escalationsChannel,
  );
  const text =
    options.message?.trim() || "Test message from Kinglet in BB. The Colibri connection works.";
  const rkey = await connection.coordinator.sendDirect(channel.ref, compileRichMessage([text]));

  const entries = [...settings.projectChannelMap.values(), ...bindings.values()];
  const warnings = await mentionWarnings(
    runtime,
    connection,
    [...settings.defaultEscalationUsers, ...entries.flatMap((e) => e.escalationUsers ?? [])],
    [...settings.defaultEscalationRoles, ...entries.flatMap((e) => e.escalationRoles ?? [])],
  );
  return printed([
    `Posted ${rkey} in #${channel.name}.`,
    ...warnings.map((warning) => `Warning: ${warning}`),
  ]);
}

async function resolveChannel(directory: Connection["directory"], nameOrRef: string) {
  const channel = await directory.resolveChannel(nameOrRef);
  if (channel) return channel;
  throw new PluginCliError(`channel "${nameOrRef}" doesn't exist or isn't visible to the bot`, {
    code: "channel_not_found",
    hint: "`bb kinglet channels` lists the channels.",
  });
}

/** Who an escalation would fail to notify, and why. */
async function mentionWarnings(
  { settings }: ColibriRuntime,
  { client, directory }: Pick<Connection, "client" | "directory">,
  users: readonly string[],
  roles: readonly string[],
): Promise<string[]> {
  const channel = await directory.resolveChannel(settings.escalationsChannel);
  const { warnings } = await directory.resolveMentionTargets({
    users: [...new Set(users)],
    roles: [...new Set(roles)],
    escalationsChannelCanMentionRoles:
      channel !== null && (await client.canInChannel(channel.ref, MENTION_ROLES)),
  });
  if (!channel) {
    warnings.unshift(`The escalations channel "${settings.escalationsChannel}" doesn't exist.`);
  }
  return warnings;
}

const splitCsv = (value: string | undefined): string[] | undefined =>
  value === undefined ? undefined : splitList(value);
