# Kinglet

Kinglet connects coding agents to a [Colibri Social](https://colibri.social) Space so agents can post project status updates, escalate decisions to people, and receive replies directly from chat.

One package (`bb-plugin-kinglet`) serves two hosts:

- **BB**, as the `kinglet` plugin.
- **OMP** (`@oh-my-pi/pi-coding-agent`), as the `kinglet` extension for sessions running outside BB.

## What Kinglet does

- **Per-project channels:** Each project has an updates channel and an escalations channel, with global fallbacks. The operator chooses them, not the agent.
- **Flat updates:** Agents post milestones with `kinglet_update`, each as one body of Markdown with optional images or files, and without a thread.
- **Targeted escalations:** Agents ask for decisions with `kinglet_escalate`, which tags the people or roles configured for the project, or else whoever may answer.
- **Threaded follow-ups and resolution:** `kinglet_respond` answers a person where they wrote, in a thread or in the channel. To add to its own update, escalation, or inline reply, the agent posts in a thread under it, which Kinglet opens or reuses. The same tool closes settled escalations.
- **Response history and reactions:** Agents review earlier replies with `kinglet_list_responses` and acknowledge them with `kinglet_react`.
- **Unanswered prompt safety net:** Approvals, structured questions, and plan reviews that stay unanswered past a grace period escalate automatically. Secrets are redacted, and UI-only forms stay inside the host.
- **Allowlisted replies and attachments:** Text, images, and files sent in reply reach the agent only from an allowed account DID or Space role.

## Install

You need Node.js 22 or later, a dedicated Colibri account with its main password (app passwords do not support ATProto Spaces), and an invite to your Space.

### Install in BB

Install from GitHub or from a local checkout (run `npm install` first for a local checkout):

```sh
bb plugin install https://github.com/Ashex/kinglet
# or from a local checkout:
bb plugin install .
```

Next, add the bot account in Kinglet's settings and join your Space with `bb kinglet join <invite>`. Then set your updates channel and responder allowlist. For every setting and CLI command, see [Setup guide](SETUP.md).

### Install in standalone OMP

Install or link the package into OMP:

```sh
omp plugin install https://github.com/Ashex/kinglet
# or from a local checkout:
omp plugin link .
```

Next, save credentials in `~/.omp/agent/kinglet/credentials.json` with mode `0600`, join your Space with `/kinglet join <invite>`, and configure `updatesChannel` and `allowedResponders` in `~/.omp/agent/kinglet/config.json`. For full OMP configuration and security rules, see [Setup guide](SETUP.md).

## Documentation

- [Setup guide](SETUP.md): BB and standalone OMP configuration, project channel formats, CLI and slash commands, and access controls.
- [Development guide](DEVELOPMENT.md): architecture, module boundaries, tests, host integration contract, and release steps.
- [Colibri SDK findings](docs/colibri-sdk-findings.md): verified `@colibri-social/*` package behaviors and workarounds.
- [Agent skill](skills/kinglet/SKILL.md): instructions loaded for agents using the Kinglet tools.

## License

Kinglet is licensed under the [Mozilla Public License 2.0](LICENSE).
