import type { PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import {
  type EscalateInput,
  type EscalationKind,
  type EscalationRecord,
  type InboundMatch,
  type InboundReplyResult,
  type IncomingMessage,
  formatInboundPrompt,
  redactSecrets,
} from "../core/index.js";
import {
  type ApprovalPayload,
  type Decision,
  type Interaction,
  type QuestionPayload,
  approvalInstructions,
  parseAnswers,
  parseDecision,
  questionInstructions,
  remoteDecisions,
  renderQuestions,
} from "./answers.js";
import { codeBlock, excerpt, literal } from "./markdown.js";
import { stageBbInboundAttachments } from "./media.js";
import {
  type ColibriRuntime,
  type InboundHandler,
  type Thread,
  errorMessage,
} from "./runtime.js";

type Resolution = Parameters<
  ColibriRuntime["bb"]["sdk"]["threads"]["interactions"]["resolve"]
>[0]["resolution"];
type ApprovalResolution = Extract<Resolution, { decision: Decision }>;

export const RESOLVED_IN_BB = "Resolved in BB.";
export const UI_ONLY_HINT =
  "This prompt must be completed directly in BB UI and cannot be submitted from Colibri.";

const INTERACTION_KINDS: ReadonlySet<EscalationKind> = new Set([
  "bb_approval",
  "bb_user_question",
  "bb_ui_only",
]);
const RETRY_MS = 60_000;
const MAX_SUBJECT_BYTES = 6_000;
const MAX_TITLE_BYTES = 200;

/** Grace periods, by interaction. */
class GraceTimers {
  readonly #timers = new Map<string, { threadId: string; timer: NodeJS.Timeout }>();

  schedule(interactionId: string, threadId: string, ms: number, fire: () => void): void {
    if (this.#timers.has(interactionId)) return;
    const timer = setTimeout(() => {
      this.#timers.delete(interactionId);
      fire();
    }, ms);
    this.#timers.set(interactionId, { threadId, timer });
  }

  cancel(interactionId: string): void {
    clearTimeout(this.#timers.get(interactionId)?.timer);
    this.#timers.delete(interactionId);
  }

  /** The waiting interactions of one thread, or of all threads. */
  waiting(threadId?: string): { interactionId: string; threadId: string }[] {
    return [...this.#timers]
      .filter(([, entry]) => threadId === undefined || entry.threadId === threadId)
      .map(([interactionId, entry]) => ({ interactionId, threadId: entry.threadId }));
  }

  clear(): void {
    for (const interactionId of [...this.#timers.keys()]) this.cancel(interactionId);
  }
}

/** Takes prompts that nobody answered in BB to Colibri, and brings the answers back. */
export class InteractionBridge implements InboundHandler {
  readonly #runtime: ColibriRuntime;
  readonly #timers = new GraceTimers();
  /** Interactions being answered from Colibri right now, with the last answer in line. */
  readonly #answering = new Map<string, Promise<unknown>>();
  #disposed = false;

  constructor(runtime: ColibriRuntime) {
    this.#runtime = runtime;
  }

  // BB to Colibri ---------------------------------------------------------------

  async onPending(event: PluginThreadEventPayloads["interaction.pending"]): Promise<void> {
    const { thread, interaction } = event;
    if (!(await this.#runtime.isEligible(thread))) return;
    this.#schedule(thread, interaction.id, this.#runtime.settings.gracePeriodSeconds * 1000);
  }

  cancelThread(threadId: string): void {
    for (const { interactionId } of this.#timers.waiting(threadId)) {
      this.#timers.cancel(interactionId);
    }
  }

  #schedule(thread: Thread, interactionId: string, ms: number): void {
    if (this.#disposed) return;
    this.#timers.schedule(interactionId, thread.id, ms, () => {
      this.#escalate(thread, interactionId).catch((error: unknown) => {
        this.#runtime.logger.error("couldn't escalate a prompt, trying again", {
          interactionId,
          error: errorMessage(error),
        });
        // Ends once the prompt is answered, since each attempt checks that first.
        this.#schedule(thread, interactionId, RETRY_MS);
      });
    });
  }

  async #escalate(thread: Thread, interactionId: string): Promise<void> {
    const interaction = await this.#pending(thread.id, interactionId);
    if (!interaction || this.#disposed) return;
    const { coordinator } = this.#runtime.requireConnection();

    const target = await this.#runtime.projectTarget(thread.projectId);
    const title = thread.title ?? thread.titleFallback;
    const { escalation, warnings } = await coordinator.escalate({
      scopeKey: thread.id,
      interactionId,
      escalationsChannel: this.#runtime.settings.escalationsChannel,
      severity: "warning",
      mentionUsers: target.escalationUsers,
      mentionRoles: target.escalationRoles,
      threadUrl: this.#runtime.threadUrl(thread.id),
      metadata: { projectId: thread.projectId },
      ...(await this.#projectChannel(target.channel)),
      ...describe(interaction, title, this.#runtime.settings.allowSessionApproval),
    });
    if (warnings.length > 0) {
      this.#runtime.logger.warn("escalated a prompt with warnings", { interactionId, warnings });
    }
    // It may have been answered while the escalation was on its way out.
    await this.#syncEscalation(escalation);
  }

  /** The link to the project channel is optional, so a missing one doesn't stop an escalation. */
  async #projectChannel(channel: string): Promise<Pick<EscalateInput, "projectChannel">> {
    try {
      return { projectChannel: (await this.#runtime.ensureChannel(channel)).ref };
    } catch (error) {
      this.#runtime.logger.debug("escalating without a project channel", {
        channel,
        error: errorMessage(error),
      });
      return {};
    }
  }

  // Answers given in BB ------------------------------------------------------------

  /** Closes escalations of prompts that were settled while the plugin wasn't listening. */
  async reconcile(): Promise<void> {
    await this.syncThread();
  }

  /** Drops timers and closes escalations whose prompts are settled. Without a thread, checks all. */
  async syncThread(threadId?: string): Promise<void> {
    for (const waiting of this.#timers.waiting(threadId)) {
      try {
        if (!(await this.#pending(waiting.threadId, waiting.interactionId))) {
          this.#timers.cancel(waiting.interactionId);
        }
      } catch (error) {
        this.#warnUnreadable(waiting.interactionId, error);
      }
    }

    for (const escalation of this.#runtime.storage.coordinator.listOpenEscalations()) {
      if (threadId === undefined || escalation.scopeKey === threadId) {
        await this.#syncEscalation(escalation);
      }
    }
  }

  async #syncEscalation(escalation: EscalationRecord): Promise<void> {
    const { interactionId, scopeKey, kind } = escalation;
    if (!interactionId || !INTERACTION_KINDS.has(kind)) return;
    // Answers from Colibri close their own escalation, without this note.
    await this.#answering.get(interactionId)?.catch(() => {});
    try {
      if (await this.#pending(scopeKey, interactionId)) return;
    } catch (error) {
      this.#warnUnreadable(interactionId, error);
      return;
    }
    await this.#closeResolvedInBb(escalation);
  }

  async #closeResolvedInBb({ escalationRkey }: EscalationRecord): Promise<void> {
    await this.#runtime.connection?.coordinator.resolveEscalation(escalationRkey, {
      note: RESOLVED_IN_BB,
    });
  }

  /** The interaction if it still waits for an answer. Null when it is settled or gone. */
  async #pending(threadId: string, interactionId: string): Promise<Interaction | null> {
    try {
      const interaction = await this.#runtime.bb.sdk.threads.interactions.get({
        threadId,
        interactionId,
      });
      return interaction.status === "pending" ? interaction : null;
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw error;
    }
  }

  #warnUnreadable(interactionId: string, error: unknown): void {
    this.#runtime.logger.warn("couldn't check whether a prompt is settled", {
      interactionId,
      error: errorMessage(error),
    });
  }

  // Colibri to BB -------------------------------------------------------------------

  /** Throws when the reply didn't get through. The runtime then tries it again. */
  readonly onInboundReply = async (
    match: InboundMatch,
    message: IncomingMessage,
  ): Promise<InboundReplyResult> => {
    if (match.kind === "status") return this.#sendToAgent(match.anchor.scopeKey, match, message);

    const { escalation } = match;
    switch (escalation.kind) {
      case "agent_escalation":
        return this.#sendToAgent(escalation.scopeKey, match, message);
      case "bb_approval":
      case "bb_user_question":
        return this.#answer(escalation, message);
      default:
        return { outcome: "validation_error", hint: UI_ONLY_HINT };
    }
  };

  async #sendToAgent(
    threadId: string,
    match: InboundMatch,
    message: IncomingMessage,
  ): Promise<InboundReplyResult> {
    const projectId =
      match.kind === "escalation" ? projectIdFromMetadata(match.escalation.metadataJson) : null;
    const { parts, notes } = await stageBbInboundAttachments(
      this.#runtime,
      threadId,
      projectId,
      message.attachments,
    );
    const text = formatInboundPrompt(match, message, { attachmentNotes: notes });
    try {
      await this.#runtime.bb.sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", text, mentions: [] }, ...parts],
      });
    } catch (error) {
      if (statusOf(error) !== 404) throw error;
      return { outcome: "validation_error", hint: "This agent's thread no longer exists in BB." };
    }
    return { outcome: "delivered" };
  }

  /** Handles one answer at a time, so a second one sees what the first did. */
  async #answer(
    escalation: EscalationRecord,
    message: IncomingMessage,
  ): Promise<InboundReplyResult> {
    const { interactionId } = escalation;
    if (!interactionId) return { outcome: "validation_error", hint: UI_ONLY_HINT };

    const previous = this.#answering.get(interactionId) ?? Promise.resolve();
    const answer = previous
      .catch(() => {})
      .then(() => this.#answerNow(escalation, interactionId, message));
    this.#answering.set(interactionId, answer);
    try {
      return await answer;
    } finally {
      if (this.#answering.get(interactionId) === answer) this.#answering.delete(interactionId);
    }
  }

  async #answerNow(
    escalation: EscalationRecord,
    interactionId: string,
    message: IncomingMessage,
  ): Promise<InboundReplyResult> {
    const threadId = escalation.scopeKey;
    const interaction = await this.#pending(threadId, interactionId);
    if (!interaction) {
      await this.#closeResolvedInBb(escalation);
      return { outcome: "delivered" };
    }

    const parsed = this.#parse(interaction, message.text);
    if (!parsed.ok) return { outcome: "validation_error", hint: parsed.hint };

    try {
      await this.#runtime.bb.sdk.threads.interactions.resolve({
        threadId,
        interactionId,
        resolution: parsed.value,
      });
    } catch (error) {
      if (!(await this.#pending(threadId, interactionId))) {
        await this.#closeResolvedInBb(escalation);
        return { outcome: "delivered" };
      }
      if (statusOf(error) !== 400) throw error;
      this.#runtime.logger.warn("BB refused an answer", {
        interactionId,
        error: errorMessage(error),
      });
      return { outcome: "validation_error", hint: "BB didn't accept that answer. Answer in BB." };
    }

    this.#runtime.logger.info("answered a prompt from Colibri", {
      interactionId,
      threadId,
      responder: message.authorDid,
    });
    // The reply itself gets the reaction.
    await this.#runtime.connection?.coordinator.resolveEscalation(escalation.escalationRkey, {
      react: false,
    });
    return { outcome: "delivered" };
  }

  #parse(
    { payload }: Interaction,
    text: string,
  ): { ok: true; value: Resolution } | { ok: false; hint: string } {
    if (isApproval(payload)) {
      const decisions = remoteDecisions(payload, this.#runtime.settings.allowSessionApproval);
      if (decisions.length === 0) return { ok: false, hint: UI_ONLY_HINT };
      const decision = parseDecision(text, decisions);
      return decision.ok
        ? { ok: true, value: approvalResolution(payload, decision.value) }
        : decision;
    }
    if (isQuestion(payload)) {
      const answers = parseAnswers(text, payload.questions);
      return answers.ok
        ? { ok: true, value: { kind: "user_answer", answers: answers.value } }
        : answers;
    }
    return { ok: false, hint: UI_ONLY_HINT };
  }

  dispose(): void {
    this.#disposed = true;
    this.#timers.clear();
  }
}

const isApproval = (payload: Interaction["payload"]): payload is ApprovalPayload =>
  payload.kind === "approval";

const isQuestion = (payload: Interaction["payload"]): payload is QuestionPayload =>
  payload.kind === "user_question";

function projectIdFromMetadata(metadataJson: string | null): string | null {
  if (!metadataJson) return null;
  try {
    const parsed: unknown = JSON.parse(metadataJson);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "projectId" in parsed &&
      typeof parsed.projectId === "string" &&
      parsed.projectId !== ""
    ) {
      return parsed.projectId;
    }
  } catch {
    // Ignore malformed metadata.
  }
  return null;
}

/** BB's HTTP status for a failed request. */
const statusOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "status" in error ? error.status : undefined;

/** Grants exactly what was asked for. */
function approvalResolution(
  { subject }: ApprovalPayload,
  decision: Decision,
): ApprovalResolution {
  if (decision === "deny") return { decision };
  if (subject.kind === "permission_grant") {
    return { decision, grantedPermissions: subject.permissions };
  }
  if (decision === "allow_once") return { decision, grantedPermissions: null };
  return {
    decision,
    grantedPermissions: "sessionGrant" in subject ? (subject.sessionGrant ?? null) : null,
  };
}

function describe(
  interaction: Interaction,
  threadTitle: string | null,
  allowSession: boolean,
): Pick<EscalateInput, "kind" | "reason" | "question"> {
  const { payload, origin } = interaction;
  const agent = threadTitle
    ? `The agent in "${shown(threadTitle, MAX_TITLE_BYTES)}"`
    : "An agent";

  if (origin?.kind !== "plugin" && isApproval(payload)) {
    const decisions = remoteDecisions(payload, allowSession);
    if (decisions.length > 0) {
      return {
        kind: "bb_approval",
        reason: `${agent} needs approval.\n\n${describeSubject(payload)}`,
        question: approvalInstructions(decisions),
      };
    }
  }
  if (origin?.kind !== "plugin" && isQuestion(payload)) {
    return {
      kind: "bb_user_question",
      reason: `${agent} has ${payload.questions.length === 1 ? "a question" : "questions"}.`,
      question: `${renderQuestions(payload.questions)}\n\n${questionInstructions(payload.questions)}`,
    };
  }
  // Forms can ask for secrets, so nothing from them is repeated, not even the title.
  return {
    kind: "bb_ui_only",
    reason: `${agent} is waiting for a form to be completed. Open the thread in BB to complete it. It can't be answered from Colibri.`,
  };
}

function describeSubject({ subject, reason }: ApprovalPayload): string {
  const why = reason ? [`Given reason: ${shown(reason, 1_000)}`] : [];
  return [...subjectLines(subject), ...why].join("\n");
}

function subjectLines(subject: ApprovalPayload["subject"]): string[] {
  switch (subject.kind) {
    case "command":
      return [
        "Run a command:",
        content(subject.command),
        ...(subject.cwd ? [`In ${shown(subject.cwd)}`] : []),
      ];
    case "file_change":
      return [`Change files${subject.writeScope ? ` in ${shown(subject.writeScope)}` : ""}`];
    case "permission_grant": {
      const { fileSystem, network } = subject.permissions;
      const requested = [
        ...(fileSystem?.read ?? []).map((path) => `read ${path}`),
        ...(fileSystem?.write ?? []).map((path) => `write ${path}`),
        ...(network?.enabled ? ["network access"] : []),
      ];
      return [
        `Extra permissions${subject.toolName ? ` for ${literal(subject.toolName)}` : ""}:`,
        content(requested.join("\n") || "none listed"),
      ];
    }
    case "plan":
      return ["Carry out a plan:", content(subject.plan)];
    case "tool_use": {
      const { title, label, detail } = subject.presentation;
      return [
        `Use ${literal(subject.tool)}: ${shown(title ?? label.pending)}`,
        ...(detail ? [content(detail)] : []),
      ];
    }
  }
}

/** Text from the agent on one line, without what looks like a secret. */
const shown = (text: string, maxBytes = MAX_SUBJECT_BYTES): string =>
  literal(excerpt(redactSecrets(text), maxBytes));

/**
 * What is being approved, as written except for secrets. Whatever is missing is
 * pointed out, so nobody approves something unseen.
 */
function content(text: string): string {
  // Before the cut, which could leave half a secret that no longer looks like one.
  const whole = redactSecrets(text).trim();
  const visible = excerpt(whole, MAX_SUBJECT_BYTES);
  return [
    codeBlock(visible),
    ...(whole === text.trim() ? [] : ["**What looks like a secret is hidden. BB shows it.**"]),
    ...(visible === whole
      ? []
      : ["**This is cut off. Read the rest in BB before you allow it.**"]),
  ].join("\n");
}
