# Kinglet

Kinglet connects coding agents to a [Colibri Social](https://colibri.social) Space so agents can post project status updates, escalate decisions to people, and receive replies directly from chat.

One package (`bb-plugin-kinglet`) serves two hosts:

- **BB**, as the `kinglet` plugin.
- **OMP** (`@oh-my-pi/pi-coding-agent`), as the `kinglet` extension for sessions running outside BB.

## What Kinglet does

- **Flat updates with lazy threads:** Agents post milestones to a project channel with `kinglet_post_status` and can attach images or binary files. Follow-up details open a thread under that update only when needed.
- **Targeted escalations:** Agents call `kinglet_escalate` to tag specific people or roles in an escalations channel (with optional attached images or files) and close resolved questions with `kinglet_resolve_escalation`.
- **Unanswered prompt safety net:** Approvals, structured questions, and plan reviews that stay unanswered past a grace period escalate automatically, while secrets are redacted and UI-only forms stay inside the host.
- **Two-way allowlisted replies and attachments:** Replies (including images and files) to escalations, status updates, or threads under either message route back to the agent only when sent by an explicitly allowed account DID or Space role.

## Install

You need Node.js 22 or later, a dedicated Colibri account with its main password (app passwords do not support ATProto Spaces), and an invite to your Space.

### Install in BB

Install from GitHub or from a local checkout (run `npm install` first for a local checkout):

```sh
bb plugin install https://github.com/Ashex/kinglet
# or from a local checkout:
bb plugin install .
```

Next, add the bot account in Kinglet's settings, join your Space with `bb kinglet join <invite>`, and set your responder allowlist. For every setting and CLI command, see [Setup guide](SETUP.md).

### Install in standalone OMP

Install or link the package into OMP:

```sh
omp plugin install https://github.com/Ashex/kinglet
# or from a local checkout:
omp plugin link .
```

Next, save credentials in `~/.omp/agent/kinglet/credentials.json` with mode `0600`, join your Space with `/kinglet join <invite>`, and configure `allowedResponders` in `~/.omp/agent/kinglet/config.json`. For full OMP configuration and security rules, see [Setup guide](SETUP.md).

## Documentation

- [Setup guide](SETUP.md): BB and standalone OMP configuration, project channel formats, CLI and slash commands, and access controls.
- [Development guide](DEVELOPMENT.md): architecture, module boundaries, tests, host integration contract, and release steps.
- [Colibri SDK findings](docs/colibri-sdk-findings.md): verified `@colibri-social/*` package behaviors and workarounds.
- [Agent skill](skills/kinglet/SKILL.md): instructions loaded for agents using the Kinglet tools.

## License

Kinglet is licensed under the [Mozilla Public License 2.0](LICENSE).
