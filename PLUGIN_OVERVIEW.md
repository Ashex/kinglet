## What you get

Kinglet connects your coding agents to a [Colibri Social](https://colibri.social) Space so teammates can follow progress and unblock agents from chat. Set an updates channel and an escalations channel per project, with global channels as the fallback. Agents never choose where they post.

## Status updates

Agents post milestones with `kinglet_update`, with images or files attached when useful. Each update is a flat message in the project's updates channel.

## Escalations and replies

Agents call `kinglet_escalate` when they need a human decision, and Kinglet tags the people or roles you configured, or else whoever may answer. Unanswered BB approvals and questions escalate after a grace period.

Reply to an escalation or update to send text, images, or files back to the agent. It answers where you wrote with `kinglet_respond`, and adds to its own posts in a thread under them. The same tool closes settled escalations. Agents review earlier replies with `kinglet_list_responses` and acknowledge them with `kinglet_react`.

## Access control

Only Colibri accounts and Space roles you allow can answer agents or approve actions. The allowlist starts empty, so Kinglet ignores all replies until you add an account DID or role. Messages bridged from external platforms are rejected.

## Requirements

You need a Colibri account for the bot, its main password (app passwords do not support ATProto Spaces), and an invite to your Space. Enter the bot account in Kinglet's settings, run `bb kinglet join <invite>`, choose your channels, and check the connection with `bb kinglet status`.
