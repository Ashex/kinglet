import { slugifyProjectChannel } from "../core/index.js";
import type { BbSettings } from "./settings.js";
import type { ProjectBinding } from "./storage.js";

export interface ProjectRef {
  id: string;
  /** Null when BB couldn't be asked. */
  name: string | null;
}

export interface ProjectTarget {
  /** Channel name or reference. */
  channel: string;
  escalationUsers: string[];
  escalationRoles: string[];
  source: "setting" | "binding" | "list" | "default";
}

export type ProjectBindings = ReadonlyMap<string, ProjectBinding>;

function settingFor({ id, name }: ProjectRef, { projectChannelMap }: BbSettings) {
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

function matchListChannel(name: string | null, channels: readonly string[]): string | undefined {
  if (name === null || channels.length === 0) return undefined;
  const candidates = new Set([
    name.trim().toLowerCase(),
    slugifyProjectChannel(name, "").toLowerCase(),
    slugifyProjectChannel(name).toLowerCase(),
  ]);
  for (const channel of channels) {
    if (channel.startsWith("at:")) continue;
    const clean = channel.replace(/^#/, "").toLowerCase();
    if (candidates.has(clean)) return channel;
    if (clean.startsWith("proj-") && candidates.has(clean.slice("proj-".length))) return channel;
  }
  return undefined;
}

/** Whether someone explicitly chose or matched a channel for this project. */
export const isBound = (
  project: ProjectRef,
  settings: BbSettings,
  bindings: ProjectBindings,
): boolean =>
  settingFor(project, settings) !== undefined ||
  bindings.has(project.id) ||
  matchListChannel(project.name, settings.projectChannels) !== undefined;

/**
 * Where a project posts and whom it tags. Explicit `projectChannelMap` entries win
 * over `bb kinglet bind-project`, which wins over matching (or fallback) bare channels
 * in `projectChannels`, which wins over `#proj-<name>`.
 */
export function resolveProjectTarget(
  project: ProjectRef,
  settings: BbSettings,
  bindings: ProjectBindings,
): ProjectTarget {
  const setting = settingFor(project, settings);
  const binding = bindings.get(project.id);
  const people = {
    escalationUsers:
      setting?.escalationUsers ??
      nonEmpty(binding?.escalationUsers) ??
      settings.defaultEscalationUsers,
    escalationRoles:
      setting?.escalationRoles ??
      nonEmpty(binding?.escalationRoles) ??
      settings.defaultEscalationRoles,
  };

  if (setting) return { channel: setting.channel.trim(), ...people, source: "setting" };
  if (binding) return { channel: binding.channelRef, ...people, source: "binding" };

  const listed = matchListChannel(project.name, settings.projectChannels) ?? settings.projectChannels[0];
  if (listed) return { channel: listed, ...people, source: "list" };

  if (project.name === null) {
    throw new Error(`couldn't look up project ${project.id}, so its channel is unknown`);
  }
  return { channel: slugifyProjectChannel(project.name), ...people, source: "default" };
}

const nonEmpty = (list: string[] | undefined): string[] | undefined =>
  list && list.length > 0 ? list : undefined;
