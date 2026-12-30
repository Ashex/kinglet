import { z } from "zod";

/** What a project sets for itself. Whatever it leaves out comes from the global settings. */
export interface ProjectChannelEntry {
  updateChannel?: string;
  escalateChannel?: string;
  escalationUsers?: string[];
  escalationRoles?: string[];
}
/** By whatever the host identifies a project with, such as its ID, name or directory. */
export type ProjectChannelMap = ReadonlyMap<string, ProjectChannelEntry>;

export const PROJECT_CHANNELS_HELP =
  'Enter one "project = updates-channel, escalations-channel" or "project: update=..., escalate=..." per line, or a JSON object by project. Channel lists without a project aren\'t supported';

const isReference = (value: string): boolean =>
  value.startsWith("at:space/") || value.startsWith("at://");

/** A channel name without its `#`, or a reference as it is. Null when nothing is left. */
export function normalizeChannel(value: string): string | null {
  const trimmed = value.trim();
  if (isReference(trimmed)) return trimmed;
  return trimmed.replace(/^#+/, "").trim() || null;
}

const ChannelSchema = z.string().transform((value, context) => {
  const channel = normalizeChannel(value);
  if (channel !== null) return channel;
  context.addIssue({ code: "custom", message: "expected a channel" });
  return z.NEVER;
});

const UPDATE_KEYS = ["updateChannel", "updatesChannel", "channel"] as const;
const ESCALATE_KEYS = ["escalateChannel", "escalationsChannel"] as const;

const EntrySchema = z
  .strictObject({
    updateChannel: ChannelSchema.optional(),
    updatesChannel: ChannelSchema.optional(),
    channel: ChannelSchema.optional(),
    escalateChannel: ChannelSchema.optional(),
    escalationsChannel: ChannelSchema.optional(),
    escalationUsers: z.array(z.string()).optional(),
    escalationRoles: z.array(z.string()).optional(),
  })
  .refine((entry) => Object.keys(entry).length > 0, "expected at least one setting")
  .refine(
    (entry) =>
      [UPDATE_KEYS, ESCALATE_KEYS].every(
        (keys) => keys.filter((key) => entry[key] !== undefined).length <= 1,
      ),
    "expected each channel only once",
  )
  .transform((entry): ProjectChannelEntry => {
    const updateChannel = entry.updateChannel ?? entry.updatesChannel ?? entry.channel;
    const escalateChannel = entry.escalateChannel ?? entry.escalationsChannel;
    const { escalationUsers, escalationRoles } = entry;
    return {
      ...(updateChannel ? { updateChannel } : {}),
      ...(escalateChannel ? { escalateChannel } : {}),
      ...(escalationUsers ? { escalationUsers } : {}),
      ...(escalationRoles ? { escalationRoles } : {}),
    };
  });

const ProjectChannelMapSchema = z.record(
  z.string().refine((value) => value.trim() !== "", "expected a project"),
  z.union([
    ChannelSchema.transform((updateChannel): ProjectChannelEntry => ({ updateChannel })),
    EntrySchema,
  ]),
);

/**
 * Reads per-project channels from an object, or from text with either JSON or a
 * project per line. Null when any part of it is invalid.
 */
export function parseProjectChannels(value: unknown): ProjectChannelMap | null {
  if (typeof value !== "string") return fromObject(value);
  const text = value.trim();
  if (!text.startsWith("{")) return fromLines(text);
  try {
    return fromObject(JSON.parse(text));
  } catch {
    return null;
  }
}

function fromObject(value: unknown): ProjectChannelMap | null {
  const parsed = ProjectChannelMapSchema.safeParse(value);
  if (!parsed.success) return null;
  return new Map(Object.entries(parsed.data).map(([project, entry]) => [project.trim(), entry]));
}

function fromLines(text: string): ProjectChannelMap | null {
  const byProject = new Map<string, ProjectChannelEntry>();
  // An array of references would otherwise pass for a project named `["at`.
  if (text.startsWith("[")) return null;
  for (const line of text.split("\n").map((entry) => entry.trim())) {
    if (line === "") continue;
    // A Windows drive's colon is part of the project, never the separator.
    const pattern = /^[a-z]:[\\/]/i.test(line)
      ? /^([a-z]:[\\/][^=:]+?)\s*[:=]\s*(.+)$/i
      : /^([^=:]+?)\s*[:=]\s*(.+)$/;
    // A reference on its own would also pass for a project.
    const match = isReference(line) ? null : pattern.exec(line);
    const [, project = "", channels = ""] = match ?? [];
    const entry = project.trim() === "" ? null : parseLineEntry(channels.trim());
    if (!entry) return null;
    byProject.set(project.trim(), entry);
  }
  return byProject;
}

const parseLineEntry = (text: string): ProjectChannelEntry | null =>
  !isReference(text) && /^[a-z]+\s*[=:]/i.test(text) ? parseKeyed(text) : parsePositional(text);

const LINE_KEYS: ReadonlyMap<string, "updateChannel" | "escalateChannel"> = new Map([
  ["update", "updateChannel"],
  ["updates", "updateChannel"],
  ["escalate", "escalateChannel"],
  ["escalations", "escalateChannel"],
]);

function parseKeyed(text: string): ProjectChannelEntry | null {
  const entry: ProjectChannelEntry = {};
  const token = /[\s,]*([a-z]+)\s*[=:]\s*([^\s,]+)[\s,]*/iy;
  while (token.lastIndex < text.length) {
    const [, name = "", value = ""] = token.exec(text) ?? [];
    const key = LINE_KEYS.get(name.toLowerCase());
    const channel = parseLineChannel(value);
    if (!key || channel === null || entry[key] !== undefined) return null;
    entry[key] = channel;
  }
  return entry;
}

function parsePositional(text: string): ProjectChannelEntry | null {
  const channels = text.split(",").map(parseLineChannel);
  const [updateChannel, escalateChannel] = channels;
  if (!updateChannel || channels.length > 2 || channels.includes(null)) return null;
  return { updateChannel, ...(escalateChannel ? { escalateChannel } : {}) };
}

/** A name with a separator in it is a second pair on the same line, or a typo. */
function parseLineChannel(text: string): string | null {
  const channel = normalizeChannel(text);
  return channel !== null && (isReference(channel) || !/[=:]/.test(channel)) ? channel : null;
}
