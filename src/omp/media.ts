import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import {
  type ColibriClientLike,
  type IncomingMessage,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_INBOUND_FILE_BYTES,
  MAX_INBOUND_INLINE_IMAGE_BYTES,
  MAX_OUTBOUND_FILE_BYTES,
  type OutgoingFile,
  detectMimeType,
  formatByteSize,
  isVerifiedInlineImage,
} from "../core/index.js";
import { errorMessage, writePrivateBytes } from "./files.js";
import type { SessionStore } from "./session-store.js";

export interface FileAttachmentInput {
  path: string;
  alt?: string;
  spoiler?: boolean;
}

export interface OmpImagePart {
  type: "image";
  data: string;
  mimeType: string;
}

/**
 * Loads files requested by an OMP agent, confined strictly to `cwd` and the
 * active session's own received-attachments directory (never credentials or
 * unrelated home/system paths).
 */
export function loadOmpOutgoingFiles(
  cwd: string,
  sessionAttachmentsDir: string | null,
  inputs: readonly FileAttachmentInput[],
): OutgoingFile[] {
  if (inputs.length === 0) return [];
  if (inputs.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`At most ${MAX_ATTACHMENTS_PER_MESSAGE} files can be attached to one message.`);
  }

  const lexicalRoots = [resolve(cwd), ...(sessionAttachmentsDir ? [resolve(sessionAttachmentsDir)] : [])];
  const allowedRoots = [safeRealpath(cwd), sessionAttachmentsDir ? safeRealpath(sessionAttachmentsDir) : null].filter(
    (entry): entry is string => entry !== null,
  );
  if (allowedRoots.length === 0) {
    throw new Error("Working directory does not exist.");
  }

  const out: OutgoingFile[] = [];
  for (const input of inputs) {
    const candidate = resolve(cwd, input.path.trim());
    if (!lexicalRoots.some((root) => isWithin(root, candidate))) {
      throw new Error(`File "${input.path}" must be inside the current working directory.`);
    }
    let realPath: string;
    try {
      realPath = realpathSync(candidate);
    } catch {
      throw new Error(`File "${input.path}" was not found.`);
    }
    if (!allowedRoots.some((root) => isWithin(root, realPath))) {
      throw new Error(`File "${input.path}" must be inside the current working directory.`);
    }
    const stats = statSync(realPath);
    if (!stats.isFile()) throw new Error(`"${input.path}" is not a regular file.`);
    if (stats.size === 0) throw new Error(`File "${input.path}" is empty.`);
    if (stats.size > MAX_OUTBOUND_FILE_BYTES) {
      throw new Error(
        `File "${input.path}" exceeds the ${formatByteSize(MAX_OUTBOUND_FILE_BYTES)} attachment limit.`,
      );
    }
    const bytes = readFileSync(realPath);
    const filename = basename(realPath) || "attachment";
    const mimeType = detectMimeType(bytes, filename);
    out.push({
      file: new File([new Uint8Array(bytes)], filename, { type: mimeType }),
      ...(input.alt ? { alt: input.alt } : {}),
      ...(input.spoiler ? { spoiler: true } : {}),
    });
  }
  return out;
}

/**
 * Downloads inbound Colibri attachments to the session's private attachment
 * directory (`0700`/`0600`). Raster images up to 5 MiB are also returned as
 * inline `ImageContent` parts for `pi.sendUserMessage`.
 */
export async function stageOmpInboundAttachments(
  client: ColibriClientLike,
  session: SessionStore | null,
  message: IncomingMessage,
  warn: (message: string, fields?: Record<string, unknown>) => void,
): Promise<{ images: OmpImagePart[]; notes: string[] }> {
  const { attachments } = message;
  if (attachments.length === 0) return { images: [], notes: [] };
  if (!session) {
    return {
      images: [],
      notes: [
        `(${attachments.length} attachment${attachments.length === 1 ? "" : "s"}, not included here)`,
      ],
    };
  }

  const dir = session.attachmentsDir();
  const safeRkey = message.rkey.replace(/[^a-zA-Z0-9_-]/g, "_") || "msg";
  const images: OmpImagePart[] = [];
  const notes: string[] = [];
  const slice = attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);

  for (const [index, attachment] of slice.entries()) {
    try {
      const downloaded = await client.downloadAttachment(attachment, {
        maxBytes: MAX_INBOUND_FILE_BYTES,
      });
      const savedPath = join(dir, `${safeRkey}-${index + 1}-${downloaded.name}`);
      writePrivateBytes(savedPath, downloaded.bytes);
      const altSuffix = attachment.alt?.trim() ? ` — alt: ${attachment.alt.trim()}` : "";

      if (
        isVerifiedInlineImage(downloaded.bytes, downloaded.mimeType) &&
        downloaded.bytes.byteLength <= MAX_INBOUND_INLINE_IMAGE_BYTES
      ) {
        images.push({
          type: "image",
          data: Buffer.from(downloaded.bytes).toString("base64"),
          mimeType: downloaded.mimeType,
        });
        notes.push(`[file: ${savedPath}${altSuffix}]`);
      } else {
        notes.push(
          `[file: ${savedPath} (${downloaded.mimeType}, ${formatByteSize(downloaded.bytes.byteLength)})${altSuffix}]`,
        );
      }
    } catch (error) {
      const label = attachment.name ?? `attachment-${index + 1}`;
      warn("couldn't stage an inbound Colibri attachment", {
        name: label,
        error: errorMessage(error),
      });
      notes.push(`(attachment ${label} unavailable: ${errorMessage(error)})`);
    }
  }

  if (attachments.length > slice.length) {
    notes.push(`(${attachments.length - slice.length} extra attachment(s) omitted)`);
  }
  return { images, notes };
}

const safeRealpath = (directory: string): string | null => {
  try {
    return realpathSync(directory);
  } catch {
    return null;
  }
};

const isWithin = (root: string, target: string): boolean =>
  target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
