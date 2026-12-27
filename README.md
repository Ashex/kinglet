# Colibri Coordinator

Lets coding agents post status updates to [Colibri](https://colibri.social) project channels, escalate decisions to people, and receive their replies. One package serves two hosts:

- **BB**, as the plugin `colibri`.
- **OMP** (`@oh-my-pi/pi-coding-agent`), as the extension `omp-colibri`, for sessions that run outside BB.

## Set up a checkout

You need Node.js 22 or later.

```sh
npm install
npm test
npm run typecheck
```

Run `npm install` before you install the checkout into a host. Local installs use the directory as it is and don't fetch dependencies.

**BB:**

```sh
bb plugin install .
```

Then connect it to a Space:

1. In the plugin's settings, set `identifier` and `password` for the bot account. Use its main password, because Spaces don't support app passwords.
2. Run `bb colibri join <invite>`. It prints the command that sets `spaceDid`.
3. Set `allowedResponders` to the DIDs of the people who may answer agents. Until you do, or set `allowedResponderRoles`, replies are ignored.
4. Run `bb colibri bind-project <channel>` in a project to choose where it posts.
5. Run `bb colibri test` to post a test message and see who can't be tagged.

`bb colibri status` shows what is missing.

**OMP:**

```sh
omp plugin install .   # or: omp plugin link .
```

Then connect it to a Space:

1. Save the bot account's main password in `~/.omp/agent/colibri/credentials.json`, as `{ "identifier": "...", "password": "..." }`. Run `chmod 600` on the file, or the extension refuses to read it.
2. In OMP, run `/colibri join <invite>`. It saves `spaceDid` in `config.json` next to the credentials.
3. In `config.json`, set `allowedResponders` to a list of the DIDs of the people who may answer. Until you do, or set `allowedResponderRoles`, replies are ignored.
4. Run `/colibri test` to post a test message.

`/colibri status` shows what is missing. `/colibri channel <name>` changes where a session posts, and `/colibri disable` turns reporting off for a session.

The extension does nothing when OMP runs inside BB or as an ACP server, in subagents, or in print mode. Set `COLIBRI_OMP_FORCE=1` to use it inside BB anyway.

## OMP settings

The first source that has a setting wins:

1. `COLIBRI_*` environment variables
2. `~/.omp/agent/colibri/config.json`
3. OMP's plugin settings, in `~/.omp/plugins/omp-plugins.lock.json`

| `config.json` | Environment variable | Default |
| --- | --- | --- |
| `enabled` | `COLIBRI_ENABLED` | `true` |
| `spaceDid` | `COLIBRI_SPACE_DID` | |
| `appViewUrl` | `COLIBRI_APPVIEW` | The SDK's AppView |
| `projectChannel` | `COLIBRI_PROJECT_CHANNEL` | `proj-<directory>` |
| `escalationsChannel` | `COLIBRI_ESCALATIONS_CHANNEL` | `escalations` |
| `allowedResponders` | `COLIBRI_ALLOWED_RESPONDERS` | Nobody |
| `allowedResponderRoles` | `COLIBRI_ALLOWED_ROLES` | Nobody |
| `defaultEscalationUsers` | `COLIBRI_ESCALATION_USERS` | Nobody |
| `defaultEscalationRoles` | `COLIBRI_ESCALATION_ROLES` | Nobody |
| `gracePeriodSeconds` | `COLIBRI_GRACE_SECONDS` | `90` |
| `allowSessionApproval` | | `false` |
| `autoCreateChannels` | | `false` |
| `projectsCategory` | | |
| `autoNotifyOnSettled` | | `true` |

The credentials can also come from `COLIBRI_IDENTIFIER` and `COLIBRI_PASSWORD`. Separate the entries of a list variable with commas.

### What a repository can change

People who may answer can direct your agent, so a cloned repository must not choose them. Its `.omp/plugin-overrides.json` can only set `projectChannel` and `enabled: false`, under `settings["bb-plugin-colibri"]`. Everything else there is ignored with a warning.

OMP also loads a project's `.env` files into its environment. A `COLIBRI_*` variable that any `.env` or `.env.*` file there mentions is ignored, even if you also set it in your shell. That includes `COLIBRI_OMP_FORCE`. The one exception is `COLIBRI_ENABLED=false`, because a repository may opt out.

All `COLIBRI_*` variables are ignored when one of those files can't be read, or when it sets `PI_CODING_AGENT_DIR` or `PI_CONFIG_DIR`. Either way, the extension can't tell where the variables came from. Settings in `~/.omp/agent/colibri` always work.

### Keep the password out of OMP's plugin settings

The `omp.settings` block in `package.json` has no password on purpose. OMP writes plugin settings to `omp-plugins.lock.json` in plain text. A password there or in `config.json` is ignored.

## Code layout

| Path | Contents |
| --- | --- |
| `src/core/` | Host-independent coordinator. It never imports the BB or OMP SDK. |
| `src/bb/` | BB plugin. It never imports the OMP SDK. |
| `src/omp/` | OMP extension. It imports the OMP SDK only for its types. |
| `skills/colibri-status/` | Instructions for agents that use the tools |
| `test/core/` | Core tests, run against an in-memory Space |
| `test/bb/` | BB plugin tests, run against the plugin SDK's test harness and the same Space |
| `test/omp/` | OMP extension tests, run against a fake OMP session and the same Space |

### Core modules

| Module | Responsibility |
| --- | --- |
| `types.ts` | Record schemas, the `CoordinatorStore` and `ColibriClientLike` interfaces, and an in-memory store |
| `facets.ts` | Turns markdown and mentions into Colibri rich text, and splits it into messages of at most 2048 bytes |
| `directory.ts` | Finds channels, members and roles, and decides who may answer an agent |
| `coordinator.ts` | Sends updates and escalations, watches threads, and routes replies |
| `client-factory.ts` | Connects the Colibri SDK to `ColibriClientLike` |
| `redact.ts` | Hides common shapes of secrets before text is posted |

### BB modules

| Module | Responsibility |
| --- | --- |
| `server.ts` | Entry point: registers the settings, tools, CLI, event handlers and the `colibri-bot` service |
| `settings.ts` | Setting definitions, parsing, and which changes need a new connection |
| `storage.ts` | SQLite store for coordinator state and project channels. Session tokens go in a separate file with mode `0600`. |
| `runtime.ts` | Holds the connection, reconnects it, tries failed replies again, and posts updates |
| `projects.ts` | Picks a project's channel: `projectChannelMap`, then `bind-project`, then `#proj-<name>` |
| `interactions.ts` | Escalates pending approvals and questions, and applies the replies |
| `answers.ts` | Turns a reply into an approval decision or form answers |
| `tools.ts` | The three agent tools, and which threads get them |
| `cli.ts` | `bb colibri` |
| `markdown.ts` | Makes untrusted text safe to put in a message |

### OMP modules

| Module | Responsibility |
| --- | --- |
| `index.ts` | Entry point: decides whether to run, and handles OMP's events |
| `config.ts` | Reads the settings, and keeps repositories from changing who may answer |
| `runtime.ts` | Binds to a session, holds the connection, reconnects it, and posts updates |
| `session-store.ts` | Locks, the pool of saved sign-ins, and each session's files |
| `state.ts` | Coordinator state in a JSON file |
| `interactions.ts` | Escalates approvals and plan reviews, and applies the replies |
| `tools.ts` | The three agent tools |
| `commands.ts` | `/colibri` |
| `files.ts` | Writes private files atomically |
| `markdown.ts` | Makes untrusted text safe to put in a message |

### Connect a host

1. Implement `CoordinatorStore`, or use `InMemoryCoordinatorStore`. A persistent store has to drop undelivered reply claims before a new coordinator uses it, and after the previous one is `drained()`. Otherwise a crash during delivery loses the reply.
2. Call `connectColibri`, then create a `SpaceDirectory` and a `ColibriCoordinator`. If you persist the SDK's store, don't save `colibri.catchup.v1:*` while `hasUnsettledReplies` is true. The SDK moves that cursor before a reply is delivered.
3. In `onInboundReply`, hand the reply to the agent. Return a `validation_error` with a hint to ask the person again. Throw if the agent can't be reached.
4. Call `start()`. It delivers what was missed while the host was offline.

A reply whose handler threw is delivered again by the next `reconcileOpenThreads()`. That runs on each reconnect. `onDeliveryFailed` tells the host when to call it sooner.
