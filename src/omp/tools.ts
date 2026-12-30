import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { MAX_ATTACHMENTS_PER_MESSAGE, type OutgoingFile, formatResponses } from "../core/index.js";
import { errorMessage } from "./files.js";
import { type FileAttachmentInput, loadOmpOutgoingFiles } from "./media.js";
import type { OmpRuntime } from "./runtime.js";
import { TOOL_NAMES } from "./runtime.js";

const [UPDATE, ESCALATE, RESPOND, LIST_RESPONSES, REACT] = TOOL_NAMES;

/** The tools stay inactive until a session that reports turns them on. */
const PRESENTATION = {
  loadMode: "essential",
  // Posting is what the user set this up for, so it never waits for an approval.
  approval: "read",
  defaultInactive: true,
} as const;

// OMP checks the parameters against the schemas below, but its types don't carry over.
interface MessageParams {
  message: string;
  files?: FileAttachmentInput[] | undefined;
}

interface RespondParams {
  target: string;
  message?: string | undefined;
  resolve?: boolean | undefined;
  files?: FileAttachmentInput[] | undefined;
}

interface ListResponsesParams {
  target?: string | undefined;
  limit?: number | undefined;
}

interface ReactParams {
  target: string;
  emoji: string;
}

interface Report {
  text: string;
  details: Record<string, unknown>;
}

/** Registers the tools with OMP's own schema builder, so the extension needs none. */
export function registerTools(pi: ExtensionAPI, runtime: OmpRuntime): void {
  const { zod: z } = pi;
  const text = (maxLength: number) => z.string().max(maxLength).regex(/\S/, "must not be blank");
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
    name: UPDATE,
    label: "Kinglet Update",
    description:
      "Post a progress update to the project's Colibri channel, for the people who follow this work.",
    parameters: z.object({
      message: text(20_000).describe("The update in markdown, outcome first"),
      files: files(),
    }),
    execute: (_id, params, _signal, _onUpdate, ctx) =>
      reported(ctx, () => update(runtime, ctx, params as MessageParams)),
  });

  pi.registerTool({
    ...PRESENTATION,
    name: ESCALATE,
    label: "Kinglet Escalate",
    description:
      "Ask people in Colibri for a decision you can't make. Their reply arrives as a message in this session.",
    parameters: z.object({
      message: text(10_000).describe(
        "Why human input is needed and one clear question with options, in markdown",
      ),
      files: files(),
    }),
    execute: (_id, params, _signal, _onUpdate, ctx) =>
      reported(ctx, () => escalate(runtime, ctx, params as MessageParams)),
  });

  pi.registerTool({
    ...PRESENTATION,
    name: RESPOND,
    label: "Kinglet Respond",
    description:
      "Reply to a Colibri response where it was written, or in a thread under one of this session's escalations, updates or replies, and close settled escalations.",
    parameters: z.object({
      target: text(256).describe("Response ID, or key of an escalation, update or earlier reply"),
      message: text(20_000).optional().describe("Reply in markdown"),
      resolve: z.boolean().optional().describe("Close the escalation once its question is settled"),
      files: files(),
    }),
    execute: (_id, params, _signal, _onUpdate, ctx) =>
      reported(ctx, () => respond(runtime, ctx, params as RespondParams)),
  });

  pi.registerTool({
    ...PRESENTATION,
    name: LIST_RESPONSES,
    label: "Kinglet Responses",
    description: "List the replies people in Colibri sent to this session, oldest first.",
    parameters: z.object({
      target: text(256).optional().describe("Only responses to this escalation or update"),
      limit: z.number().int().min(1).max(100).optional().describe("Latest responses to list"),
    }),
    execute: (_id, params, _signal, _onUpdate, ctx) =>
      reported(ctx, async () => listResponses(runtime, params as ListResponsesParams)),
  });

  pi.registerTool({
    ...PRESENTATION,
    name: REACT,
    label: "Kinglet React",
    description: "React with an emoji to a Colibri response, or to one of your own messages.",
    parameters: z.object({
      target: text(256).describe("Response ID, or key of one of your own messages"),
      emoji: text(64),
    }),
    execute: (_id, params, _signal, _onUpdate, ctx) =>
      reported(ctx, () => react(runtime, params as ReactParams)),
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

function loadFiles(
  runtime: OmpRuntime,
  ctx: ExtensionContext,
  wanted: FileAttachmentInput[] | undefined,
): { loaded: { files?: OutgoingFile[] }; fileNote: string } {
  if (!wanted?.length) return { loaded: {}, fileNote: "" };
  const attachments = runtime.session?.attachmentsDirIfExists() ?? null;
  const loaded = loadOmpOutgoingFiles(ctx.cwd, attachments, wanted);
  return {
    loaded: { files: loaded },
    fileNote: ` (${loaded.length} file${loaded.length === 1 ? "" : "s"})`,
  };
}

async function update(
  runtime: OmpRuntime,
  ctx: ExtensionContext,
  { message, files }: MessageParams,
): Promise<Report> {
  const { loaded, fileNote } = loadFiles(runtime, ctx, files);
  const { anchorRkey, channelRef } = await runtime.postUpdate({ markdown: message, ...loaded });
  return { text: `Posted update ${anchorRkey}${fileNote}.`, details: { anchorRkey, channelRef } };
}

async function escalate(
  runtime: OmpRuntime,
  ctx: ExtensionContext,
  { message, files }: MessageParams,
): Promise<Report> {
  const { loaded, fileNote } = loadFiles(runtime, ctx, files);
  const { escalation, warnings } = await runtime.escalate({
    kind: "agent_escalation",
    markdown: message,
    ...loaded,
  });

  const { allowedResponders, allowedResponderRoles } = runtime.config;
  const all = [...warnings];
  if (allowedResponders.length === 0 && allowedResponderRoles.length === 0) {
    all.push("Nobody is allowed to answer from Colibri yet, so replies there won't reach you.");
  }
  const { escalationRkey, channelName } = escalation;
  return {
    text: [
      `Posted escalation ${escalationRkey}${fileNote}.`,
      ...all.map((warning) => `Warning: ${warning}`),
    ].join("\n"),
    details: { escalationRkey, channelName, warnings: all },
  };
}

async function respond(
  runtime: OmpRuntime,
  ctx: ExtensionContext,
  { target, message, resolve, files }: RespondParams,
): Promise<Report> {
  const { loaded, fileNote } = loadFiles(runtime, ctx, files);
  const result = await runtime.respond({ target, markdown: message, resolve, ...loaded });
  const { targetKind, rootRkey, rkeys, inThread, resolved } = result;
  return {
    text: [
      ...(rkeys.length > 0
        ? [`Replied to ${targetKind} ${rootRkey} with ${rkeys.join(", ")}${fileNote}.`]
        : []),
      ...(resolve ? [resolved ? `Resolved ${rootRkey}.` : `${rootRkey} was already resolved.`] : []),
    ].join(" "),
    details: { targetKind, rootRkey, rkeys, inThread, resolved },
  };
}

function listResponses(runtime: OmpRuntime, params: ListResponsesParams): Report {
  const responses = runtime.listResponses(params);
  const store = runtime.session?.coordinator;
  if (!store) throw new Error("Kinglet isn't running in this session.");
  return {
    text: formatResponses(store, responses),
    details: { responseIds: responses.map(({ responseId }) => responseId) },
  };
}

async function react(runtime: OmpRuntime, { target, emoji }: ReactParams): Promise<Report> {
  const { targetKind, rkey } = await runtime.react({ target, emoji });
  return { text: `Reacted with ${emoji.trim()} to ${rkey}.`, details: { targetKind, rkey } };
}
