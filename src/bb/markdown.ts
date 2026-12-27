import { truncateUtf8, utf8Length } from "../core/index.js";

/** Text that must show up exactly as written, on one line. */
export const literal = (text: string): string =>
  text.trim().replace(/\s+/g, " ").replace(/[!-/:-@[-`{-~]/g, "\\$&");

/** A code block the content can't close early. */
export function codeBlock(content: string): string {
  const longestRun = Math.max(2, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longestRun + 1);
  return `${fence}\n${content}\n${fence}`;
}

/** Shortens text, and says so. */
export function excerpt(text: string, maxBytes: number): string {
  const trimmed = text.trim();
  return utf8Length(trimmed) <= maxBytes ? trimmed : `${truncateUtf8(trimmed, maxBytes).trimEnd()}…`;
}
