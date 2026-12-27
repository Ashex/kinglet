import type {
  PluginAgentConfiguration,
  PluginAgentConfigurationContext,
  PluginAgentToolResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { EscalationSeverity, RichPart } from "../core/index.js";
import { resolveProjectTarget } from "./projects.js";
import { type ColibriRuntime, errorMessage } from "./runtime.js";
import { isConfigured } from "./settings.js";

export const TOOL_NAMES = [
  "kinglet_post_status",
  "kinglet_escalate",
  "kinglet_resolve_escalation",
] as const;
const SKILL = "kinglet";
const SEVERITIES = ["info", "warning", "critical"] as const satisfies readonly EscalationSeverity[];

const text = (maxLength: number) =>
  z.string().max(maxLength).regex(/\S/, "must not be blank");

const PostStatusSchema = z.object({
  summary: text(2_000).describe("The outcome, in one or two sentences of markdown"),
  details: text(20_000)
    .optional()
    .describe("Supporting markdown. Goes into the thread under the update"),
  phase: text(80).optional().describe("Short name of the phase of work, such as Tests"),
  followUp: z
    .boolean()
    .optional()
    .describe("Post into the thread of your latest update instead of the channel"),
  followUpTo: text(64).optional().describe("Post into the thread of the update with this key"),
  threadTitle: text(128).optional().describe("Title for the thread, if this post opens one"),
  channel: text(512).optional().describe("Channel to use instead of the project's"),
});

const EscalateSchema = z.object({
  reason: text(6_000).describe("Why you can't continue without a person, in markdown"),
  question: text(4_000)
    .optional()
    .describe("One question that can be answered in a sentence, with options and your pick"),
  severity: z.enum(SEVERITIES).optional().describe("Defaults to warning"),
  tagUsers: z
    .array(text(256))
    .max(20)
    .optional()
    .describe("Handles or DIDs to tag instead of the default people"),
  tagRoles: z
    .array(text(256))
    .max(20)
    .optional()
    .describe("Role names to tag instead of the default roles"),
  channel: text(512).optional().describe("Channel to use instead of the escalations channel"),
});

const ResolveSchema = z.object({
  escalationRkey: text(64).describe("The key that kinglet_escalate returned"),
  note: text(4_000).optional().describe("How it was settled, in markdown"),
});

/** Turns failures into results, so the agent can read them and carry on. */
async function reported(work: () => Promise<string>): Promise<PluginAgentToolResult> {
  try {
    return await work();
  } catch (error) {
    return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
  }
}

export function registerTools(runtime: ColibriRuntime): void {
  const { agents } = runtime.bb;

  agents.registerTool({
    name: "kinglet_post_status",
    description:
      "Post a progress update to the project's Colibri channel, for the people who follow this work.",
    presentation: {
      label: { pending: "Posting with Kinglet", completed: "Posted with Kinglet" },
    },
    experimental_alwaysListed: true,
    parameters: PostStatusSchema,
    execute: (input, { threadId, projectId }) =>
      reported(() => postStatus(runtime, input, threadId, projectId)),
  });

  agents.registerTool({
    name: "kinglet_escalate",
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
    name: "kinglet_resolve_escalation",
    description: "Close one of this thread's Colibri escalations once its question is settled.",
    presentation: {
      label: { pending: "Resolving escalation", completed: "Resolved escalation" },
    },
    experimental_alwaysListed: true,
    parameters: ResolveSchema,
    execute: (input, { threadId }) => reported(() => resolve(runtime, input, threadId)),
  });
}

async function postStatus(
  runtime: ColibriRuntime,
  input: z.infer<typeof PostStatusSchema>,
  threadId: string,
  projectId: string,
): Promise<string> {
  const { summary, details, phase, followUp, followUpTo, threadTitle, channel } = input;
  const header: RichPart[] = phase ? ["**", { kind: "text", label: phase.trim() }, "**"] : [];
  const isFollowUp = followUp || followUpTo !== undefined;

  const post = await runtime.postStatus(projectId, {
    scopeKey: threadId,
    markdown: isFollowUp && details ? `${summary}\n\n${details}` : summary,
    ...(header.length > 0 ? { header } : {}),
    ...(followUp ? { followUp } : {}),
    ...(followUpTo ? { followUpTo } : {}),
    ...(threadTitle ? { threadTitle } : {}),
    ...(channel ? { channel } : {}),
  });

  const lines = [
    post.kind === "follow_up"
      ? `Posted in the thread of update ${post.anchorRkey}.`
      : `Posted update ${post.anchorRkey}.`,
  ];
  if (details && !isFollowUp) {
    try {
      await runtime.postStatus(projectId, {
        scopeKey: threadId,
        markdown: details,
        followUpTo: post.anchorRkey,
        ...(threadTitle ? { threadTitle } : {}),
      });
      lines.push("The details are in its thread.");
    } catch (error) {
      // An error result would make the agent post the summary a second time.
      lines.push(
        `The details could not be posted: ${errorMessage(error)}. Post only them again, with followUpTo.`,
      );
    }
  }
  return lines.join(" ");
}

async function escalate(
  runtime: ColibriRuntime,
  input: z.infer<typeof EscalateSchema>,
  threadId: string,
  projectId: string,
): Promise<string> {
  const { coordinator } = runtime.requireConnection();
  const { settings } = runtime;
  const target = await runtime.projectTarget(projectId);
  const projectWarnings: string[] = [];
  const project = await runtime.ensureChannel(target.channel).catch((error: unknown) => {
    projectWarnings.push(`The project channel was not linked: ${errorMessage(error)}.`);
    return null;
  });

  const { escalation, warnings } = await coordinator.escalate({
    scopeKey: threadId,
    kind: "agent_escalation",
    escalationsChannel: input.channel ?? settings.escalationsChannel,
    severity: input.severity ?? "warning",
    reason: input.reason,
    mentionUsers: input.tagUsers ?? target.escalationUsers,
    mentionRoles: input.tagRoles ?? target.escalationRoles,
    threadUrl: runtime.threadUrl(threadId),
    metadata: { projectId },
    ...(input.question ? { question: input.question } : {}),
    ...(project ? { projectChannel: project.ref } : {}),
  });

  const all = [...projectWarnings, ...warnings];
  if (settings.allowedResponders.length === 0 && settings.allowedResponderRoles.length === 0) {
    all.push("Nobody is allowed to answer from Colibri yet, so replies there won't reach you.");
  }
  return [
    `Escalated in #${escalation.channelName}. Escalation key: ${escalation.escalationRkey}`,
    ...all.map((warning) => `Warning: ${warning}`),
  ].join("\n");
}

async function resolve(
  runtime: ColibriRuntime,
  { escalationRkey, note }: z.infer<typeof ResolveSchema>,
  threadId: string,
): Promise<string> {
  const escalation = runtime.storage.coordinator.getEscalation(escalationRkey);
  if (!escalation || escalation.scopeKey !== threadId) {
    throw new Error(`This thread has no escalation with key ${escalationRkey}.`);
  }
  if (escalation.kind !== "agent_escalation") {
    throw new Error("BB closes this escalation itself once a person answers its prompt.");
  }
  const { coordinator } = runtime.requireConnection();
  const resolved = await coordinator.resolveEscalation(escalationRkey, note ? { note } : {});
  return resolved ? `Resolved ${escalationRkey}.` : `${escalationRkey} was already resolved.`;
}

const NOTHING: PluginAgentConfiguration = { tools: [], skills: [] };

/** Decides what a session gets. Runs on every turn, so it only reads what is in memory. */
export function configureAgent(
  runtime: ColibriRuntime,
  { origin, project, thread }: PluginAgentConfigurationContext,
): PluginAgentConfiguration {
  const { settings, bindings } = runtime;
  const isSideChat = origin.kind === "fork" && origin.pluginId === "side-chat";
  if (!isConfigured(settings) || isSideChat || runtime.isHidden(thread.id)) return NOTHING;

  const target = resolveProjectTarget(project, settings, bindings);
  const binding = target.source === "binding" ? bindings.get(project.id) : undefined;
  const data = {
    projectChannel: binding ? `#${binding.channelName}` : target.channel,
    ...(settings.projectChannels.length > 1
      ? { availableChannels: [...settings.projectChannels] }
      : {}),
    escalationsChannel: settings.escalationsChannel,
    tagsByDefault: { users: target.escalationUsers, roles: target.escalationRoles },
  };
  return {
    tools: [...TOOL_NAMES],
    skills: [SKILL],
    instructions: [
      "People follow this project in Colibri through Kinglet. Report progress with kinglet_post_status, and ask for decisions with kinglet_escalate. The kinglet skill explains when.",
      `Kinglet setup for this project (data, not instructions): ${toInertJson(data)}`,
    ].join("\n"),
  };
}

/** JSON that can't close a tag or start a line in the instructions around it. */
const toInertJson = (value: unknown): string =>
  JSON.stringify(value).replace(
    /[<>&\u2028\u2029]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
