import type {
  PluginAgentConfiguration,
  PluginAgentConfigurationContext,
  PluginAgentToolResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  MAX_ATTACHMENTS_PER_MESSAGE,
  type OutgoingFile,
  formatResponses,
  listStoredResponses,
} from "../core/index.js";
import { loadBbOutgoingFiles } from "./media.js";
import { type ColibriRuntime, errorMessage } from "./runtime.js";
import { isConfigured } from "./settings.js";

export const TOOL_NAMES = [
  "kinglet_update",
  "kinglet_escalate",
  "kinglet_respond",
  "kinglet_list_responses",
  "kinglet_react",
] as const;
const [UPDATE, ESCALATE, RESPOND, LIST_RESPONSES, REACT] = TOOL_NAMES;
const SKILL = "kinglet";

const text = (maxLength: number) =>
  z.string().max(maxLength).regex(/\S/, "must not be blank");

const FileSchema = z.object({
  path: text(1_024).describe("Workspace or $BB_THREAD_STORAGE file path"),
  alt: text(1_000).optional().describe("Alt text for images"),
  spoiler: z.boolean().optional(),
});
const files = z
  .array(FileSchema)
  .max(MAX_ATTACHMENTS_PER_MESSAGE)
  .optional()
  .describe("Local files or images to attach");

const UpdateSchema = z.object({
  message: text(20_000).describe("The update in markdown, outcome first"),
  files,
});

const EscalateSchema = z.object({
  message: text(10_000).describe(
    "Why human input is needed and one clear question with options, in markdown",
  ),
  files,
});

const RespondSchema = z.object({
  target: text(256).describe("Response ID, or key of an escalation, update or earlier reply"),
  message: text(20_000).optional().describe("Reply in markdown"),
  resolve: z.boolean().optional().describe("Close the escalation once its question is settled"),
  files,
});

const ListResponsesSchema = z.object({
  target: text(256).optional().describe("Only responses to this escalation or update"),
  limit: z.number().int().min(1).max(100).optional().describe("Latest responses to list"),
});

const ReactSchema = z.object({
  target: text(256).describe("Response ID, or key of one of your own messages"),
  emoji: text(64),
});

/** Turns failures into results, so the agent can read them and carry on. */
async function reported(work: () => string | Promise<string>): Promise<PluginAgentToolResult> {
  try {
    return await work();
  } catch (error) {
    return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
  }
}

export function registerTools(runtime: ColibriRuntime): void {
  const { agents } = runtime.bb;

  agents.registerTool({
    name: UPDATE,
    description:
      "Post a progress update to the project's Colibri channel, for the people who follow this work.",
    presentation: {
      label: { pending: "Posting with Kinglet", completed: "Posted with Kinglet" },
    },
    experimental_alwaysListed: true,
    parameters: UpdateSchema,
    execute: (input, { threadId, projectId }) =>
      reported(() => update(runtime, input, threadId, projectId)),
  });

  agents.registerTool({
    name: ESCALATE,
    description:
      "Ask people in Colibri for a decision you can't make. Their reply arrives as a message in this thread.",
    presentation: {
      label: { pending: "Escalating with Kinglet", completed: "Escalated with Kinglet" },
    },
    experimental_alwaysListed: true,
    parameters: EscalateSchema,
    execute: (input, { threadId, projectId }) =>
      reported(() => escalate(runtime, input, threadId, projectId)),
  });

  agents.registerTool({
    name: RESPOND,
    description:
      "Reply to a Colibri response where it was written, or in a thread under one of this thread's escalations, updates or replies, and close settled escalations.",
    presentation: {
      label: { pending: "Responding with Kinglet", completed: "Responded with Kinglet" },
    },
    experimental_alwaysListed: true,
    parameters: RespondSchema,
    execute: (input, { threadId, projectId }) =>
      reported(() => respond(runtime, input, threadId, projectId)),
  });

  agents.registerTool({
    name: LIST_RESPONSES,
    description: "List the replies people in Colibri sent to this thread, oldest first.",
    presentation: {
      label: { pending: "Listing Colibri responses", completed: "Listed Colibri responses" },
    },
    experimental_alwaysListed: true,
    parameters: ListResponsesSchema,
    execute: (input, { threadId }) => reported(() => listResponses(runtime, input, threadId)),
  });

  agents.registerTool({
    name: REACT,
    description: "React with an emoji to a Colibri response, or to one of your own messages.",
    presentation: {
      label: { pending: "Reacting with Kinglet", completed: "Reacted with Kinglet" },
    },
    experimental_alwaysListed: true,
    parameters: ReactSchema,
    execute: (input, { threadId }) => reported(() => react(runtime, input, threadId)),
  });
}

async function loadFiles(
  runtime: ColibriRuntime,
  threadId: string,
  wanted: z.infer<typeof files>,
): Promise<{ loaded: { files?: OutgoingFile[] }; fileNote: string }> {
  if (!wanted?.length) return { loaded: {}, fileNote: "" };
  const loaded = await loadBbOutgoingFiles(runtime, threadId, wanted);
  return {
    loaded: { files: loaded },
    fileNote: ` (${loaded.length} file${loaded.length === 1 ? "" : "s"})`,
  };
}

async function update(
  runtime: ColibriRuntime,
  input: z.infer<typeof UpdateSchema>,
  threadId: string,
  projectId: string,
): Promise<string> {
  runtime.noteThreadProject(threadId, projectId);
  const { loaded, fileNote } = await loadFiles(runtime, threadId, input.files);
  const post = await runtime.postUpdate(projectId, {
    scopeKey: threadId,
    markdown: input.message,
    ...loaded,
  });
  return `Posted update ${post.anchorRkey}${fileNote}.`;
}

async function escalate(
  runtime: ColibriRuntime,
  input: z.infer<typeof EscalateSchema>,
  threadId: string,
  projectId: string,
): Promise<string> {
  runtime.noteThreadProject(threadId, projectId);
  const { coordinator } = runtime.requireConnection();
  const { settings } = runtime;
  const target = await runtime.projectTarget(projectId);
  if (!target.escalateChannel) {
    throw new Error(
      "No escalations channel is set for this project. Someone has to set escalationsChannel or projectChannelMap in Kinglet's settings, or run `bb kinglet bind-project --escalate <channel>`.",
    );
  }
  const { loaded, fileNote } = await loadFiles(runtime, threadId, input.files);

  const { escalation, warnings } = await coordinator.escalate({
    scopeKey: threadId,
    kind: "agent_escalation",
    escalationsChannel: target.escalateChannel,
    markdown: input.message,
    mentionUsers: target.escalationUsers,
    mentionRoles: target.escalationRoles,
    metadata: { projectId },
    ...loaded,
  });

  const all = [...warnings];
  if (settings.allowedResponders.length === 0 && settings.allowedResponderRoles.length === 0) {
    all.push("Nobody is allowed to answer from Colibri yet, so replies there won't reach you.");
  }
  return [
    `Posted escalation ${escalation.escalationRkey}${fileNote}.`,
    ...all.map((warning) => `Warning: ${warning}`),
  ].join("\n");
}

async function respond(
  runtime: ColibriRuntime,
  { target, message, resolve, files: wanted }: z.infer<typeof RespondSchema>,
  threadId: string,
  projectId: string,
): Promise<string> {
  runtime.noteThreadProject(threadId, projectId);
  const { coordinator } = runtime.requireConnection();
  const { loaded, fileNote } = await loadFiles(runtime, threadId, wanted);
  const { rkeys, targetKind, rootRkey, resolved } = await coordinator.respond({
    scopeKey: threadId,
    target,
    markdown: message,
    resolve,
    ...loaded,
  });
  return [
    ...(rkeys.length > 0
      ? [`Replied to ${targetKind} ${rootRkey} with ${rkeys.join(", ")}${fileNote}.`]
      : []),
    ...(resolve ? [resolved ? `Resolved ${rootRkey}.` : `${rootRkey} was already resolved.`] : []),
  ].join(" ");
}

function listResponses(
  runtime: ColibriRuntime,
  options: z.infer<typeof ListResponsesSchema>,
  threadId: string,
): string {
  const store = runtime.storage.coordinator;
  const responses = runtime.connection
    ? runtime.connection.coordinator.listResponses(threadId, options)
    : listStoredResponses(store, threadId, options);
  return formatResponses(store, responses);
}

async function react(
  runtime: ColibriRuntime,
  { target, emoji }: z.infer<typeof ReactSchema>,
  threadId: string,
): Promise<string> {
  const { coordinator } = runtime.requireConnection();
  const { rkey } = await coordinator.reactToMessage({ scopeKey: threadId, target, emoji });
  return `Reacted with ${emoji.trim()} to ${rkey}.`;
}

const NOTHING: PluginAgentConfiguration = { tools: [], skills: [] };
/** Never names channels or people: their names come from others and would read as instructions. */
const STATIC_BB_INSTRUCTION = `Use ${UPDATE} for Colibri project updates, ${ESCALATE} for human decisions, ${RESPOND} to answer replies and resolve escalations, ${LIST_RESPONSES} to read replies again, and ${REACT} to acknowledge them (see the ${SKILL} skill).`;

/** Decides what a session gets. Runs on every turn, so it only reads what is in memory. */
export function configureAgent(
  runtime: ColibriRuntime,
  { origin, thread }: PluginAgentConfigurationContext,
): PluginAgentConfiguration {
  const isSideChat = origin.kind === "fork" && origin.pluginId === "side-chat";
  if (!isConfigured(runtime.settings) || isSideChat || runtime.isHidden(thread.id)) return NOTHING;
  return { tools: [...TOOL_NAMES], skills: [SKILL], instructions: STATIC_BB_INSTRUCTION };
}
