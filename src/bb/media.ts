import { basename, isAbsolute, posix, resolve } from "node:path";
import {
  type IncomingAttachment,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_INBOUND_FILE_BYTES,
  MAX_OUTBOUND_FILE_BYTES,
  type OutgoingFile,
  detectMimeType,
  formatByteSize,
  isVerifiedInlineImage,
} from "../core/index.js";
import { type ColibriRuntime, errorMessage } from "./runtime.js";

export interface FileAttachmentInput {
  path: string;
  alt?: string;
  spoiler?: boolean;
}

export type BbAttachmentInputPart =
  | {
      type: "localImage";
      path: string;
      sourceProjectId: string;
    }
  | {
      type: "localFile";
      path: string;
      name: string;
      mimeType: string;
      sizeBytes: number;
      sourceProjectId: string;
    };

interface ConfinedRoot {
  hostId?: string;
  rootPath: string;
}

/**
 * Loads files requested by an agent, confined strictly to the thread's
 * environment workspace(s) and thread storage (`$BB_THREAD_STORAGE`).
 * Works on both local and remote enrolled BB hosts via `bb.sdk.files.read`.
 */
export async function loadBbOutgoingFiles(
  runtime: ColibriRuntime,
  threadId: string,
  inputs: readonly FileAttachmentInput[],
): Promise<OutgoingFile[]> {
  if (inputs.length === 0) return [];
  if (inputs.length > MAX_ATTACHMENTS_PER_MESSAGE) {
    throw new Error(`At most ${MAX_ATTACHMENTS_PER_MESSAGE} files can be attached to one message.`);
  }

  const roots = await resolveThreadRoots(runtime, threadId);
  if (roots.length === 0) {
    throw new Error("Could not locate a workspace or thread storage directory for this thread.");
  }

  const out: OutgoingFile[] = [];
  for (const input of inputs) {
    const { bytes, filename, mimeType } = await readConfinedFile(runtime, roots, input.path);
    out.push({
      file: new File([new Uint8Array(bytes)], filename, { type: mimeType }),
      ...(input.alt ? { alt: input.alt } : {}),
      ...(input.spoiler ? { spoiler: true } : {}),
    });
  }
  return out;
}

/**
 * Downloads inbound Colibri attachments and stages them into BB's project
 * attachment store as native `localImage` / `localFile` prompt parts.
 */
export async function stageBbInboundAttachments(
  runtime: ColibriRuntime,
  threadId: string,
  knownProjectId: string | null,
  attachments: readonly IncomingAttachment[],
): Promise<{ parts: BbAttachmentInputPart[]; notes: string[] }> {
  if (attachments.length === 0) return { parts: [], notes: [] };

  const connection = runtime.connection;
  if (!connection) {
    return {
      parts: [],
      notes: [
        `(${attachments.length} attachment${attachments.length === 1 ? "" : "s"}, unavailable)`,
      ],
    };
  }

  const projectId = await resolveProjectId(runtime, threadId, knownProjectId);
  const attachmentsApi = runtime.bb.sdk.projects?.attachments;
  if (!projectId || typeof attachmentsApi?.upload !== "function") {
    return {
      parts: [],
      notes: [
        `(${attachments.length} attachment${attachments.length === 1 ? "" : "s"}, not included here)`,
      ],
    };
  }

  const parts: BbAttachmentInputPart[] = [];
  const notes: string[] = [];
  const slice = attachments.slice(0, MAX_ATTACHMENTS_PER_MESSAGE);

  for (const [index, attachment] of slice.entries()) {
    try {
      const downloaded = await connection.client.downloadAttachment(attachment, {
        maxBytes: MAX_INBOUND_FILE_BYTES,
      });
      const uploaded = await attachmentsApi.upload({
        projectId,
        clientFile: downloaded.bytes,
        filename: downloaded.name,
        mimeType: downloaded.mimeType,
      });
      if (isVerifiedInlineImage(downloaded.bytes, downloaded.mimeType)) {
        parts.push({ type: "localImage", path: uploaded.path, sourceProjectId: projectId });
        if (attachment.alt?.trim()) {
          notes.push(`[Image alt (${downloaded.name}): ${attachment.alt.trim()}]`);
        }
      } else {
        parts.push({
          type: "localFile",
          path: uploaded.path,
          name: uploaded.name,
          mimeType: downloaded.mimeType,
          sizeBytes: uploaded.sizeBytes,
          sourceProjectId: projectId,
        });
        if (attachment.alt?.trim()) {
          notes.push(`[File note (${downloaded.name}): ${attachment.alt.trim()}]`);
        }
      }
    } catch (error) {
      const label = attachment.name ?? `attachment-${index + 1}`;
      runtime.logger.warn("couldn't stage an inbound Colibri attachment", {
        threadId,
        name: label,
        error: errorMessage(error),
      });
      notes.push(`(attachment ${label} unavailable: ${errorMessage(error)})`);
    }
  }

  if (attachments.length > slice.length) {
    notes.push(`(${attachments.length - slice.length} extra attachment(s) omitted)`);
  }
  return { parts, notes };
}

async function resolveProjectId(
  runtime: ColibriRuntime,
  threadId: string,
  knownProjectId: string | null,
): Promise<string | null> {
  if (knownProjectId) return knownProjectId;
  const cached = runtime.projectIdForThread(threadId);
  if (cached) return cached;
  try {
    const thread = await runtime.bb.sdk.threads.get({ threadId });
    if (thread?.projectId) {
      runtime.noteThreadProject(threadId, thread.projectId);
      return thread.projectId;
    }
  } catch (error) {
    runtime.logger.debug("couldn't look up a thread's project", {
      threadId,
      error: errorMessage(error),
    });
  }
  return null;
}

async function resolveThreadRoots(
  runtime: ColibriRuntime,
  threadId: string,
): Promise<ConfinedRoot[]> {
  const roots: ConfinedRoot[] = [];
  const seen = new Set<string>();
  const add = (hostId: string | undefined, rawPath: string | null | undefined) => {
    if (!rawPath?.trim()) return;
    const rootPath = normalizeRoot(rawPath);
    const key = `${hostId ?? ""}\0${rootPath}`;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ ...(hostId ? { hostId } : {}), rootPath });
  };

  try {
    const thread = await runtime.bb.sdk.threads.get?.({ threadId });
    const envIds = [
      ...(thread?.environmentId ? [thread.environmentId] : []),
      ...(thread?.workEnvironmentIds ?? []),
    ];
    for (const environmentId of new Set(envIds)) {
      try {
        const env = await runtime.bb.sdk.environments.get?.({ environmentId });
        if (!env) continue;
        add(env.hostId, env.path);
        for (const extra of env.additionalPaths ?? []) add(env.hostId, extra.path);
      } catch (error) {
        runtime.logger.debug("couldn't inspect a thread environment", {
          environmentId,
          error: errorMessage(error),
        });
      }
    }
  } catch (error) {
    runtime.logger.debug("couldn't inspect thread for file roots", {
      threadId,
      error: errorMessage(error),
    });
  }

  try {
    const storage = await runtime.bb.sdk.threads.storageLocation?.({ threadId });
    if (storage?.storageRootPath) add(storage.hostId, storage.storageRootPath);
  } catch (error) {
    runtime.logger.debug("couldn't inspect thread storage location", {
      threadId,
      error: errorMessage(error),
    });
  }

  return roots;
}

async function readConfinedFile(
  runtime: ColibriRuntime,
  roots: readonly ConfinedRoot[],
  rawPath: string,
): Promise<{ bytes: Uint8Array; filename: string; mimeType: string }> {
  const filesApi = runtime.bb.sdk.files;
  if (typeof filesApi?.read !== "function") {
    throw new Error("BB file reading is unavailable in this host.");
  }

  const trimmed = rawPath.trim();
  const candidates: { root: ConfinedRoot; path: string }[] = [];

  if (isAbsolute(trimmed) || trimmed.startsWith("/")) {
    const normalized = normalizeRoot(trimmed);
    for (const root of roots) {
      if (isWithin(root.rootPath, normalized)) candidates.push({ root, path: normalized });
    }
    if (candidates.length === 0) {
      throw new Error(
        `File "${rawPath}" is outside this thread's workspace and thread storage ($BB_THREAD_STORAGE).`,
      );
    }
  } else {
    for (const root of roots) {
      const joined = normalizeRoot(posix.resolve(root.rootPath, trimmed));
      if (isWithin(root.rootPath, joined)) candidates.push({ root, path: joined });
    }
    if (candidates.length === 0) {
      throw new Error(
        `File "${rawPath}" escapes this thread's workspace and thread storage ($BB_THREAD_STORAGE).`,
      );
    }
  }

  let lastNotFound: unknown;
  for (const { root, path } of candidates) {
    try {
      const result = await filesApi.read({
        ...(root.hostId ? { hostId: root.hostId } : {}),
        path,
        rootPath: root.rootPath,
      });
      if (result.sizeBytes === 0) throw new Error(`File "${rawPath}" is empty.`);
      if (result.sizeBytes > MAX_OUTBOUND_FILE_BYTES) {
        throw new Error(
          `File "${rawPath}" exceeds the ${formatByteSize(MAX_OUTBOUND_FILE_BYTES)} attachment limit.`,
        );
      }
      const bytes =
        result.contentEncoding === "base64"
          ? Buffer.from(result.content, "base64")
          : Buffer.from(result.content, "utf8");
      if (bytes.byteLength === 0) throw new Error(`File "${rawPath}" is empty.`);
      if (bytes.byteLength > MAX_OUTBOUND_FILE_BYTES) {
        throw new Error(
          `File "${rawPath}" exceeds the ${formatByteSize(MAX_OUTBOUND_FILE_BYTES)} attachment limit.`,
        );
      }
      const filename = basename(path.replace(/\\/g, "/")) || "attachment";
      const mimeType = detectMimeType(bytes, filename, result.mimeType);
      return { bytes, filename, mimeType };
    } catch (error) {
      if (isNotFound(error)) {
        lastNotFound = error;
        continue;
      }
      throw error;
    }
  }

  throw new Error(
    `File "${rawPath}" was not found in this thread's workspace or thread storage.${
      lastNotFound ? "" : ""
    }`,
  );
}

const normalizeRoot = (value: string): string => {
  const clean = value.replace(/\\/g, "/");
  return clean.startsWith("/") ? posix.normalize(clean).replace(/\/+$/, "") || "/" : resolve(value);
};

const isWithin = (root: string, target: string): boolean =>
  target === root || (root === "/" ? target.startsWith("/") : target.startsWith(`${root}/`));

const isNotFound = (error: unknown): boolean => {
  if (typeof error !== "object" || error === null) return false;
  const status = "status" in error ? error.status : undefined;
  const code = "code" in error ? error.code : undefined;
  return status === 404 || code === "not_found" || code === "ENOENT";
};
