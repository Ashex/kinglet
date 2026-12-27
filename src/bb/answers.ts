import type { PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import { redactSecrets } from "../core/index.js";
import { excerpt, literal } from "./markdown.js";

export type Interaction = PluginThreadEventPayloads["interaction.pending"]["interaction"];
type Payload = Interaction["payload"];
export type ApprovalPayload = Extract<Payload, { availableDecisions: unknown }>;
export type QuestionPayload = Extract<Payload, { questions: unknown }>;
export type Question = QuestionPayload["questions"][number];
export type Decision = ApprovalPayload["availableDecisions"][number];
export type Answers = Record<string, { selected: string[]; freeText?: string }>;

type Parsed<T> = { ok: true; value: T } | { ok: false; hint: string };

const failed = (hint: string) => ({ ok: false, hint }) as const;

// Approvals --------------------------------------------------------------------

const COMMANDS: Record<Decision, string> = {
  allow_once: "`allow` to allow this once",
  allow_for_session: "`allow session` to allow it for the rest of the session",
  deny: "`deny` to refuse",
};

const DECISIONS: ReadonlyMap<string, Decision> = new Map<string, Decision>([
  ["allow", "allow_once"],
  ["allow once", "allow_once"],
  ["allow session", "allow_for_session"],
  ["allow for session", "allow_for_session"],
  ["deny", "deny"],
]);

/** The decisions that can be made from Colibri. */
export const remoteDecisions = (
  { availableDecisions }: ApprovalPayload,
  allowSession: boolean,
): Decision[] =>
  (["allow_once", "allow_for_session", "deny"] as const).filter(
    (decision) =>
      availableDecisions.includes(decision) && (decision !== "allow_for_session" || allowSession),
  );

export const approvalInstructions = (decisions: readonly Decision[]): string =>
  `Reply with ${decisions.map((decision) => COMMANDS[decision]).join(", or ")}.`;

/** Accepts only the exact commands, so no sentence is ever mistaken for consent. */
export function parseDecision(text: string, decisions: readonly Decision[]): Parsed<Decision> {
  const command = text
    .trim()
    .replace(/^(?:@\S+\s+)+/, "")
    .replace(/^[`"']+|[`"'.!]+$/g, "")
    .replace(/[\s_-]+/g, " ")
    .trim()
    .toLowerCase();
  const decision = DECISIONS.get(command);
  if (decision && decisions.includes(decision)) return { ok: true, value: decision };

  const why = decision
    ? `\`${command}\` isn't available here.`
    : "That isn't an answer to this approval.";
  return failed(`${why} ${approvalInstructions(decisions)}`);
}

// Questions --------------------------------------------------------------------

/** Lists questions and options with literal numbers, because Colibri drops those of lists. */
export function renderQuestions(questions: readonly Question[]): string {
  return questions
    .map((question, index) => {
      const rules = [
        question.required ? "required" : "optional",
        ...(question.options?.length ? [question.multiSelect ? "pick any" : "pick one"] : []),
        ...(question.allowFreeText ? ["your own words are fine"] : []),
      ];
      const number = questions.length > 1 ? `**${index + 1}:** ` : "";
      return [
        `${number}${literal(redactSecrets(question.prompt))} (${rules.join(", ")})`,
        ...(question.options ?? []).map(({ label, description }, option) => {
          const detail = description ? ` — ${literal(excerpt(redactSecrets(description), 300))}` : "";
          return `**#${option + 1}** ${literal(redactSecrets(label))}${detail}`;
        }),
      ].join("\n");
    })
    .join("\n\n");
}

export function questionInstructions(questions: readonly Question[]): string {
  const [first] = questions;
  if (questions.length === 1 && first) return `Reply with ${howToAnswer(first)}.`;
  const example = questions
    .map((question, index) => `\`${index + 1}: ${exampleAnswer(question)}\``)
    .join("\n");
  return `Reply with one line for each question, for example:\n${example}`;
}

function howToAnswer({ options, multiSelect, allowFreeText }: Question): string {
  if (!options?.length) return "your answer";
  const pick = multiSelect
    ? "the numbers or labels of your choices, separated by commas, such as `1, 2`"
    : "the number or label of one option, such as `1`";
  return allowFreeText ? `${pick}, or answer in your own words` : pick;
}

function exampleAnswer({ options, multiSelect }: Question): string {
  if (!options?.length) return "your answer";
  return multiSelect && options.length > 1 ? "1, 2" : "1";
}

/** Reads one answer, or one `1: ...` line for each question. */
export function parseAnswers(text: string, questions: readonly Question[]): Parsed<Answers> {
  const again = questionInstructions(questions);
  const sections = splitAnswers(text, questions.length);
  if (!sections.ok) return failed(`${sections.hint} ${again}`);

  const answers: Answers = {};
  for (const [index, question] of questions.entries()) {
    const where = questions.length > 1 ? `Question ${index + 1}: ` : "";
    const raw = sections.value.get(index)?.trim() ?? "";
    if (raw === "") {
      if (question.required) return failed(`${where}an answer is required. ${again}`);
      continue;
    }
    const answer = parseAnswer(raw, question);
    if (!answer.ok) return failed(`${where}${answer.hint} ${again}`);
    answers[question.id] = answer.value;
  }
  if (Object.keys(answers).length === 0) return failed(`That reply has no answer. ${again}`);
  return { ok: true, value: answers };
}

function splitAnswers(text: string, count: number): Parsed<Map<number, string>> {
  const prefix = /^\s*q?(\d{1,3})\s*:\s*(.*)$/i;
  if (count === 1) {
    const match = prefix.exec(text.trim().split("\n")[0] ?? "");
    const isPrefixed = match?.[1] === "1";
    return {
      ok: true,
      value: new Map([[0, isPrefixed ? text.replace(/^\s*q?1\s*:/i, "") : text]]),
    };
  }

  const answers = new Map<number, string>();
  let current: number | null = null;
  for (const line of text.split("\n")) {
    const match = prefix.exec(line);
    if (match) {
      const index = Number(match[1]) - 1;
      if (index < 0 || index >= count) return failed(`There is no question ${match[1]}.`);
      if (answers.has(index)) return failed(`Question ${match[1]} is answered twice.`);
      answers.set(index, match[2] ?? "");
      current = index;
    } else if (current !== null) {
      answers.set(current, `${answers.get(current)}\n${line}`);
    } else if (line.trim() !== "") {
      return failed(`There are ${count} questions, so each answer needs its number.`);
    }
  }
  return { ok: true, value: answers };
}

function parseAnswer(raw: string, question: Question): Parsed<Answers[string]> {
  const options = question.options ?? [];
  const whole = matchOption(raw, options);
  if (whole === AMBIGUOUS) return failed(ambiguous(raw));
  if (whole !== null) return { ok: true, value: { selected: [whole] } };

  const parts = raw
    .split(/[,\n]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const matches = parts.map((part) => matchOption(part, options));
  if (matches.length > 0 && !matches.includes(null)) {
    const unclear = matches.indexOf(AMBIGUOUS);
    if (unclear !== -1) return failed(ambiguous(parts[unclear] ?? raw));
    const selected = [...new Set(matches.filter((match) => typeof match === "string"))];
    if (selected.length > 1 && !question.multiSelect) return failed("pick only one option.");
    return { ok: true, value: { selected } };
  }

  if (question.allowFreeText) return { ok: true, value: { selected: [], freeText: raw } };
  const unknown = parts[matches.indexOf(null)] ?? raw;
  return failed(`"${literal(excerpt(unknown, 80))}" isn't one of the options.`);
}

const ambiguous = (text: string): string =>
  `"${literal(excerpt(text, 80))}" could mean more than one option. Write \`#2\` for the second one.`;

const AMBIGUOUS = Symbol("ambiguous");

/**
 * The value of the option meant by its number, value or label. A number that is
 * also another option's label is ambiguous unless written as `#2`.
 */
function matchOption(
  text: string,
  options: NonNullable<Question["options"]>,
): string | typeof AMBIGUOUS | null {
  const number = /^(#?)(\d{1,4})$/.exec(text);
  const byNumber = number ? options[Number(number[2]) - 1]?.value : undefined;
  if (number?.[1] && byNumber !== undefined) return byNumber;

  const exact = options.filter(({ value, label }) => value === text || label === text);
  const named =
    exact.length > 0
      ? exact
      : options.filter(({ label }) => label.toLowerCase() === text.toLowerCase());
  const found = new Set(named.map(({ value }) => value));
  if (byNumber !== undefined) found.add(byNumber);

  if (found.size > 1) return AMBIGUOUS;
  return [...found][0] ?? null;
}
