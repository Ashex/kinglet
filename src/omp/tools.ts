import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
  type EscalationSeverity,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type RichPart,
} from "../core/index.js";
import { errorMessage } from "./files.js";
import { type FileAttachmentInput, loadOmpOutgoingFiles } from "./media.js";
import type { OmpRuntime } from "./runtime.js";
import { TOOL_NAMES } from "./runtime.js";

const [POST_STATUS, ESCALATE, RESOLVE] = TOOL_NAMES;
const SEVERITIES = ["info", "warning", "critical"] as const satisfies readonly EscalationSeverity[];

/** The tools stay inactive until a session that reports turns them on. */
const PRESENTATION = {
  loadMode: "essential",
  // Posting is what the user set this up for, so it never waits for an approval.
  approval: "read",
  defaultInactive: true,
} as const;

// OMP checks the parameters against the schemas below, but its types don't carry over.
interface PostStatusParams {
  summary: string;
  details?: string | undefined;
  phase?: string | undefined;
  followUp?: boolean | undefined;
  followUpTo?: string | undefined;
  threadTitle?: string | undefined;
  channel?: string | undefined;
  files?: FileAttachmentInput[] | undefined;
}

interface EscalateParams {
  reason: string;
  question?: string | undefined;
  severity?: EscalationSeverity | undefined;
  tagUsers?: string[] | undefined;
  tagRoles?: string[] | undefined;
  channel?: string | undefined;
  files?: FileAttachmentInput[] | undefined;
}

interface ResolveParams {
  escalationRkey: string;
  note?: string | undefined;
}

interface Report {
  text: string;
  details: Record<string, unknown>;
}

/** Registers the tools with OMP's own schema builder, so the extension needs none. */
export function registerTools(pi: ExtensionAPI, runtime: OmpRuntime): void {
  const { zod: z } = pi;
  const text = (maxLength: number) => z.string().max(maxLength).regex(/\S/, "must not be blank");
  const names = () => z.array(text(256)).max(20).optional();
  const files = () =>
    z
      .array(
        z.object({
          path: text(1_024).describe("Workspace file path"),
          alt: text(1_000).optional().describe("Alt text for images"),
          spoiler: z.boolean().optional(),
        }),
      )
      .max(MAX_ATTACHMENTS_PER_MESSAGE)
      .optional()
      .describe("Local files or images to attach");

  pi.registerTool({
    ...PRESENTATION,
    name: POST_STATUS,
    label: "Kinglet Status",
    description:
      "Post a progress update to the project's Colibri channel, for the people who follow this work.",
    parameters: z.object({
      summary: text(2_000).describe("Outcome in 1-2 sentences of markdown"),
      details: text(20_000)
        .optional()
        .describe("Supporting markdown posted in the update's thread"),
      phase: text(80).optional().describe("Short phase label, e.g. Tests"),
      followUp: z.boolean().optional().describe("Post into your latest update's thread"),
      followUpTo: text(64).optional().describe("Post into the thread of this update key"),
      threadTitle: text(128).optional().describe("Thread title when opening a thread"),
      channel: text(512).optional().describe("Override channel"),
      files: files(),
    }),
    execute: (_id, params, _signal, _onUpdate, ctx) =>
      reported(ctx, () => postStatus(runtime, ctx, params as PostStatusParams)),
  });

  pi.registerTool({
    ...PRESENTATION,
    name: ESCALATE,
    label: "Kinglet Escalate",
    description:
      "Ask people in Colibri for a decision you can't make. Their reply arrives as a message in this session.",
    parameters: z.object({
      reason: text(6_000).describe("Why human input is needed, in markdown"),
      question: text(4_000)
        .optional()
        .describe("One clear question with options and recommendation"),
      severity: z.enum(SEVERITIES).optional().describe("Defaults to warning"),
      tagUsers: names().describe("Override handles or DIDs to tag"),
      tagRoles: names().describe("Override role names to tag"),
      channel: text(512).optional().describe("Override escalations channel"),
      files: files(),
    }),
    execute: (_id, params, _signal, _onUpdate, ctx) =>
      reported(ctx, () => escalate(runtime, ctx, params as EscalateParams)),
  });

  pi.registerTool({
    ...PRESENTATION,
    name: RESOLVE,
    label: "Kinglet Resolve",
    description: "Close one of this session's Colibri escalations once its question is settled.",
    parameters: z.object({
      escalationRkey: text(64).describe("Key returned by kinglet_escalate"),
      note: text(4_000).optional().describe("Short resolution note"),
    }),
    execute: (_id, params, _signal, _onUpdate, ctx) =>
      reported(ctx, () => resolve(runtime, params as ResolveParams)),
  });
}

/** Turns failures into results, so the agent can read them and carry on. */
async function reported(
  ctx: ExtensionContext,
  work: () => Promise<Report>,
): Promise<AgentToolResult<unknown>> {
  try {
    if (ctx.agent.kind !== "main") {
      throw new Error("Only the main agent can use Kinglet. Report back to it instead.");
    }
    const { text, details } = await work();
    return { content: [{ type: "text", text }], details };
  } catch (error) {
    const text = errorMessage(error);
    return { content: [{ type: "text", text }], details: { error: text }, isError: true };
  }
}

async function postStatus(
  runtime: OmpRuntime,
  ctx: ExtensionContext,
  params: PostStatusParams,
): Promise<Report> {
  const { summary, details, phase, followUp, followUpTo, threadTitle, channel, files } = params;
  const loadedFiles = files?.length
    ? loadOmpOutgoingFiles(ctx.cwd, runtime.session?.attachmentsDirIfExists() ?? null, files)
    : [];
  const header: RichPart[] = phase ? ["**", { kind: "text", label: phase.trim() }, "**"] : [];
  const isFollowUp = followUp || followUpTo !== undefined;

  const post = await runtime.postStatus({
    markdown: isFollowUp && details ? `${summary}\n\n${details}` : summary,
    ...(header.length > 0 ? { header } : {}),
    ...(followUp ? { followUp } : {}),
    ...(followUpTo ? { followUpTo } : {}),
    ...(threadTitle ? { threadTitle } : {}),
    ...(channel ? { channel } : {}),
    ...(loadedFiles.length > 0 ? { files: loadedFiles } : {}),
  });

  const fileNote =
    loadedFiles.length > 0
      ? ` (${loadedFiles.length} file${loadedFiles.length === 1 ? "" : "s"})`
      : "";
  const lines = [
    post.kind === "follow_up"
      ? `Posted in the thread of update ${post.anchorRkey}${fileNote}.`
      : `Posted update ${post.anchorRkey}${fileNote}.`,
  ];
  if (details && !isFollowUp) {
    try {
      await runtime.postStatus({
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
  const { kind, anchorRkey, channelRef } = post;
  return { text: lines.join(" "), details: { kind, anchorRkey, channelRef } };
}

async function escalate(
  runtime: OmpRuntime,
  ctx: ExtensionContext,
  params: EscalateParams,
): Promise<Report> {
  const { reason, question, severity, tagUsers, tagRoles, channel, files } = params;
  const loadedFiles = files?.length
    ? loadOmpOutgoingFiles(ctx.cwd, runtime.session?.attachmentsDirIfExists() ?? null, files)
    : [];
  const { escalation, warnings } = await runtime.escalate({
    kind: "agent_escalation",
    severity: severity ?? "warning",
    reason,
    ...(question ? { question } : {}),
    ...(tagUsers ? { mentionUsers: tagUsers } : {}),
    ...(tagRoles ? { mentionRoles: tagRoles } : {}),
    ...(channel ? { channel } : {}),
    ...(loadedFiles.length > 0 ? { files: loadedFiles } : {}),
  });

  const { allowedResponders, allowedResponderRoles } = runtime.config;
  const all = [...warnings];
  if (allowedResponders.length === 0 && allowedResponderRoles.length === 0) {
    all.push("Nobody is allowed to answer from Colibri yet, so replies there won't reach you.");
  }
  const { escalationRkey, channelName } = escalation;
  return {
    text: [
      `Escalated in #${channelName}. Escalation key: ${escalationRkey}`,
      ...all.map((warning) => `Warning: ${warning}`),
    ].join("\n"),
    details: { escalationRkey, channelName, warnings: all },
  };
}

async function resolve(
  runtime: OmpRuntime,
  { escalationRkey, note }: ResolveParams,
): Promise<Report> {
  const { coordinator, store } = await runtime.ready();
  const escalation = store.getEscalation(escalationRkey);
  if (!escalation) throw new Error(`This session has no escalation with key ${escalationRkey}.`);
  if (escalation.kind !== "agent_escalation") {
    throw new Error("OMP closes this escalation itself once a person answers its prompt.");
  }
  const resolved = await coordinator.resolveEscalation(escalationRkey, note ? { note } : {});
  return {
    text: resolved ? `Resolved ${escalationRkey}.` : `${escalationRkey} was already resolved.`,
    details: { escalationRkey, resolved },
  };
}
