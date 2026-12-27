import { createHash } from "node:crypto";
import {
  type Facet,
  LITERAL_SHORTCODE_FEATURE,
  type TimestampStyle,
  parseMarkdown,
} from "@colibri-social/lib";

/** The most UTF-8 bytes a Colibri message's text can hold. */
export const MAX_MESSAGE_BYTES = 2048;
/** The most UTF-8 bytes a channel name can hold. */
export const MAX_CHANNEL_NAME_BYTES = 32;

const FACET_TYPE = "social.colibri.beta.richtext.facet";
const MAX_CODEBLOCK_LANG_BYTES = 32;
/** Below this much room beside the header, the body starts in its own message. */
const MIN_FIRST_CHUNK_BYTES = 64;

type Feature = Facet["features"][number];

/** An inline chip, or literal text that must not be read as markdown. */
export type RichToken =
  | { kind: "mention"; did: string; label: string }
  | { kind: "role"; role: string; label: string }
  | { kind: "channel"; channel: string; label: string }
  | { kind: "time"; datetime: string; style?: TimestampStyle; label: string }
  | { kind: "text"; label: string };

/** Markdown source, or a token. */
export type RichPart = string | RichToken;

export interface RichMessage {
  text: string;
  facets: Facet[];
  suppressedEmbeds: string[];
}

export const utf8Length = (text: string): number => Buffer.byteLength(text, "utf8");

/** Cuts `text` to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Length(text) <= maxBytes) return text;

  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += utf8Length(char);
    if (bytes > maxBytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

/**
 * Turns a project name into a channel name of at most 32 bytes. Names that need
 * truncation, or that have no Latin letters or digits, end in a hash so that
 * different projects keep different channels.
 */
export function slugifyProjectChannel(name: string, prefix = "proj-"): string {
  const slug = name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  const room = MAX_CHANNEL_NAME_BYTES - utf8Length(prefix);
  if (room < 6) throw new RangeError(`channel prefix ${JSON.stringify(prefix)} is too long`);
  if (slug && slug.length <= room) return prefix + slug;

  const hash = createHash("sha256").update(slug || name).digest("hex").slice(0, 4);
  const head = slug.slice(0, room - hash.length - 1).replace(/-+$/, "");
  return prefix + (head ? `${head}-${hash}` : hash);
}

// ---------------------------------------------------------------------------
// Rich text
// ---------------------------------------------------------------------------

/**
 * Compiles markdown and tokens into message text and facets.
 *
 * `parseMarkdown` would read the underscores of `@_alice_` or `@__init__` as
 * emphasis, so each token goes through it as an alphanumeric placeholder and
 * gets its label afterwards.
 */
export function compileRichMessage(parts: readonly RichPart[]): RichMessage {
  const placeholder = placeholderFor(parts.filter((part) => typeof part === "string").join("\n"));
  const tokens: RichToken[] = [];
  const source = parts
    .map((part) => (typeof part === "string" ? part : placeholder(tokens.push(part) - 1)))
    .join("");

  const parsed = parseMarkdown(source, [], { autolink: true, allowLink: isPublishableLink });
  const { text, spans, toNewByte } = restoreLabels(parsed.text, tokens, placeholder);

  const facets: Facet[] = [];
  for (const facet of parsed.facets) {
    const features = facet.features
      .filter((feature) => feature.$type !== LITERAL_SHORTCODE_FEATURE)
      .map((feature) => normalizeFeature(feature, tokens, placeholder));
    if (features.length === 0) continue;
    facets.push(
      makeFacet(toNewByte(facet.index.byteStart), toNewByte(facet.index.byteEnd), features),
    );
  }
  for (const { token, byteStart, byteEnd } of spans) {
    const feature = featureFor(token);
    if (feature) facets.push(makeFacet(byteStart, byteEnd, [feature]));
  }
  facets.sort(
    (a, b) => a.index.byteStart - b.index.byteStart || a.index.byteEnd - b.index.byteEnd,
  );

  const linked = new Set(facets.flatMap((facet) => facet.features.flatMap(linkUri)));
  return {
    text,
    facets,
    suppressedEmbeds: parsed.suppressedEmbeds.filter((uri) => linked.has(uri)),
  };
}

/** Like `compileRichMessage`, with tokens written in the markdown as the keys of `tokenMap`. */
export function formatMarkdownWithTokens(
  rawMarkdown: string,
  tokenMap: Readonly<Record<string, RichToken>>,
): RichMessage {
  // Longest first, so a key that contains another key wins.
  const keys = Object.keys(tokenMap)
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (keys.length === 0) return compileRichMessage([rawMarkdown]);

  const pattern = new RegExp(`(${keys.map(escapeRegExp).join("|")})`, "g");
  // Splitting on one capture group puts every matched key at an odd index.
  const parts = rawMarkdown
    .split(pattern)
    .map((piece, index) => (index % 2 === 1 ? (tokenMap[piece] ?? piece) : piece));
  return compileRichMessage(parts);
}

type Placeholder = (index: number) => string;

/**
 * Parsing can join letters that markers or a link's address keep apart in the
 * source. The hash covers what checking the letters can't: no text contains its own.
 */
function placeholderFor(source: string): Placeholder {
  const letters = source.replace(/[^A-Za-z0-9]/g, "");
  let stem = `COLIBRITOKEN${createHash("sha256").update(source).digest("hex").slice(0, 16)}N`;
  while (letters.includes(stem)) stem += "Q";
  return (index) => `${stem}${index}X`;
}

const labelOf = (token: RichToken): string => token.label.replace(/\s+/g, " ").trim() || "?";

function restoreLabels(parsed: string, tokens: readonly RichToken[], placeholder: Placeholder) {
  const spans: { token: RichToken; byteStart: number; byteEnd: number }[] = [];
  const edits: { oldStart: number; oldEnd: number; newStart: number; newEnd: number }[] = [];
  let text = "";
  let cursor = 0;
  let oldByte = 0;
  let newByte = 0;

  // Placeholders keep their source order, because parsing only removes text.
  for (const [index, token] of tokens.entries()) {
    const marker = placeholder(index);
    const at = parsed.indexOf(marker, cursor);
    if (at === -1) continue;

    const between = parsed.slice(cursor, at);
    const label = labelOf(token);
    const oldStart = oldByte + utf8Length(between);
    const newStart = newByte + utf8Length(between);
    oldByte = oldStart + utf8Length(marker);
    newByte = newStart + utf8Length(label);
    text += between + label;
    cursor = at + marker.length;

    edits.push({ oldStart, oldEnd: oldByte, newStart, newEnd: newByte });
    spans.push({ token, byteStart: newStart, byteEnd: newByte });
  }
  text += parsed.slice(cursor);

  const toNewByte = (byte: number): number => {
    let delta = 0;
    for (const edit of edits) {
      if (byte <= edit.oldStart) break;
      if (byte < edit.oldEnd) return edit.newEnd;
      delta = edit.newEnd - edit.oldEnd;
    }
    return byte + delta;
  };

  return { text, spans, toNewByte };
}

function featureFor(token: RichToken): Feature | null {
  switch (token.kind) {
    case "mention":
      return { $type: `${FACET_TYPE}#mention`, did: token.did } as Feature;
    case "role":
      return { $type: `${FACET_TYPE}#role`, role: token.role } as Feature;
    case "channel":
      return { $type: `${FACET_TYPE}#channel`, channel: token.channel } as Feature;
    case "time":
      return {
        $type: `${FACET_TYPE}#time`,
        datetime: token.datetime,
        ...(token.style ? { style: token.style } : {}),
      } as Feature;
    case "text":
      return null;
  }
}

function normalizeFeature(
  feature: Feature,
  tokens: readonly RichToken[],
  placeholder: Placeholder,
): Feature {
  if ("lang" in feature && typeof feature.lang === "string") {
    return { ...feature, lang: truncateUtf8(feature.lang, MAX_CODEBLOCK_LANG_BYTES) };
  }
  if ("uri" in feature && typeof feature.uri === "string") {
    const uri = tokens.reduce(
      (value, token, index) =>
        value.replaceAll(placeholder(index), () => encodeURIComponent(labelOf(token))),
      feature.uri as string,
    );
    return { ...feature, uri } as Feature;
  }
  return feature;
}

function makeFacet(byteStart: number, byteEnd: number, features: Feature[]): Facet {
  return {
    $type: FACET_TYPE,
    index: { $type: `${FACET_TYPE}#byteSlice`, byteStart, byteEnd },
    features,
  };
}

const linkUri = (feature: Feature): string[] =>
  feature.$type === `${FACET_TYPE}#link` && "uri" in feature ? [String(feature.uri)] : [];

/** Link facets need absolute URIs. Relative links, such as file paths, stay plain text. */
const isPublishableLink = (_label: string, uri: string): boolean => {
  return /^https?:\/\//i.test(uri) ? URL.canParse(uri) : /^at:(?:\/\/|space\/)\S+$/.test(uri);
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------------------------------------------------------------------------
// Chunking
// ---------------------------------------------------------------------------

export interface ChunkOptions {
  /** Placed above the body in the first message, and counted against its size. */
  header?: readonly RichPart[];
}

/**
 * Splits markdown into messages of at most `maxBytes` of text each. Splits fall
 * between paragraphs when possible, then lines, then words. A code block that
 * spans messages is closed and reopened, so each message parses on its own.
 */
export function chunkMarkdownMessages(
  bodyMarkdown: string,
  maxBytes = MAX_MESSAGE_BYTES,
  options: ChunkOptions = {},
): RichMessage[] {
  const header = options.header ?? [];
  const headerBytes = header.length > 0 ? utf8Length(compileRichMessage(header).text) : 0;
  if (headerBytes > maxBytes) {
    throw new RangeError(`message header is ${headerBytes} bytes, the limit is ${maxBytes}`);
  }

  const firstRoom = headerBytes > 0 ? maxBytes - headerBytes - utf8Length("\n\n") : maxBytes;
  const headerAlone = firstRoom < Math.min(MIN_FIRST_CHUNK_BYTES, maxBytes);
  const chunks = splitMarkdown(bodyMarkdown, headerAlone ? maxBytes : firstRoom, maxBytes);

  const sources: RichPart[][] = chunks.map((chunk) => [chunk]);
  if (header.length > 0) {
    if (headerAlone || sources.length === 0) sources.unshift([...header]);
    else sources[0] = [...header, "\n\n", ...(sources[0] ?? [])];
  }
  return sources.map(compileRichMessage).filter((message) => message.text.trim() !== "");
}

interface Fence {
  /** Quote markers, list markers and indentation before the fence. */
  lead: string;
  marker: string;
  lang: string;
}

type Block =
  | { kind: "prose"; lines: string[] }
  | { kind: "blank"; lines: string[] }
  | { kind: "fence"; fence: Fence; lines: string[] };

// Each space can only match in one place, which keeps long blank runs linear.
const FENCE_OPEN =
  /^((?:[ \t]*(?:>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t])))*[ \t]*)(`{3,}|~{3,})(.*)$/;
const QUOTE_LEAD = /^ {0,3}>(?: |$)/;

const isQuoted = (fence: Fence): boolean => fence.lead.includes(">");

function openFence(line: string): Fence | null {
  const match = FENCE_OPEN.exec(line);
  if (!match) return null;
  const [, lead = "", marker = "", info = ""] = match;
  if (marker.startsWith("`") && info.includes("`")) return null;
  return { lead, marker, lang: truncateUtf8(info.trim().split(/\s/)[0] ?? "", MAX_CODEBLOCK_LANG_BYTES) };
}

function closesFence(line: string, fence: Fence): boolean {
  const bare = (isQuoted(fence) ? line.replace(/^[ \t>]+/, "") : line).trim();
  return (
    bare.length >= fence.marker.length && bare === (fence.marker[0] ?? "").repeat(bare.length)
  );
}

function toBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  let open: Extract<Block, { kind: "fence" }> | null = null;

  for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (open) {
      if (closesFence(line, open.fence)) {
        open = null;
        continue;
      }
      if (!isQuoted(open.fence) || QUOTE_LEAD.test(line)) {
        open.lines.push(line);
        continue;
      }
      open = null; // A quoted fence ends with its quote.
    }

    const fence = openFence(line);
    if (fence) {
      open = { kind: "fence", fence, lines: [] };
      blocks.push(open);
      continue;
    }

    const kind = line.trim() === "" ? "blank" : "prose";
    const last = blocks.at(-1);
    if (last?.kind === kind) last.lines.push(line);
    else blocks.push({ kind, lines: [line] });
  }
  return blocks;
}

/** Without `inPlace`, the fence drops its list indentation, which only means something below its list item. */
function renderFence(fence: Fence, lines: readonly string[], inPlace: boolean): string {
  const quoted = isQuoted(fence);
  const openLead = inPlace ? fence.lead : quoted ? "> " : "";
  const closeLead = quoted ? "> " : openLead.replace(/\S/g, " ");
  const body = inPlace || quoted ? lines : lines.map((line) => dedent(line, fence.lead.length));
  return [openLead + fence.marker + fence.lang, ...body, closeLead + fence.marker].join("\n");
}

const dedent = (line: string, width: number): string => {
  const indent = /^[ \t]*/.exec(line)?.[0].length ?? 0;
  return line.slice(Math.min(indent, width));
};

function splitMarkdown(markdown: string, firstRoom: number, room: number): string[] {
  const chunks: string[] = [];
  let current = "";

  const limit = () => (chunks.length === 0 ? firstRoom : room);
  const joined = (piece: string) => (current === "" ? piece : `${current}\n${piece}`);
  const fits = (piece: string) => utf8Length(joined(piece)) <= limit();
  const flush = () => {
    if (current.trim() !== "") chunks.push(current.replace(/^\n+|\s+$/g, ""));
    current = "";
  };

  for (const block of toBlocks(markdown)) {
    if (block.kind === "blank") {
      const gap = block.lines.map(() => "").join("\n");
      if (current === "") continue;
      if (fits(gap)) current = joined(gap);
      else flush();
      continue;
    }

    const render = (lines: readonly string[]) =>
      block.kind === "fence"
        ? renderFence(block.fence, lines, current !== "")
        : lines.join("\n");

    if (!fits(render(block.lines)) && current.trim() !== "") {
      // Move the block to a fresh message if it fits there whole.
      const whole =
        block.kind === "fence"
          ? renderFence(block.fence, block.lines, false)
          : block.lines.join("\n");
      if (utf8Length(whole) <= room) flush();
    }
    if (fits(render(block.lines))) {
      current = joined(render(block.lines));
      continue;
    }

    let pending: string[] = [];
    const emit = () => {
      if (pending.length > 0) current = joined(render(pending));
      pending = [];
      flush();
    };
    const queue = [...block.lines].reverse();
    while (queue.length > 0) {
      const line = queue.pop() as string;
      if (fits(render([...pending, line]))) {
        pending.push(line);
        continue;
      }
      if (pending.length > 0 || current.trim() !== "") {
        emit();
        queue.push(line);
        continue;
      }
      // The line alone is too long for an empty message.
      const overhead = utf8Length(render([""]));
      const [head, rest] = splitLine(line, limit() - overhead, block.kind === "fence");
      pending.push(head);
      queue.push(rest);
      emit();
    }
    if (pending.length > 0) current = joined(render(pending));
  }

  flush();
  return chunks;
}

/** Splits a line at the last space that fits, or between code points inside code. */
function splitLine(line: string, maxBytes: number, verbatim: boolean): [string, string] {
  const quote = QUOTE_LEAD.test(line) ? "> " : "";
  const head = truncateUtf8(line, maxBytes);
  if (head.length <= quote.length) {
    throw new RangeError(`cannot split markdown into messages with ${maxBytes} bytes of room`);
  }

  const space = verbatim ? -1 : head.lastIndexOf(" ");
  const breakAtWord = space > head.length / 2;
  const cut = breakAtWord ? space : head.length;
  return [line.slice(0, cut), quote + line.slice(breakAtWord ? cut + 1 : cut)];
}
