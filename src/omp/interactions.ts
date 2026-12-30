import type {
  ExtensionAPI,
  ExtensionContext,
  PlanReviewRequestedEvent,
  PlanReviewResolvedEvent,
  ToolApprovalRequestedEvent,
  ToolApprovalResolvedEvent,
} from "@oh-my-pi/pi-coding-agent";
import {
  type EscalateInput,
  type EscalateResult,
  type EscalationKind,
  type EscalationRecord,
  type InboundMatch,
  type InboundReplyResult,
  type IncomingMessage,
  formatInboundPrompt,
  redactSecrets,
} from "../core/index.js";
import { errorMessage } from "./files.js";
import { codeBlock, excerpt, literal } from "./markdown.js";
import { stageOmpInboundAttachments } from "./media.js";
import type { Connection, OmpRuntime } from "./runtime.js";

export const RESOLVED_IN_OMP = "Resolved in OMP.";
export const UI_ONLY_HINT = "This approval must be answered directly in your OMP terminal.";
const OWN_TOOL_PREFIX = "kinglet_";
const PROMPT_KINDS: ReadonlySet<EscalationKind> = new Set([
  "omp_approval",
  "omp_plan_review",
  "omp_ui_only",
]);
const RETRY_MS = 60_000;
const MAX_SUBJECT_BYTES = 6_000;

type ApprovalAnswer = "once" | "session" | "deny";
type PlanChoice = "execute" | "compact" | "keep" | "refine";
type Parsed<T> = { ok: true; value: T } | { ok: false; hint: string };
type Prompt = Pick<EscalateInput, "kind" | "markdown">;

/** A prompt that waits in OMP. It is in `#waiting` until someone answers it. */
interface Waiting {
  timer: NodeJS.Timeout | undefined;
  stopListening: () => void;
}

/** A reply on its way to the agent. */
interface Delivery {
  text: string;
  /** OMP is preparing the turn that carries it. */
  prepared: boolean;
  admit: () => void;
}

/** Takes prompts that nobody answered in OMP to Colibri, and brings the answers back. */
export class OmpInteractions {
  readonly #pi: ExtensionAPI;
  readonly #runtime: OmpRuntime;
  readonly #waiting = new Map<string, Waiting>();
  /** Prompts being answered from Colibri, which close their escalation themselves. */
  readonly #answering = new Set<string>();
  readonly #deliveries = new Set<Delivery>();
  #hasUndelivered = false;

  constructor(pi: ExtensionAPI, runtime: OmpRuntime) {
    this.#pi = pi;
    this.#runtime = runtime;
  }

  // OMP to Colibri ---------------------------------------------------------------

  onApprovalRequested(event: ToolApprovalRequestedEvent, ctx: ExtensionContext): void {
    if (event.toolName.startsWith(OWN_TOOL_PREFIX)) return;
    const { approvalId, answerable, signal } = event;
    this.#wait(approvalId, {
      signal,
      // OMP only lists what extensions may answer. The rest waits until OMP says it is resolved.
      isPending: () =>
        !answerable || ctx.getPendingToolApprovals().some((entry) => entry.approvalId === approvalId),
      describe: () =>
        describeApproval(event, sessionTitle(ctx), this.#runtime.config.allowSessionApproval),
    });
  }

  onApprovalResolved(event: ToolApprovalResolvedEvent): void {
    this.#settled(event.approvalId);
  }

  onPlanReviewRequested(event: PlanReviewRequestedEvent, ctx: ExtensionContext): void {
    const live = () => {
      const review = ctx.getPendingPlanReview();
      return review?.reviewId === event.reviewId ? review : undefined;
    };
    this.#wait(event.reviewId, {
      isPending: () => live() !== undefined,
      describe: () => describePlan(live() ?? event, sessionTitle(ctx)),
    });
  }

  onPlanReviewResolved(event: PlanReviewResolvedEvent): void {
    this.#settled(event.reviewId);
  }

  /** Picks up prompts that opened before the extension was listening. */
  adoptPending(ctx: ExtensionContext): void {
    for (const approval of ctx.getPendingToolApprovals()) this.onApprovalRequested(approval, ctx);
    const review = ctx.getPendingPlanReview();
    if (review) this.onPlanReviewRequested(review, ctx);
  }

  /** Forgets all grace periods. */
  cancelAll(): void {
    for (const id of [...this.#waiting.keys()]) this.#forget(id);
  }

  #wait(
    id: string,
    prompt: { signal?: AbortSignal; isPending: () => boolean; describe: () => Prompt },
  ): void {
    const { signal, isPending, describe } = prompt;
    if (!this.#runtime.active || this.#waiting.has(id) || signal?.aborted) return;
    const onAbort = () => this.#settled(id);
    signal?.addEventListener("abort", onAbort, { once: true });
    const waiting: Waiting = {
      timer: undefined,
      stopListening: () => signal?.removeEventListener("abort", onAbort),
    };
    this.#waiting.set(id, waiting);

    const schedule = (ms: number): void => {
      waiting.timer = setTimeout(() => {
        waiting.timer = undefined;
        if (!isPending()) {
          this.#settled(id);
          return;
        }
        this.#escalate(id, waiting, describe()).catch((error: unknown) => {
          this.#runtime.logger.error("couldn't escalate a prompt, trying again", {
            id,
            error: errorMessage(error),
          });
          if (this.#waiting.get(id) === waiting) schedule(RETRY_MS);
        });
      }, ms);
      waiting.timer.unref();
    };
    schedule(this.#runtime.config.gracePeriodSeconds * 1000);
  }

  async #escalate(id: string, waiting: Waiting, prompt: Prompt): Promise<void> {
    if (!this.#runtime.escalateChannel) {
      this.#runtime.logger.warn("didn't escalate a prompt, because no escalations channel is set", {
        id,
      });
      return;
    }
    const connection = await this.#runtime.ready();
    if (this.#waiting.get(id) !== waiting) return;
    const { escalation, warnings }: EscalateResult = await this.#runtime.escalate({
      ...prompt,
      interactionId: id,
    });
    if (warnings.length > 0) {
      this.#runtime.logger.warn("escalated a prompt with warnings", { id, warnings });
    }
    // It may have been answered while the escalation was on its way out.
    if (this.#waiting.get(id) !== waiting) await close(connection, escalation);
  }

  #forget(id: string): void {
    const waiting = this.#waiting.get(id);
    clearTimeout(waiting?.timer);
    waiting?.stopListening();
    this.#waiting.delete(id);
  }

  /** A prompt was answered or went away. */
  #settled(id: string): void {
    this.#forget(id);
    const { connection } = this.#runtime;
    if (!connection || this.#answering.has(id)) return;
    const open = connection.store.getOpenEscalationByInteraction(id);
    if (open) this.#runtime.background("close an escalation", close(connection, open));
  }

  /** Closes escalations of prompts from before a restart. Nobody can answer those anymore. */
  closeOutdated(connection: Connection, ctx: ExtensionContext): void {
    const pending = new Set([
      ...this.#waiting.keys(),
      ...ctx.getPendingToolApprovals().map((approval) => approval.approvalId),
      ctx.getPendingPlanReview()?.reviewId,
    ]);
    for (const escalation of connection.store.listOpenEscalations()) {
      const { kind, interactionId } = escalation;
      if (!PROMPT_KINDS.has(kind) || (interactionId && pending.has(interactionId))) continue;
      this.#runtime.background("close an old escalation", close(connection, escalation));
    }
  }

  // Colibri to OMP -----------------------------------------------------------------

  /** Throws when the reply didn't get through. The coordinator then keeps it for another try. */
  async onInboundReply(
    match: InboundMatch,
    message: IncomingMessage,
    connection: Connection,
    ctx: ExtensionContext,
  ): Promise<InboundReplyResult> {
    if (match.kind === "status") return this.#sendToAgent(match, message, connection);
    const { escalation } = match;
    switch (escalation.kind) {
      case "agent_escalation":
        return this.#sendToAgent(match, message, connection);
      case "omp_approval":
        return this.#answerApproval(escalation, message, connection, ctx);
      case "omp_plan_review":
        return this.#answerPlanReview(escalation, message, connection, ctx);
      default:
        return { outcome: "validation_error", hint: UI_ONLY_HINT };
    }
  }

  #answerApproval(
    escalation: EscalationRecord,
    message: IncomingMessage,
    connection: Connection,
    ctx: ExtensionContext,
  ): Promise<InboundReplyResult> {
    const id = escalation.interactionId ?? "";
    const find = () => ctx.getPendingToolApprovals().find((entry) => entry.approvalId === id);
    const answers = approvalAnswers(find(), this.#runtime.config.allowSessionApproval);
    return this.#answer(escalation, message, connection, {
      isPending: () => find() !== undefined,
      parsed: parseApproval(message.text, answers),
      resolve: (answer: ApprovalAnswer) => ctx.resolveToolApproval(id, answer),
    });
  }

  #answerPlanReview(
    escalation: EscalationRecord,
    message: IncomingMessage,
    connection: Connection,
    ctx: ExtensionContext,
  ): Promise<InboundReplyResult> {
    const id = escalation.interactionId ?? "";
    const find = () => {
      const review = ctx.getPendingPlanReview();
      return review?.reviewId === id ? review : undefined;
    };
    return this.#answer(escalation, message, connection, {
      isPending: () => find() !== undefined,
      parsed: parsePlanReply(message.text, planChoices(find())),
      resolve: ({ choice, feedback }: PlanReply) =>
        ctx.resolvePlanReview(id, choice, feedback ? { feedback } : undefined),
    });
  }

  async #answer<T>(
    escalation: EscalationRecord,
    message: IncomingMessage,
    connection: Connection,
    prompt: { isPending: () => boolean; parsed: Parsed<T>; resolve: (value: T) => boolean },
  ): Promise<InboundReplyResult> {
    const id = escalation.interactionId ?? "";
    const { isPending, parsed, resolve } = prompt;
    if (!isPending()) {
      await close(connection, escalation);
      return { outcome: "delivered" };
    }
    if (!parsed.ok) return { outcome: "validation_error", hint: parsed.hint };

    // OMP reports the answer as resolved, possibly before `resolve` returns.
    this.#answering.add(id);
    try {
      if (resolve(parsed.value) !== true) {
        if (isPending()) {
          return {
            outcome: "validation_error",
            hint: "OMP didn't accept that answer. Answer in your OMP terminal.",
          };
        }
        await close(connection, escalation);
        return { outcome: "delivered" };
      }
      this.#forget(id);
      this.#runtime.logger.info("answered a prompt from Colibri", {
        id,
        responder: message.authorDid,
      });
      // The reply itself gets the reaction.
      await connection.coordinator.resolveEscalation(escalation.escalationRkey, { react: false });
      return { outcome: "delivered" };
    } finally {
      this.#answering.delete(id);
    }
  }

  /**
   * Resolves once the agent has the reply. In an idle session, `sendUserMessage`
   * only returns after the whole turn. Until then the reply would count as
   * undelivered, so a crash would repeat it and catching up on others would wait.
   */
  async #sendToAgent(
    match: InboundMatch,
    message: IncomingMessage,
    connection: Connection,
  ): Promise<InboundReplyResult> {
    const { images, notes } = await stageOmpInboundAttachments(
      connection.client,
      this.#runtime.session,
      message,
      (msg, fields) => this.#runtime.logger.warn(msg, fields),
    );
    const text = formatInboundPrompt(match, message, { attachmentNotes: notes });
    const payload = images.length > 0 ? [{ type: "text" as const, text }, ...images] : text;
    let admit = () => {};
    const admitted = new Promise<void>((resolve) => {
      admit = resolve;
    });
    const delivery: Delivery = { text, prepared: false, admit };
    this.#deliveries.add(delivery);
    try {
      await Promise.race([this.#pi.sendUserMessage(payload, { deliverAs: "aside" }), admitted]);
      return { outcome: "delivered" };
    } catch (error) {
      this.#hasUndelivered = true;
      const dropped = error instanceof Error && error.name === "PromptDroppedError";
      this.#runtime.logger.warn(
        dropped ? "OMP dropped a reply, trying again later" : "couldn't hand a reply to the agent",
        { message: message.uri, error: errorMessage(error) },
      );
      throw error;
    } finally {
      this.#deliveries.delete(delivery);
    }
  }

  /** OMP is preparing a turn with this prompt. It can still drop it. */
  onTurnPreparing(prompt: string): void {
    for (const delivery of this.#deliveries) {
      if (prompt.includes(delivery.text)) delivery.prepared = true;
    }
  }

  onTurnStarted(): void {
    for (const delivery of this.#deliveries) if (delivery.prepared) delivery.admit();
  }

  /** Whether the agent still lacks a reply that Colibri has delivered here. */
  get isMissingReplies(): boolean {
    return this.#hasUndelivered || this.#deliveries.size > 0;
  }

  /** Whether replies failed to reach the agent since the last call. */
  takeUndelivered(): boolean {
    const had = this.#hasUndelivered;
    this.#hasUndelivered = false;
    return had;
  }
}

const close = (connection: Connection, { escalationRkey }: EscalationRecord): Promise<boolean> =>
  connection.coordinator.resolveEscalation(escalationRkey, { note: RESOLVED_IN_OMP });

// Approvals ----------------------------------------------------------------------------

const APPROVAL_COMMANDS: Record<ApprovalAnswer, string> = {
  once: "`allow` to allow this once",
  session: "`allow session` to allow it for the rest of the session",
  deny: "`deny` to refuse",
};
const APPROVAL_WORDS: ReadonlyMap<string, ApprovalAnswer> = new Map<string, ApprovalAnswer>([
  ["allow", "once"],
  ["allow once", "once"],
  ["once", "once"],
  ["allow session", "session"],
  ["allow for session", "session"],
  ["session", "session"],
  ["deny", "deny"],
]);

const approvalAnswers = (
  event: Pick<ToolApprovalRequestedEvent, "prompt"> | undefined,
  allowSession: boolean,
): ApprovalAnswer[] =>
  allowSession && event?.prompt.session ? ["once", "session", "deny"] : ["once", "deny"];

const approvalInstructions = (answers: readonly ApprovalAnswer[]): string =>
  `Reply with ${answers.map((answer) => APPROVAL_COMMANDS[answer]).join(", or ")}.`;

const withoutMentions = (text: string): string => text.trim().replace(/^(?:@\S+\s+)+/, "");

/** Accepts only the exact commands, so no sentence is ever mistaken for consent. */
function parseApproval(text: string, answers: readonly ApprovalAnswer[]): Parsed<ApprovalAnswer> {
  const command = withoutMentions(text)
    .replace(/^[`"']+|[`"'.!]+$/g, "")
    .replace(/[\s_-]+/g, " ")
    .trim()
    .toLowerCase();
  const answer = APPROVAL_WORDS.get(command);
  if (answer && answers.includes(answer)) return { ok: true, value: answer };
  const why = answer
    ? `\`${command}\` isn't available here.`
    : "That isn't an answer to this approval.";
  return { ok: false, hint: `${why} ${approvalInstructions(answers)}` };
}

function describeApproval(
  event: ToolApprovalRequestedEvent,
  title: string | undefined,
  allowSession: boolean,
): Prompt {
  const what = [
    `${agentName(title)} needs approval to use ${literal(event.toolName)}.`,
    content(event.prompt.full),
    ...(event.reason ? [`Given reason: ${literal(excerpt(redactSecrets(event.reason), 1_000))}`] : []),
  ];
  if (!event.answerable) {
    return { kind: "omp_ui_only", markdown: [...what, UI_ONLY_HINT].join("\n\n") };
  }
  return {
    kind: "omp_approval",
    markdown: [...what, approvalInstructions(approvalAnswers(event, allowSession))].join("\n\n"),
  };
}

// Plan reviews ---------------------------------------------------------------------------

interface PlanReply {
  choice: PlanChoice;
  feedback?: string;
}

const PLAN_COMMANDS: Record<PlanChoice, string> = {
  execute: "`execute` to carry it out",
  compact: "`compact` to compact the context and carry it out",
  keep: "`keep` to carry it out with the current context",
  refine: "`refine: <feedback>` to ask for changes, with your feedback",
};

const isPlanChoice = (id: string): id is PlanChoice => Object.hasOwn(PLAN_COMMANDS, id);

/** What can be chosen from Colibri. Saving answers nothing: the review stays open. */
const planChoices = (event: Pick<PlanReviewRequestedEvent, "options"> | undefined): PlanChoice[] =>
  (event?.options ?? [])
    .filter((option) => !option.disabled)
    .map((option) => option.id)
    .filter(isPlanChoice);

const planInstructions = (choices: readonly PlanChoice[]): string =>
  choices.length > 0
    ? `Reply with ${choices.map((choice) => PLAN_COMMANDS[choice]).join(", or ")}.`
    : "Answer this review in your OMP terminal.";

function parsePlanReply(text: string, choices: readonly PlanChoice[]): Parsed<PlanReply> {
  const reject = (why: string) => ({ ok: false, hint: `${why} ${planInstructions(choices)}` }) as const;
  const reply = withoutMentions(text).replace(/^`([^`]*)`[.!]?$/, "$1").trim();

  const refine = /^refine(?:\s*:|\s|$)([\s\S]*)$/i.exec(reply);
  const choice = refine ? "refine" : reply.replace(/[.!]+$/, "").toLowerCase();
  if (choice === "save") return reject("A plan can only be saved in OMP.");
  if (!isPlanChoice(choice)) return reject("That isn't an answer to this plan review.");
  if (!choices.includes(choice)) return reject(`\`${choice}\` isn't available here.`);
  if (!refine) return { ok: true, value: { choice } };

  const feedback = refine[1]?.trim();
  return feedback
    ? { ok: true, value: { choice, feedback } }
    : reject("`refine` needs your feedback.");
}

function describePlan(event: PlanReviewRequestedEvent, title: string | undefined): Prompt {
  return {
    kind: "omp_plan_review",
    markdown: [
      `${agentName(title)} has a plan to review: ${literal(excerpt(redactSecrets(event.title), 200))}`,
      content(event.planContent),
      planInstructions(planChoices(event)),
    ].join("\n\n"),
  };
}

// Text ---------------------------------------------------------------------------------------

const sessionTitle = (ctx: ExtensionContext): string | undefined =>
  ctx.sessionManager.getSessionName();

const agentName = (title: string | undefined): string =>
  title ? `The agent in "${literal(excerpt(redactSecrets(title), 200))}"` : "An agent";

/** What is being decided, as written. A cut is pointed out, so nobody approves an unseen rest. */
function content(text: string): string {
  // Before the cut, which could leave half a secret that no longer looks like one.
  const whole = redactSecrets(text).trim();
  const shown = excerpt(whole, MAX_SUBJECT_BYTES);
  const cut =
    shown === whole ? "" : "\n**This is cut off. Read the rest in OMP before you allow it.**";
  return `${codeBlock(shown)}${cut}`;
}
