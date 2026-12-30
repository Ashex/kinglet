import type { ProjectChannelEntry } from "../core/index.js";
import type { BbSettings } from "./settings.js";
import type { ProjectBinding } from "./storage.js";

export interface ProjectRef {
  id: string;
  /** Null when BB couldn't be asked. */
  name: string | null;
}

export type ChannelSource = "setting" | "binding" | "global" | "none";

/** Whom escalations tag. */
export interface EscalationTags {
  escalationUsers: string[];
  escalationRoles: string[];
}

export interface ProjectTarget extends EscalationTags {
  /** Channel name or reference. Null when nobody chose one. */
  updateChannel: string | null;
  updateSource: ChannelSource;
  /** Channel name or reference. Null when nobody chose one. */
  escalateChannel: string | null;
  escalateSource: ChannelSource;
}

export type ProjectBindings = ReadonlyMap<string, ProjectBinding>;

function settingFor(
  { id, name }: ProjectRef,
  { projectChannelMap }: BbSettings,
): ProjectChannelEntry | undefined {
  const byId = projectChannelMap.get(id);
  if (byId) return byId;
  if (name === null) return undefined;
  const exact = projectChannelMap.get(name);
  if (exact) return exact;
  const lower = name.toLowerCase();
  for (const [key, entry] of projectChannelMap) {
    if (key.toLowerCase() === lower) return entry;
  }
  return undefined;
}

/** Whether someone explicitly set something up for this project. */
export const isBound = (
  project: ProjectRef,
  settings: BbSettings,
  bindings: ProjectBindings,
): boolean => settingFor(project, settings) !== undefined || bindings.has(project.id);

/** The tags for projects without their own: the default ones, else whoever may answer. */
export const globalTags = (settings: BbSettings): EscalationTags =>
  nonEmptyTags({
    escalationUsers: settings.defaultEscalationUsers,
    escalationRoles: settings.defaultEscalationRoles,
  }) ?? {
    escalationUsers: settings.allowedResponders,
    escalationRoles: settings.allowedResponderRoles,
  };

/** The tags of a `projectChannelMap` entry. An empty list counts, and tags nobody. */
export const entryTags = (entry: ProjectChannelEntry | undefined): EscalationTags | undefined =>
  entry?.escalationUsers || entry?.escalationRoles
    ? {
        escalationUsers: entry.escalationUsers ?? [],
        escalationRoles: entry.escalationRoles ?? [],
      }
    : undefined;

/** Users and roles belong together: tags that name only one of them have none of the other. */
const nonEmptyTags = (tags: EscalationTags | undefined): EscalationTags | undefined =>
  tags && tags.escalationUsers.length + tags.escalationRoles.length > 0
    ? { escalationUsers: tags.escalationUsers, escalationRoles: tags.escalationRoles }
    : undefined;

/**
 * Where a project posts and escalates, and whom it tags. Each of these comes from
 * its `projectChannelMap` entry, else from `bb kinglet bind-project`, else from the
 * global settings. A channel is never guessed from the project's name.
 */
export function resolveProjectTarget(
  project: ProjectRef,
  settings: BbSettings,
  bindings: ProjectBindings,
): ProjectTarget {
  const setting = settingFor(project, settings);
  const binding = bindings.get(project.id);
  const [updateChannel, updateSource] = firstChannel(
    setting?.updateChannel,
    binding?.channelRef,
    settings.updatesChannel,
  );
  const [escalateChannel, escalateSource] = firstChannel(
    setting?.escalateChannel,
    binding?.escalateChannelRef,
    settings.escalationsChannel,
  );
  return {
    updateChannel,
    updateSource,
    escalateChannel,
    escalateSource,
    ...(entryTags(setting) ?? nonEmptyTags(binding) ?? globalTags(settings)),
  };
}

function firstChannel(
  setting: string | undefined,
  binding: string | null | undefined,
  global: string,
): [string | null, ChannelSource] {
  if (setting) return [setting, "setting"];
  if (binding) return [binding, "binding"];
  return global ? [global, "global"] : [null, "none"];
}
