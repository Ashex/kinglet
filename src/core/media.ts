import { basename, extname } from "node:path";

/** Matches Colibri's `MAX_ATTACHMENTS` per message. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 10;
/** Cap on files uploaded from a host, safely under BB's 35 MB and Colibri's 75 MiB limits. */
export const MAX_OUTBOUND_FILE_BYTES = 25 * 1024 * 1024;
/** Cap on each attachment downloaded from Colibri to protect host memory and disk. */
export const MAX_INBOUND_FILE_BYTES = 25 * 1024 * 1024;
/** Larger raster images are saved to disk rather than base64-inlined into OMP prompts. */
export const MAX_INBOUND_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".html": "text/html",
  ".xml": "application/xml",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
};

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "image/bmp": ".bmp",
  "image/avif": ".avif",
  "image/svg+xml": ".svg",
  "application/pdf": ".pdf",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "application/json": ".json",
  "text/csv": ".csv",
  "application/zip": ".zip",
  "application/gzip": ".gz",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/mpeg": ".mp3",
  "audio/wav": ".wav",
  "audio/ogg": ".ogg",
};

/** Whether a MIME type is a raster image safe to pass inline to vision models. */
export const isInlineImageMime = (mimeType: string): boolean =>
  INLINE_IMAGE_MIMES.has(normalizeMime(mimeType));

/** Confirms the bytes themselves start with a supported raster image signature. */
export const isVerifiedInlineImage = (bytes: Uint8Array, mimeType: string): boolean => {
  const sniffed = sniffMagicBytes(bytes);
  return sniffed !== null && INLINE_IMAGE_MIMES.has(sniffed) && sniffed === normalizeMime(mimeType);
};

export const normalizeMime = (mimeType: string | undefined | null): string =>
  (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

/** Sniffs magic bytes for common binary formats, falling back to extension and hint. */
export function detectMimeType(
  bytes: Uint8Array,
  filename?: string | null,
  hint?: string | null,
): string {
  const sniffed = sniffMagicBytes(bytes);
  if (sniffed) return sniffed;

  const normalizedHint = normalizeMime(hint);
  if (normalizedHint && normalizedHint !== "application/octet-stream") return normalizedHint;

  if (filename) {
    const mapped = EXT_TO_MIME[extname(filename).toLowerCase()];
    if (mapped) return mapped;
  }
  return "application/octet-stream";
}

function sniffMagicBytes(b: Uint8Array): string | null {
  if (
    b.length >= 8 &&
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  ) {
    return "image/png";
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    b.length >= 6 &&
    b[0] === 0x47 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x38 &&
    (b[4] === 0x37 || b[4] === 0x39) &&
    b[5] === 0x61
  ) {
    return "image/gif";
  }
  if (
    b.length >= 12 &&
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return "image/webp";
  }
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
  if (b.length >= 5 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 && b[4] === 0x2d) {
    return "application/pdf";
  }
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (b[2] === 0x03 || b[2] === 0x05)) {
    return "application/zip";
  }
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return "application/gzip";
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    return "video/webm";
  }
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    return "video/mp4";
  }
  return null;
}

/** Keeps an attachment name safe for local filesystems and adds an extension when missing. */
export function sanitizeFilename(
  name: string | null | undefined,
  mimeType: string,
  index = 0,
): string {
  const leaf = basename((name ?? "").replace(/\\/g, "/"))
    .replace(/[\p{C}/\\:*?"<>|]/gu, "_")
    .replace(/^\.+/, "")
    .trim();
  const base = leaf === "" || leaf === "." || leaf === ".." ? `attachment-${index + 1}` : leaf;
  const trimmed = base.length > 120 ? `${base.slice(0, 100)}${extname(base).slice(0, 20)}` : base;
  if (extname(trimmed) !== "") return trimmed;
  const ext = MIME_TO_EXT[normalizeMime(mimeType)];
  return ext ? `${trimmed}${ext}` : trimmed;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Reads a Fetch `Response` into bytes, aborting if it exceeds `maxBytes`. */
export async function readBoundedResponse(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    void response.body?.cancel();
    throw new Error(`attachment exceeds ${formatByteSize(maxBytes)} limit`);
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`attachment exceeds ${formatByteSize(maxBytes)} limit`);
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`attachment exceeds ${formatByteSize(maxBytes)} limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
