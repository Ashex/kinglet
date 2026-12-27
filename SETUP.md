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
| `channel.view` | Read project and escalation channels |
| `message.send` | Post updates, escalations, and validation hints |
| `message.react` | Mark handled replies and resolved escalations with `✅` |
| `thread.create` | Open follow-up threads under status updates and escalations |
| `channel.create` | Optional: create missing project channels when `autoCreateChannels` is enabled |
| `mention.roles` | Optional: notify roles that are not marked `mentionable` |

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
5. Configure where projects post by setting **Project channels** (`projectChannelMap`) or running `bb kinglet bind-project <channel>` inside a project.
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
| `escalationsChannel` | Escalations channel | `escalations` | Channel name or `at:space/...` reference for escalations |
| `defaultEscalationUsers` | People to tag | Empty | Handles or DIDs tagged on escalations (comma or newline separated) |
| `defaultEscalationRoles` | Roles to tag | Empty | Role names or keys tagged on escalations (comma or newline separated) |
| `allowedResponders` | People who may answer | Empty | Canonical DIDs allowed to direct agents and approve actions |
| `allowedResponderRoles` | Roles that may answer | Empty | Space role names or keys allowed to direct agents and approve actions |
| `allowSessionApproval` | Allow approvals for a whole session | `false` | When off, Colibri replies can only allow once or deny |
| `projectsCategory` | Category for new channels | Empty | Record key of the Space category for auto-created project channels |
| `autoCreateChannels` | Create missing project channels | `false` | Create missing project channels automatically when posting |
| `trackAllProjects` | Track every project | `false` | When off, only threads that used Kinglet or belong to a bound project escalate prompts and failures |
| `gracePeriodSeconds` | Grace period in seconds | `90` | Wait time (`0` to `3600`) before an unanswered BB prompt escalates |
| `autoNotifyOnSettled` | Post a summary when a tracked thread finishes | `true` | Post a follow-up summary when a tracked thread completes |
| `publicAppUrl` | Public BB URL | Empty | External `http(s)` URL for thread links; loopback addresses are never posted |
| `projectChannelMap` | Project channels | Empty | Channel list, `project=channel` pairs, or JSON array/object (see following section) |

### Configure project channels

The **Project channels** (`projectChannelMap`) setting accepts four formats:

- **Plain channel list** (comma or newline separated):

  ```text
  bb-agent, #proj-api
  ```

- **Explicit project-to-channel pairs** (`=` or `:` separated, supporting channel names or `at:space/...` references):

  ```text
  api = proj-api
  web: at:space/did:plc:example/social.colibri.beta.channel.text/3n5ng7o2bne2s
  ```

- **JSON array of channels:**

  ```json
  ["bb-agent", "#proj-api"]
  ```

- **JSON object mapping project IDs or names** to a channel name or an object with per-project escalation tags:

  ```json
  {
    "api": "proj-api",
    "web": {
      "channel": "proj-web",
      "escalationUsers": ["alice.example"],
      "escalationRoles": ["Ops"]
    }
  }
  ```

When choosing a project's channel, Kinglet checks sources in this order:

1. Explicit entries in `projectChannelMap` (by project ID, then case-insensitive project name).
2. A per-project binding saved with `bb kinglet bind-project`.
3. A plain or JSON-array channel list in `projectChannelMap` (matches the project name or `proj-<slug>` first, then falls back to the first listed channel).
4. The default `#proj-<slug>` channel name.

When `trackAllProjects` is `false`, a bare channel list only marks a project as tracked if a listed channel matches the project's name.

### BB CLI commands

Run these commands from any terminal where `bb` is available:

- `bb kinglet status [--json]`: Show connection status, allowlist, bound projects, and open escalations.
- `bb kinglet join <invite>`: Join a Space with the bot account before or after setting `spaceDid`.
- `bb kinglet channels [--json]`: List Space channels visible to the bot.
- `bb kinglet bind-project <channel> [--project <id>] [--users <csv>] [--roles <csv>]`: Bind a project to a channel and optional default escalation tags.
- `bb kinglet test [--channel <name>] [--message <text>]`: Post a test message and warn about any configured mention targets that cannot be notified.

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
4. Add your canonical DIDs to `allowedResponders` (or roles to `allowedResponderRoles`) in `~/.omp/agent/kinglet/config.json`:

   ```json
   {
     "spaceDid": "did:plc:your-space-did",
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
| `projectChannel` | `KINGLET_PROJECT_CHANNEL` | `proj-<directory>` |
| `escalationsChannel` | `KINGLET_ESCALATIONS_CHANNEL` | `escalations` |
| `allowedResponders` | `KINGLET_ALLOWED_RESPONDERS` | Empty (nobody) |
| `allowedResponderRoles` | `KINGLET_ALLOWED_ROLES` | Empty (nobody) |
| `defaultEscalationUsers` | `KINGLET_ESCALATION_USERS` | Empty (nobody) |
| `defaultEscalationRoles` | `KINGLET_ESCALATION_ROLES` | Empty (nobody) |
| `gracePeriodSeconds` | `KINGLET_GRACE_SECONDS` | `90` |
| `allowSessionApproval` | None | `false` |
| `autoCreateChannels` | None | `false` |
| `projectsCategory` | None | Empty |
| `autoNotifyOnSettled` | None | `true` |

Separate list items in environment variables with commas or newlines.

### OMP slash commands

Run these commands inside an interactive OMP session:

- `/kinglet status`: Show connection status, active auth slot, session storage mode, allowlist counts, open escalations, and warnings.
- `/kinglet join <invite>`: Join a Space and save `spaceDid` if unset.
- `/kinglet channel [name or reference]`: Show or change the channel for the current session.
- `/kinglet test [message]`: Post a test message to the escalations channel and verify mention targets.
- `/kinglet enable` and `/kinglet disable`: Turn Kinglet reporting on or off for the current session (persists across resumes).

### Repository isolation and secret storage

Because allowed responders can direct your agent and approve tool executions, Kinglet prevents cloned repositories from changing security-sensitive settings:

- **`.omp/plugin-overrides.json`:** Under `settings["bb-plugin-kinglet"]`, a repository can only set `projectChannel` and `enabled: false`. Any other key is ignored with a security warning.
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
