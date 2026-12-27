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
  source: "setting" | "binding" | "default";
}

export type ProjectBindings = ReadonlyMap<string, ProjectBinding>;

const settingFor = ({ id, name }: ProjectRef, { projectChannelMap }: BbSettings) =>
  projectChannelMap.get(id) ?? (name === null ? undefined : projectChannelMap.get(name));

/** Whether someone chose a channel for the project. */
export const isBound = (
  project: ProjectRef,
  settings: BbSettings,
  bindings: ProjectBindings,
): boolean => settingFor(project, settings) !== undefined || bindings.has(project.id);

/**
 * Where a project posts and whom it tags. The `projectChannelMap` setting wins
 * over `bb colibri bind-project`, which wins over `#proj-<name>`.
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
  if (project.name === null) {
    throw new Error(`couldn't look up project ${project.id}, so its channel is unknown`);
  }
  return { channel: slugifyProjectChannel(project.name), ...people, source: "default" };
}

const nonEmpty = (list: string[] | undefined): string[] | undefined =>
  list && list.length > 0 ? list : undefined;
