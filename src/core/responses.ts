import { truncateUtf8, utf8Length } from "./facets.js";
import type { CoordinatorStore, InboundResponseRecord } from "./types.js";

const DEFAULT_LISTED_RESPONSES = 20;
const MAX_TEXT_BYTES = 2_000;
const MAX_TOTAL_TEXT_BYTES = 24_000;

/** Does what `ColibriCoordinator.listResponses` does, for a host that isn't connected. */
export function listStoredResponses(
  store: CoordinatorStore,
  scopeKey: string,
  { target, limit = DEFAULT_LISTED_RESPONSES }: { target?: string; limit?: number } = {},
): InboundResponseRecord[] {
  if (!target) return store.listResponses(scopeKey, { limit });
  const key = store.getReplyAlias(target)?.targetRkey ?? target;
  const root = store.getEscalation(key) ?? store.getAnchor(key);
  const targetRkey =
    root?.scopeKey === scopeKey ? key : store.getResponse(scopeKey, target)?.targetRkey;
  if (!targetRkey) {
    throw new Error(`No response, escalation, or update with key "${target}" belongs to this thread.`);
  }
  return store.listResponses(scopeKey, { targetRkey, limit });
}

/** Lists responses for an agent. The more there are, the less of each text is shown. */
export function formatResponses(
  store: Pick<CoordinatorStore, "getEscalation">,
  responses: readonly InboundResponseRecord[],
): string {
  if (responses.length === 0) return "No responses received for this thread.";
  const maxBytes = Math.min(MAX_TEXT_BYTES, Math.floor(MAX_TOTAL_TEXT_BYTES / responses.length));
  return responses.map((response) => formatResponse(store, response, maxBytes)).join("\n\n");
}

function formatResponse(
  store: Pick<CoordinatorStore, "getEscalation">,
  response: InboundResponseRecord,
  maxBytes: number,
): string {
  const { authorHandle, authorDid, targetKind, targetRkey, attachmentCount } = response;
  const author =
    authorHandle && authorHandle !== "handle.invalid" ? `@${authorHandle}` : authorDid;
  const state =
    targetKind === "escalation"
      ? ` [${store.getEscalation(targetRkey)?.status === "open" ? "open" : "resolved"}]`
      : "";
  const details = [
    `Re: ${targetKind} ${targetRkey}${state}`,
    `#${response.channelName}${response.inThread ? " (thread)" : ""}`,
    ...(attachmentCount > 0
      ? [`${attachmentCount} attachment${attachmentCount === 1 ? "" : "s"}`]
      : []),
  ];
  // Indented, so that no message can pass for another response.
  const text = excerpt(response.text, maxBytes).replace(/\r\n?|[\n\u2028\u2029]/g, "\n  ");
  return [
    onOneLine(`${response.responseId} from ${author} at ${response.createdAt}`),
    onOneLine(details.join(" | ")),
    ...(text ? [`  ${text}`] : []),
  ].join("\n");
}

const onOneLine = (text: string): string => text.replace(/[\s\p{C}]+/gu, " ");

function excerpt(text: string, maxBytes: number): string {
  const trimmed = text.trim();
  return utf8Length(trimmed) <= maxBytes ? trimmed : `${truncateUtf8(trimmed, maxBytes).trimEnd()}…`;
}
