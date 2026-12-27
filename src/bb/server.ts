import type { BbPluginApi, PluginThreadSettledEvent } from "@get-bb/plugin-sdk";
import { connectColibri, redactSecrets } from "../core/index.js";
import { createCli } from "./cli.js";
import { InteractionBridge } from "./interactions.js";
import { codeBlock, excerpt, literal } from "./markdown.js";
import {
  ColibriRuntime,
  type RuntimeDeps,
  type Thread,
  errorMessage,
  isInternal,
} from "./runtime.js";
import {
  configurationMessage,
  isConfigured,
  parseBbSettings,
  settingDescriptors,
} from "./settings.js";
import { BbStorage } from "./storage.js";
import { configureAgent, registerTools } from "./tools.js";

const SERVICE = "colibri-bot";
const MAX_SUMMARY_BYTES = 800;
const MAX_ERROR_BYTES = 800;
const MAX_TITLE_BYTES = 200;

export function createBbPlugin(overrides: Partial<RuntimeDeps> = {}) {
  const deps: RuntimeDeps = { connect: connectColibri, now: Date.now, ...overrides };

  return async function plugin(bb: BbPluginApi): Promise<void> {
    const settings = bb.settings.define(settingDescriptors);
    const initial = parseBbSettings(await settings.get());
    const runtime = new ColibriRuntime(bb, new BbStorage(bb, deps.now), initial, deps);
    const interactions = new InteractionBridge(runtime);

    if (!isConfigured(initial)) bb.status.needsConfiguration(configurationMessage(initial));
    settings.onChange((next) => runtime.updateSettings(parseBbSettings(next)));

    registerTools(runtime);
    bb.agents.configure((context) => configureAgent(runtime, context));
    bb.cli.register(createCli(runtime, deps));
    listen(bb, runtime, interactions);

    let unsubscribe: (() => void) | undefined;
    bb.background.service(SERVICE, {
      start(signal) {
        unsubscribe ??= watchInteractions(runtime, interactions);
        return runtime.serve(signal, interactions);
      },
    });

    bb.onDispose(() => {
      unsubscribe?.();
      interactions.dispose();
      runtime.restart();
    });
  };
}

export default createBbPlugin();

function listen(bb: BbPluginApi, runtime: ColibriRuntime, interactions: InteractionBridge): void {
  bb.events.on("thread.created", ({ thread }) => runtime.noteThread(thread));
  bb.events.on("thread.active", ({ thread }) => runtime.noteThread(thread));
  bb.events.on("interaction.pending", (event) => interactions.onPending(event));

  // The one event for every way a thread ends. `thread.failed` and
  // `turn.failed` announce the same failure, so nothing listens to them.
  bb.events.on("experimental_thread.settled", async (event) => {
    try {
      await onSettled(bb.pluginId, runtime, interactions, event);
    } catch (error) {
      runtime.logger.warn("couldn't report how a thread ended", {
        threadId: event.thread.id,
        outcome: event.outcome,
        error: errorMessage(error),
      });
    }
  });
}

async function onSettled(
  pluginId: string,
  runtime: ColibriRuntime,
  interactions: InteractionBridge,
  event: PluginThreadSettledEvent,
): Promise<void> {
  const { thread } = event;
  switch (event.outcome) {
    case "archived":
    case "deleted":
      interactions.cancelThread(thread.id);
      if (event.outcome === "deleted") runtime.forgetThread(thread.id);
      await interactions.syncThread(thread.id);
      return;

    case "completed": {
      const { autoNotifyOnSettled } = runtime.settings;
      const isTracked = runtime.storage.coordinator.hasActivity(thread.id);
      if (!autoNotifyOnSettled || !isTracked || isInternal(thread)) return;
      const summary = redactSecrets(event.lastAssistantText ?? "").trim();
      await runtime.postStatus(thread.projectId, {
        scopeKey: thread.id,
        followUp: true,
        markdown: [
          `✅ **Finished:** ${titleOf(thread)}`,
          ...(summary ? [excerpt(summary, MAX_SUMMARY_BYTES)] : []),
        ].join("\n\n"),
      });
      return;
    }

    case "failed": {
      if (!(await runtime.isEligible(thread))) return;
      const url = runtime.threadUrl(thread.id);
      await runtime.postStatus(thread.projectId, {
        scopeKey: thread.id,
        markdown: [
          `🚨 **Failed:** ${titleOf(thread)}`,
          ...(event.error?.trim() ? [codeBlock(excerpt(redactSecrets(event.error), MAX_ERROR_BYTES))] : []),
          ...(url ? [`[Open the agent thread](<${url}>)`] : []),
        ].join("\n\n"),
      });
      return;
    }

    case "cancelled":
      if (event.entry.originPluginId !== pluginId || isInternal(thread)) return;
      await runtime.postStatus(thread.projectId, {
        scopeKey: thread.id,
        followUp: true,
        markdown: "A reply from Colibri was removed from the queue in BB before the agent read it.",
      });
  }
}

const titleOf = (thread: Thread): string =>
  literal(
    excerpt(
      redactSecrets(thread.title ?? thread.titleFallback ?? "Untitled thread"),
      MAX_TITLE_BYTES,
    ),
  );

/** Notices prompts that are answered in BB. Without it, open escalations are only checked at startup. */
function watchInteractions(
  runtime: ColibriRuntime,
  interactions: InteractionBridge,
): (() => void) | undefined {
  try {
    const unsubscribe: unknown = runtime.bb.sdk.subscribe({
      event: "thread:changed",
      callback: ({ id, changes }) => {
        if (!changes.includes("interactions-changed")) return;
        interactions.syncThread(id).catch((error: unknown) => {
          runtime.logger.warn("couldn't check a thread's prompts", { error: errorMessage(error) });
        });
      },
    });
    return typeof unsubscribe === "function" ? () => void unsubscribe() : undefined;
  } catch (error) {
    runtime.logger.warn("can't watch for prompts answered in BB", { error: errorMessage(error) });
    return undefined;
  }
}
