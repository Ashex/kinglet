import type { PluginSettingDescriptors, PluginSettingsValues } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  PROJECT_CHANNELS_HELP,
  type ProjectChannelMap,
  isDid,
  normalizeChannel,
  parseProjectChannels,
} from "../core/index.js";

const MAX_GRACE_SECONDS = 3600;

const splitList = (value: string): string[] => [
  ...new Set(
    value
      .split(/[,\n]/)
      .map((entry) => entry.trim())
      .filter(Boolean),
  ),
];

const isHttpUrl = (value: string): boolean =>
  URL.canParse(value) && /^https?:$/.test(new URL(value).protocol);

/** An empty value leaves the setting unset, so every check accepts one. */
const optional = (check: (value: string) => boolean, message: string) =>
  z.string().refine((value) => value.trim() === "" || check(value.trim()), message);

const optionalChannel = optional(
  (value) => normalizeChannel(value) !== null,
  "Enter a channel name or an at:space/... reference",
);

export const settingDescriptors = {
  identifier: {
    type: "string",
    label: "Bot account",
    description: "Handle or DID of the Colibri account the agents post as.",
    default: "",
  },
  password: {
    type: "string",
    secret: true,
    label: "Password",
    description: "The bot account's main password. Spaces don't support app passwords.",
  },
  appViewUrl: {
    type: "string",
    label: "AppView URL",
    description: "Leave empty for the public Colibri AppView.",
    experimental_schema: optional(isHttpUrl, "Enter an http(s) URL"),
    default: "",
  },
  spaceDid: {
    type: "string",
    label: "Space DID",
    description: "The Space to post in. The bot must be a member: `bb kinglet join <invite>`.",
    experimental_schema: optional(isDid, "Enter a DID such as did:plc:abc123"),
    default: "",
  },
  updatesChannel: {
    type: "string",
    label: "Updates channel",
    description:
      "Channel name or at:space/... reference for projects without their own. Leave empty to post updates only for projects that have one.",
    experimental_schema: optionalChannel,
    default: "",
  },
  escalationsChannel: {
    type: "string",
    label: "Escalations channel",
    description:
      "Channel name or at:space/... reference for projects without their own. Leave empty to escalate only for projects that have one.",
    experimental_schema: optionalChannel,
    default: "escalations",
  },
  defaultEscalationUsers: {
    type: "string",
    label: "People to tag",
    description: 
      "Handles or DIDs tagged in escalations, separated by commas or lines. When this and Roles to tag are both empty, escalations tag the people and roles that may answer.",
    experimental_multiline: true,
    default: "",
  },
  defaultEscalationRoles: {
    type: "string",
    label: "Roles to tag",
    description: 
      "Role names or keys tagged in escalations, separated by commas or lines. When this and People to tag are both empty, escalations tag the people and roles that may answer.",
    experimental_multiline: true,
    default: "",
  },
  allowedResponders: {
    type: "string",
    label: "People who may answer",
    description:
      "DIDs whose replies reach agents and can approve actions. Handles aren't accepted, because they can change hands.",
    experimental_multiline: true,
    experimental_schema: optional(
      (value) => splitList(value).every(isDid),
      "Enter DIDs only, such as did:plc:abc123. Handles and nicknames can change hands.",
    ),
    default: "",
  },
  allowedResponderRoles: {
    type: "string",
    label: "Roles that may answer",
    description: "Role names or keys whose members' replies reach agents and can approve actions.",
    experimental_multiline: true,
    default: "",
  },
  allowSessionApproval: {
    type: "boolean",
    label: "Allow approvals for a whole session",
    description: "Off: replies from Colibri can only allow an action once, or deny it.",
    default: false,
  },
  projectsCategory: {
    type: "string",
    label: "Category for new channels",
    description: "Record key of the category that created project channels go in.",
    default: "",
  },
  autoCreateChannels: {
    type: "boolean",
    label: "Create missing project channels",
    default: false,
  },
  trackAllProjects: {
    type: "boolean",
    label: "Track every project",
    description:
      "Off: only threads that used Kinglet, or whose project has a channel set, escalate approvals and failures.",
    default: false,
  },
  gracePeriodSeconds: {
    type: "number",
    label: "Grace period in seconds",
    description: "How long an approval or question waits in BB before it is escalated.",
    experimental_schema: z.number().int().min(0).max(MAX_GRACE_SECONDS),
    default: 90,
  },
  autoNotifyOnSettled: {
    type: "boolean",
    label: "Post a summary when a tracked thread finishes",
    default: false,
  },
  projectChannelMap: {
    type: "string",
    label: "Project channels",
    description:
      'One project ID or name per line, as "project = updates-channel, escalations-channel" or "project: update=..., escalate=...". Or a JSON object such as {"project": {"updateChannel", "escalateChannel", "escalationUsers", "escalationRoles"}}.',
    experimental_multiline: true,
    experimental_schema: z
      .string()
      .refine((value) => parseProjectChannels(value) !== null, PROJECT_CHANNELS_HELP),
    default: "",
  },
} satisfies PluginSettingDescriptors;

export type RawBbSettings = PluginSettingsValues<typeof settingDescriptors>;

export interface BbSettings {
  identifier: string;
  password: string;
  appViewUrl: string;
  spaceDid: string;
  /** Where projects without their own channel post. Empty when there is none. */
  updatesChannel: string;
  /** Where projects without their own channel escalate. Empty when there is none. */
  escalationsChannel: string;
  defaultEscalationUsers: string[];
  defaultEscalationRoles: string[];
  allowedResponders: string[];
  allowedResponderRoles: string[];
  allowSessionApproval: boolean;
  projectsCategory: string;
  autoCreateChannels: boolean;
  trackAllProjects: boolean;
  gracePeriodSeconds: number;
  autoNotifyOnSettled: boolean;
  projectChannelMap: ProjectChannelMap;
  /** Why the stored `projectChannelMap` is ignored. */
  projectChannelMapError: string | null;
}

/** BB validates on save, but not what was stored before. Invalid values fall back to the safe one. */
export function parseBbSettings(raw: RawBbSettings): BbSettings {
  const spaceDid = raw.spaceDid.trim();
  const { gracePeriodSeconds: grace } = raw;
  const projectChannelMap = parseProjectChannels(raw.projectChannelMap);
  return {
    identifier: raw.identifier.trim(),
    password: raw.password ?? "",
    appViewUrl: raw.appViewUrl.trim(),
    spaceDid: isDid(spaceDid) ? spaceDid : "",
    updatesChannel: normalizeChannel(raw.updatesChannel) ?? "",
    escalationsChannel: normalizeChannel(raw.escalationsChannel) ?? "",
    defaultEscalationUsers: splitList(raw.defaultEscalationUsers),
    defaultEscalationRoles: splitList(raw.defaultEscalationRoles),
    allowedResponders: splitList(raw.allowedResponders).filter(isDid),
    allowedResponderRoles: splitList(raw.allowedResponderRoles),
    allowSessionApproval: raw.allowSessionApproval,
    projectsCategory: raw.projectsCategory.trim(),
    autoCreateChannels: raw.autoCreateChannels,
    trackAllProjects: raw.trackAllProjects,
    gracePeriodSeconds: Number.isFinite(grace)
      ? Math.min(MAX_GRACE_SECONDS, Math.max(0, grace))
      : settingDescriptors.gracePeriodSeconds.default,
    autoNotifyOnSettled: raw.autoNotifyOnSettled,
    projectChannelMap: projectChannelMap ?? new Map(),
    projectChannelMapError: projectChannelMap
      ? null
      : `The projectChannelMap setting is ignored. ${PROJECT_CHANNELS_HELP}.`,
  };
}

const REQUIRED = ["identifier", "password", "spaceDid"] as const;

export const missingSettings = (settings: BbSettings): string[] =>
  REQUIRED.filter((key) => settings[key] === "");

export const isConfigured = (settings: BbSettings): boolean =>
  missingSettings(settings).length === 0;

export const configurationMessage = (settings: BbSettings): string =>
  `Set ${missingSettings(settings).join(", ")} in Kinglet's settings to connect to Colibri.`;

/** Whether stored sessions belong to another sign-in and have to go. */
export const credentialsChanged = (prev: BbSettings, next: BbSettings): boolean =>
  prev.identifier !== next.identifier ||
  prev.password !== next.password ||
  prev.appViewUrl !== next.appViewUrl;

/** Whether the running connection was built from settings that no longer hold, including who may answer. */
export const connectionSettingsChanged = (prev: BbSettings, next: BbSettings): boolean =>
  credentialsChanged(prev, next) ||
  prev.spaceDid !== next.spaceDid ||
  !sameList(prev.allowedResponders, next.allowedResponders) ||
  !sameList(prev.allowedResponderRoles, next.allowedResponderRoles);

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((entry, index) => entry === b[index]);

export { splitList };
