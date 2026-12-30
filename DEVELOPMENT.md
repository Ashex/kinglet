# Develop Kinglet

This guide covers building, testing, extending, and releasing Kinglet. For operator installation and configuration, see [Setup guide](SETUP.md).

## Local setup and checks

You need Node.js 22 or later and npm. Install `bb` to run plugin type checks, builds, and marketplace validation.

Run the full local verification suite from the repository root:

```sh
npm install
npm test
npm run typecheck
bb plugin types --check
bb plugin build
bb plugin publish --check
npm pack --dry-run --ignore-scripts
```

`npm install` is required before installing a local checkout into BB or OMP because local installs use the directory directly without fetching dependencies.

## Architecture and module boundaries

Kinglet splits host-independent Colibri logic from host adapters so both BB and standalone OMP share one coordinator implementation without leaking host SDK dependencies across boundaries.

This table summarizes the repository layout and boundary rules.

| Path | Contents | Import boundary |
| --- | --- | --- |
| `src/core/` | Shared Colibri coordinator, channel-map parser, response formatter, rich-text compiler, directory, redactor, and SDK adapter | Must never import `@get-bb/*` or `@oh-my-pi/*` |
| `src/bb/` | BB plugin entry point, settings, SQLite storage, interaction bridge, tools, and CLI | Must never import `@oh-my-pi/*` or `src/omp/*` |
| `src/omp/` | Standalone OMP extension, config loader, auth-slot pool, session state, tools, and `/kinglet` | Must import `@oh-my-pi/*` and `zod` as `import type` only; never import `@get-bb/*` |
| `skills/kinglet/` | Standing skill bundled with the BB plugin (`SKILL.md`) | Plain Markdown |
| `test/core/`, `test/bb/`, `test/omp/` | Vitest suites against an in-memory Space and fake host harnesses | Enforces public SDK and import boundary scans |
| `docs/` | Maintainer reference documents | Links from README and DEVELOPMENT |

### Core modules (`src/core/`)

| Module | Responsibility |
| --- | --- |
| `types.ts` | Record schemas (including stored inbound responses), `CoordinatorStore` and `ColibriClientLike` contracts, and `InMemoryCoordinatorStore` |
| `facets.ts` | Markdown-to-Colibri rich-text compilation, UTF-8 byte truncation, and code-block-safe chunking |
| `directory.ts` | Channel, member, and role lookups; DID/role allowlist enforcement; mention facet resolution |
| `channels.ts` | Channel-name normalization and the `projectChannelMap` parser that both hosts share |
| `coordinator.ts` | Flat updates, escalations, responses (in place, or in a thread it opens on its own posts) and resolution, reactions, thread watching, offline backfill, reply routing, and response recording |
| `responses.ts` | Lists stored responses while disconnected, and formats responses for agents |
| `client-factory.ts` | Adapts `@colibri-social/sdk` (`ColibriClient`, `Outbox`, live subscriptions, attachment downloads) to `ColibriClientLike`, and frames inbound replies as prompts |
| `media.ts` | Magic-byte MIME sniffing, raster verification, filename sanitization, and bounded streaming downloads |
| `redact.ts` | Redacts common secret formats before automated posts reach Colibri |

### BB modules (`src/bb/`)

| Module | Responsibility |
| --- | --- |
| `server.ts` | Plugin entry point registering settings, tools, CLI, lifecycle listeners, and the `kinglet-bot` background service |
| `settings.ts` | Setting descriptors (including global `updatesChannel` and `escalationsChannel`), validation, and reconnect triggers |
| `storage.ts` | SQLite WAL store for coordinator state, inbound responses, and project bindings; stores Colibri session tokens separately in `files/session.json` (`0600`) |
| `runtime.ts` | Manages connection lifecycle, backoff retries, failed-delivery retries, and graceful shutdown |
| `projects.ts` | Resolves each project's updates channel, escalations channel, and escalation tags: setting, then binding, then global. Tags end with the allowed responders |
| `interactions.ts` | Bridges unanswered BB approvals, structured questions, and UI-only prompts to Colibri |
| `answers.ts` | Parses strict approval commands and structured question replies |
| `tools.ts` | Registers `kinglet_update`, `kinglet_escalate`, `kinglet_respond`, `kinglet_list_responses`, and `kinglet_react`, and decides which sessions get them (`configureAgent`) |
| `cli.ts` | Implements `bb kinglet` subcommands |
| `media.ts` | Confined outbound file reading (`bb.sdk.files.read`) and inbound attachment staging (`bb.sdk.projects.attachments.upload`) |
| `markdown.ts` | Escapes and excerpts untrusted text for Colibri posts |

### OMP modules (`src/omp/`)

| Module | Responsibility |
| --- | --- |
| `index.ts` | Extension entry point, BB/ACP/subagent deferral, static system prompt, and lifecycle hooks |
| `config.ts` | Layered config loading, per-directory channels from `projectChannelMap`, and `.omp/plugin-overrides.json` and `.env*` security filtering |
| `runtime.ts` | Per-session lifecycle, tool activation, background reconnects, and 1200 ms shutdown drain |
| `session-store.ts` | Process file locks, 64-slot auth pool, bot-label cache, and per-session persistence with cursor holding |
| `state.ts` | Atomic JSON `CoordinatorStore` implementation for individual OMP sessions, including inbound responses |
| `interactions.ts` | Escalates OMP tool approvals and plan reviews, and delivers replies as asides |
| `tools.ts` | Registers the same five tools as BB using `pi.zod` |
| `commands.ts` | Implements `/kinglet` slash commands |
| `files.ts` | Atomic `0600` file and `0700` directory helpers |
| `media.ts` | `cwd`-confined outbound file loading and private inbound attachment staging with inline raster images |
| `markdown.ts` | Escapes and excerpts untrusted text for Colibri posts |

## Connect another host

To integrate `src/core/` into another agent host, implement these four steps:

1. **Provide a `CoordinatorStore`** (or `InMemoryCoordinatorStore`). Persistent stores must drop undelivered reply claims (`dropUndeliveredClaims`) only after any previous coordinator instance has drained (`drained()`), preventing both lost replies and duplicate delivery.
2. **Connect with `connectColibri`**, create a `SpaceDirectory`, and instantiate `ColibriCoordinator`. If you persist the SDK's `KeyValueStore`, suppress writes to `colibri.catchup.v1:*` while `coordinator.hasUnsettledReplies` is `true` or during shutdown because the SDK advances catch-up cursors before async handlers finish.
3. **Implement `onInboundReply`** to deliver replies to your agent or prompt system. Return `{ outcome: "validation_error", hint }` to reply with guidance, or throw when the host cannot accept the reply right now.
4. **Call `coordinator.start()`** to reconcile threads and replay missed traffic. Hook `onDeliveryFailed` to schedule retries via `coordinator.reconcileOpenThreads()`.

## Testing

Tests run with Vitest (`npm test`) and execute without network access:

- **`test/core/`** exercises `channels.ts`, `facets.ts`, `directory.ts`, `coordinator.ts`, `client-factory.ts`, `media.ts`, and `redact.ts` against an in-memory Space (`FakeColibri`) and the real SDK outbox.
- **`test/bb/`** runs the BB plugin against `@get-bb/plugin-sdk/testing` with real SQLite databases, simulated catch-up (`fake-catch-up.ts`), reload/crash scenarios, and `experimental_scanPublicSdkOnly`.
- **`test/omp/`** runs the OMP extension against `FakeOmp`, real temp directories, lock contention tests, `.env*`/override security tests, and an AST/regex boundary check ensuring `src/omp/` only imports `@oh-my-pi/*` and `zod` as types.

When you change `src/core/client-factory.ts`, `src/core/coordinator.ts`, or SDK persistence, review [Colibri SDK findings](docs/colibri-sdk-findings.md) first and re-verify the checklist after any `@colibri-social/*` version bump.

## Release and marketplace publication

Kinglet publishes to the BB community marketplace from public GitHub releases (topic `bb-plugin` and an immutable `vX.Y.Z` tag).

1. Update `version` in `package.json` and run `npm install --package-lock-only`.
2. Update `PLUGIN_OVERVIEW.md` if user-facing behavior changed (keep it between 700 and 1800 characters, `##` headings only, no tables or HTML, absolute `https://` links only).
3. Run all verification checks:

   ```sh
   npm test && npm run typecheck && bb plugin types --check && bb plugin build && bb plugin publish --check
   ```

4. Commit the release changes, confirm the repository has the `bb-plugin` topic on GitHub, and push an annotated `vX.Y.Z` tag (never move a published tag; release a new version for fixes).
5. Confirm the listing status in `https://getbb.app/marketplace/index/v1/report.json` after the next crawl (about 30 minutes).

## License

Contributions are licensed under the [Mozilla Public License 2.0](LICENSE).
