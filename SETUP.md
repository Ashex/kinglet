# Set up Kinglet

Configure Kinglet in BB, in standalone OMP (`@oh-my-pi/pi-coding-agent`), or in both.

## Prerequisites

Before you configure either host, prepare the following items:

- **Node.js 22 or later.**
- **A Colibri account for the bot** and its **main password**.
- **An invite code or invite link** to your target Colibri Space.
- **Canonical DIDs** (`did:plc:...` or `did:web:...`) for each person allowed to reply to agents.

> [!IMPORTANT]
> Use the bot account's main password. ATProto Spaces require delegation tokens that app passwords cannot issue. Create a dedicated account for the bot instead of reusing a personal account.

### Recommended Space permissions for the bot

The bot uses the following Colibri Space permissions, each configurable per channel:

| Permission | Purpose |
| --- | --- |
| `channel.view` | Read updates and escalations channels |
| `message.send` | Post updates, escalations, replies, and validation hints |
| `message.attach` | Attach images and files |
| `message.react` | Mark handled replies and resolved escalations with `✅`, and add agents' own reactions |
| `thread.create` | Open threads for follow-ups under the bot's own updates, escalations, and inline replies |
| `channel.create` | Optional: create missing updates channels when `autoCreateChannels` is enabled |
| `mention.roles` | Optional: notify roles that are not marked `mentionable` |

Without `thread.create`, `kinglet_respond` falls back to inline replies in the channel. Updates and escalations never open a thread by themselves.

## Configure BB

Use this procedure to connect Kinglet inside BB.

1. Install the plugin from GitHub or from a local checkout (after running `npm install` in the checkout):

   ```sh
   bb plugin install https://github.com/Ashex/kinglet
   # or from a local checkout:
   bb plugin install .
   ```

2. Open Kinglet's plugin settings in BB (or use `bb plugin config kinglet set`) and set `identifier` and `password` to the bot account's handle or DID and main password.
3. Join your Space with the bot account:

   ```sh
   bb kinglet join <invite>
   ```

   The command prints the `bb plugin config kinglet set spaceDid <did>` command to run next.
4. Set `allowedResponders` to one or more canonical DIDs (or set `allowedResponderRoles`). Kinglet ignores all replies until at least one responder or role is allowed.
5. Choose where projects post updates and escalate:

   - **For all projects:** Set `updatesChannel` and `escalationsChannel`. `updatesChannel` starts empty, so `kinglet_update` fails until a project has a channel.
   - **For one project:** Add it to **Project channels** (`projectChannelMap`), or run `bb kinglet bind-project <channel> --escalate <channel>` inside the project.

6. Verify the connection and check mention targets:

   ```sh
   bb kinglet test
   ```

Run `bb kinglet status` at any time to inspect connection health, missing settings, bound projects, and open escalations.

### BB settings reference

This table lists every setting registered by the BB plugin.

| Setting key | UI label | Default | Purpose |
| --- | --- | --- | --- |
| `identifier` | Bot account | Empty | Handle or DID of the Colibri bot account |
| `password` | Password | Empty (secret) | Bot account main password, stored in BB secret storage |
| `appViewUrl` | AppView URL | Empty | Custom Colibri AppView `http(s)` URL; leave empty for the public AppView |
| `spaceDid` | Space DID | Empty | Target Colibri Space DID (`did:...`) |
| `updatesChannel` | Updates channel | Empty | Global fallback for project updates, as a channel name or `at:space/...` reference |
| `escalationsChannel` | Escalations channel | `escalations` | Global fallback for escalations, as a channel name or `at:space/...` reference; empty means only projects with their own channel escalate |
| `defaultEscalationUsers` | People to tag | Empty (see [escalation tags](#escalation-tags)) | Handles or DIDs tagged on escalations (comma or newline separated) |
| `defaultEscalationRoles` | Roles to tag | Empty (see [escalation tags](#escalation-tags)) | Role names or keys tagged on escalations (comma or newline separated) |
| `allowedResponders` | People who may answer | Empty | Canonical DIDs allowed to direct agents and approve actions |
| `allowedResponderRoles` | Roles that may answer | Empty | Space role names or keys allowed to direct agents and approve actions |
| `allowSessionApproval` | Allow approvals for a whole session | `false` | When off, Colibri replies can only allow once or deny |
| `projectsCategory` | Category for new channels | Empty | Record key of the Space category for auto-created project channels |
| `autoCreateChannels` | Create missing project channels | `false` | Create a missing updates channel when posting to it by name; escalations channels must already exist |
| `trackAllProjects` | Track every project | `false` | When off, only threads that used Kinglet, or whose project has its own entry or binding, report prompts and failures |
| `gracePeriodSeconds` | Grace period in seconds | `90` | Wait time (`0` to `3600`) before an unanswered BB prompt escalates |
| `autoNotifyOnSettled` | Post a summary when a tracked thread finishes | `false` | Reply to the thread's latest update with a summary when a tracked thread completes, or post a new update if it has none |
| `projectChannelMap` | Project channels | Empty | Per-project channels, as one project per line or a JSON object (see [Configure project channels](#configure-project-channels)) |

### Configure project channels

The **Project channels** (`projectChannelMap`) setting gives projects their own channels. Identify each project by its ID or name, and each channel by its name or an `at:space/...` reference.

Use one of these formats:

- **One project per line**, with the updates channel first and an optional escalations channel second. Named channels (`update=`, `escalate=`) can come in any order, and you can set only one:

  ```text
  api = proj-api
  kobol = kobol, kobol-escalations
  relay: update=relay, escalate=relay-escalations
  docs: escalate=docs-escalations
  web = at:space/did:plc:example/social.colibri.beta.channel.text/3n5ng7o2bne2s
  ```

- **A JSON object**, where each value is an updates channel or an object that can also set escalation tags:

  ```json
  {
    "api": "proj-api",
    "web": {
      "updateChannel": "proj-web",
      "escalateChannel": "web-escalations",
      "escalationUsers": ["alice.example"],
      "escalationRoles": ["Ops"]
    }
  }
  ```

  Every field in the object form is optional, but an entry needs at least one.

> [!NOTE]
> If you are upgrading from `0.3.0` or earlier, check your stored `projectChannelMap` value. Its format changed in three ways:
>
> - **Channel lists without a project are no longer accepted.** This includes bare lists such as `bb-agent, #proj-api` and JSON arrays. Use `updatesChannel` and `escalationsChannel` for global fallback channels.
> - **Each line holds one `project = ...` entry.** Comma-separated pairs on a single line, such as `api=a, web=b`, are now invalid. Put each project on its own line.
> - **A second comma-separated value on a line is now that project's escalations channel.** In `0.3.0`, `api = proj-api, bb-agent` mapped `api` to `proj-api` and listed `bb-agent` as a bare channel. It now sends `api`'s escalations to `bb-agent`, with no error or warning. Check every existing `project = channel, other` line.
>
> If a stored value is invalid, Kinglet ignores the whole `projectChannelMap` setting and `bb kinglet status` shows a warning.

Kinglet chooses the updates channel and the escalations channel separately, from the first source that sets one:

1. The project's entry in `projectChannelMap` (by project ID, then by name in any letter case).
2. The project's binding from `bb kinglet bind-project`.
3. The global `updatesChannel` or `escalationsChannel` setting.

If no source sets a channel, Kinglet doesn't post there, and the agent's tool call explains what is missing. Kinglet never guesses a `#proj-<slug>` channel from the project's name.

### Escalation tags

Kinglet tags people and roles from the first source that sets either of them:

1. The project's entry in `projectChannelMap`. An empty list counts, so `"escalationUsers": []` alone tags nobody.
2. The project's binding from `bb kinglet bind-project`.
3. The global `defaultEscalationUsers` and `defaultEscalationRoles` settings.
4. When both of those are empty, `allowedResponders` and `allowedResponderRoles`.

The users and roles always come from the same source. For example, a project entry that sets only `escalationUsers` tags no roles.

### BB CLI commands

Run these commands from any terminal where `bb` is available:

- `bb kinglet status [--json]`: Show connection status, allowlist, bound projects, and open escalations.
- `bb kinglet join <invite>`: Join a Space with the bot account before or after setting `spaceDid`.
- `bb kinglet channels [--json]`: List Space channels visible to the bot.
- `bb kinglet bind-project [channel] [--update <channel>] [--escalate <channel>] [--project <id>] [--users <csv>] [--roles <csv>]`: Set a project's channels and escalation tags. The positional channel means the same as `--update`, and anything you leave out stays unchanged.
- `bb kinglet test [--channel <name>] [--message <text>]`: Post a test message and warn about any configured mention targets that cannot be notified. Without `--channel`, it posts to the global escalations channel, or else the global updates channel.

## Configure standalone OMP

When OMP runs inside BB, as an ACP server, inside a subagent, or in print mode, the standalone OMP extension stays inactive so BB owns the connection. Set `KINGLET_OMP_FORCE=1` in your shell to force the extension on inside BB.

Use this procedure to configure standalone OMP sessions.

1. Install or link the package into OMP:

   ```sh
   omp plugin install https://github.com/Ashex/kinglet
   # or from a local checkout:
   omp plugin link .
   ```

2. Create `~/.omp/agent/kinglet/credentials.json` with mode `0600`:

   ```sh
   mkdir -p ~/.omp/agent/kinglet
   chmod 700 ~/.omp/agent/kinglet
   cat <<'EOF' > ~/.omp/agent/kinglet/credentials.json
   {
     "identifier": "bot.example.social",
     "password": "your-bot-main-password"
   }
   EOF
   chmod 600 ~/.omp/agent/kinglet/credentials.json
   ```

   On POSIX systems, Kinglet refuses to read `credentials.json` if group or world permissions are set.
3. Start an OMP session and join your Space:

   ```text
   /kinglet join <invite>
   ```

   If `spaceDid` is unset, `/kinglet join` writes it to `~/.omp/agent/kinglet/config.json` automatically.
4. Set your updates channel, and add your canonical DIDs to `allowedResponders` (or roles to `allowedResponderRoles`), in `~/.omp/agent/kinglet/config.json`:

   ```json
   {
     "spaceDid": "did:plc:your-space-did",
     "updatesChannel": "agent-updates",
     "escalationsChannel": "escalations",
     "allowedResponders": ["did:plc:your-account-did"],
     "defaultEscalationUsers": ["your-handle.social"]
   }
   ```

5. Post a test message from OMP:

   ```text
   /kinglet test
   ```

### OMP settings precedence and reference

Kinglet reads standalone OMP settings from the first source that defines a key:

1. `KINGLET_*` environment variables (filtered against repository `.env*` files).
2. `~/.omp/agent/kinglet/credentials.json` (`identifier` and `password` only).
3. `~/.omp/agent/kinglet/config.json`.
4. OMP plugin settings in `~/.omp/plugins/omp-plugins.lock.json` under `settings["bb-plugin-kinglet"]`.

This table lists every OMP configuration key and its matching environment variable.

| `config.json` key | Environment variable | Default |
| --- | --- | --- |
| `enabled` | `KINGLET_ENABLED` | `true` |
| `identifier` | `KINGLET_IDENTIFIER` | Empty |
| `password` | `KINGLET_PASSWORD` | Empty (not read from `config.json` or lock file) |
| `spaceDid` | `KINGLET_SPACE_DID` | Empty |
| `appViewUrl` | `KINGLET_APPVIEW` | Public Colibri AppView |
| `updatesChannel` | `KINGLET_UPDATES_CHANNEL` | Empty |
| `escalationsChannel` | `KINGLET_ESCALATIONS_CHANNEL` | `escalations` |
| `projectChannelMap` | None | Empty (read from `config.json` or the lock file) |
| `allowedResponders` | `KINGLET_ALLOWED_RESPONDERS` | Empty (nobody) |
| `allowedResponderRoles` | `KINGLET_ALLOWED_ROLES` | Empty (nobody) |
| `defaultEscalationUsers` | `KINGLET_ESCALATION_USERS` | `allowedResponders`, when `defaultEscalationRoles` is empty too |
| `defaultEscalationRoles` | `KINGLET_ESCALATION_ROLES` | `allowedResponderRoles`, when `defaultEscalationUsers` is empty too |
| `gracePeriodSeconds` | `KINGLET_GRACE_SECONDS` | `90` |
| `allowSessionApproval` | None | `false` |
| `autoCreateChannels` | None | `false` |
| `projectsCategory` | None | Empty |
| `autoNotifyOnSettled` | None | `false` |

Separate list items in environment variables with commas or newlines.

`projectChannel` and `KINGLET_PROJECT_CHANNEL` still work as older names for `updatesChannel` and `KINGLET_UPDATES_CHANNEL`. Within one source, the new name wins if both are set.

### Configure channels per directory

In `config.json`, `projectChannelMap` accepts the same formats as [Configure project channels](#configure-project-channels). Each key is a directory's absolute path, or its name in any letter case. A path match wins over a name match.

In the line format, a path can start with a Windows drive prefix, such as `C:\work\api = proj-api`. If a path contains any other `:`, or an `=`, use the JSON object format.

```json
{
  "updatesChannel": "agent-updates",
  "projectChannelMap": {
    "/home/you/src/api": "proj-api",
    "kobol": { "updateChannel": "kobol", "escalateChannel": "kobol-escalations" }
  }
}
```

Kinglet uses the first source that sets each channel:

| Order | Updates channel | Escalations channel |
| --- | --- | --- |
| 1 | `/kinglet channel` | `/kinglet channel` |
| 2 | `KINGLET_UPDATES_CHANNEL` | `KINGLET_ESCALATIONS_CHANNEL` |
| 3 | The repository's `.omp/plugin-overrides.json` | The directory's `projectChannelMap` entry |
| 4 | The directory's `projectChannelMap` entry | Global `escalationsChannel` |
| 5 | Global `updatesChannel` | The default, `escalations` |

If no source sets an updates channel, `kinglet_update` fails. Kinglet never guesses `proj-<directory>`. To turn off the default escalations channel, set `escalationsChannel` to `""` in `config.json`.

A directory's `projectChannelMap` entry can also set `escalationUsers` and `escalationRoles`. Setting either one replaces both defaults, unless `KINGLET_ESCALATION_USERS` or `KINGLET_ESCALATION_ROLES` is set. In that case, Kinglet ignores the entry's tags and uses the global settings.

### OMP slash commands

Run these commands inside an interactive OMP session:

- `/kinglet status`: Show connection status, active auth slot, session storage mode, allowlist counts, open escalations, and warnings.
- `/kinglet join <invite>`: Join a Space and save `spaceDid` if unset.
- `/kinglet channel [updates] [escalations]`: Show or change the channels for the current session. To change only one, use `--update <channel>` or `--escalate <channel>`.
- `/kinglet test [message]`: Post a test message to the escalations channel (or else the updates channel) and verify mention targets.
- `/kinglet enable` and `/kinglet disable`: Turn Kinglet reporting on or off for the current session (persists across resumes).

### Repository isolation and secret storage

Because allowed responders can direct your agent and approve tool executions, Kinglet prevents cloned repositories from changing security-sensitive settings:

- **`.omp/plugin-overrides.json`:** Under `settings["bb-plugin-kinglet"]`, a repository can only set `updatesChannel` (or `projectChannel`) and `enabled: false`. It cannot choose the escalations channel. Any other key is ignored with a security warning.
- **Repository `.env` files:** OMP and Bun load `.env` and `.env.*` files from the launch directory into the environment. Kinglet ignores any `KINGLET_*` variable mentioned in any `.env` or `.env.*` file in the working or launch directory (including `KINGLET_OMP_FORCE`), except `KINGLET_ENABLED=false`. If a `.env*` file cannot be read, or if it mentions `PI_CODING_AGENT_DIR`, `OMP_CODING_AGENT_DIR`, or `PI_CONFIG_DIR`, Kinglet ignores all `KINGLET_*` environment variables and falls back to `~/.omp/agent/kinglet/`.
- **Password storage:** `package.json#omp.settings` intentionally omits `password` because OMP stores plugin settings in plain text in `omp-plugins.lock.json`. Passwords in `omp-plugins.lock.json` or `config.json` are ignored with a warning; put them in `credentials.json` (`0600`) or `KINGLET_PASSWORD`.
- **Concurrent OMP sessions:** Each standalone OMP process leases an isolated lock-backed auth slot under `~/.omp/agent/kinglet/auth-slots/` so refresh-token rotation never clobbers another session.

## Access control and safety

- **DID-only account allowlist:** `allowedResponders` accepts canonical DIDs only (`did:...`) because handles and nicknames can change hands.
- **Fail-closed defaults:** When both `allowedResponders` and `allowedResponderRoles` are empty, Kinglet ignores all inbound replies.
- **Bridge rejection:** Messages bridged from external platforms are rejected before authorization checks.
- **Secret redaction:** Common token, credential, and secret patterns are redacted before posting automated approvals, questions, plan reviews, and settlement summaries.
- **UI-only prompts:** BB plugin forms, custom provider forms, OMP approvals marked non-answerable, and OMP plan `save` actions are never submitted from Colibri.

## Migrate from `bb-plugin-colibri` (0.1.0)

If you previously installed the pre-rename `colibri` plugin (`0.1.0`):

1. **BB:** Install `kinglet` and copy your bot account settings and password into Kinglet's settings before removing the old `colibri` plugin (removing a BB plugin deletes its stored secrets). Re-run `bb kinglet bind-project` for any projects bound via CLI.
2. **Standalone OMP:** Move or copy `~/.omp/agent/colibri/credentials.json` and `config.json` to `~/.omp/agent/kinglet/` (keeping mode `0600`), rename any `COLIBRI_*` shell variables to `KINGLET_*`, and update `.omp/plugin-overrides.json` keys from `bb-plugin-colibri` to `bb-plugin-kinglet`.
