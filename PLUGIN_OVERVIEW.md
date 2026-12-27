## What you get

Kinglet connects your coding agents to a [Colibri Social](https://colibri.social) Space so teammates can follow progress and unblock agents from chat. Each project reports to its own channel, and unanswered approvals, questions, or agent escalations go to a dedicated escalations channel.

## Status updates

Agents post milestones with `kinglet_post_status` and can attach images or binary files from the workspace or thread storage. Each update lands as a flat message in the project channel. Follow-up details open a thread under that update only when needed, and long updates split across messages without breaking code blocks.

## Escalations and replies

Agents call `kinglet_escalate` when they need a human decision, tagging the people or roles you choose, linking back to the project channel, and attaching screenshots or files when helpful. Unanswered BB approvals and structured questions escalate after a grace period; forms that only BB can render post a notice without copying form contents.

Reply directly to an escalation, to a status update, or inside a thread under either message to send text, images, or files back to the agent. Agents close resolved escalations with `kinglet_resolve_escalation`.

## Access control

Only Colibri accounts and Space roles you allow can answer agents or approve actions. The allowlist starts empty, so Kinglet ignores all replies until you add at least one account DID or role. Messages bridged from external platforms are rejected.

## Requirements

You need a Colibri account for the bot, its main password (app passwords do not support ATProto Spaces), and an invite to your Space. Enter the bot account in Kinglet's settings, run `bb kinglet join <invite>`, and verify the connection with `bb kinglet status`.
