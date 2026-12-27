## What it does

Colibri Coordinator connects your agents to a Colibri Space. Agents post status updates to a channel for each project, and ask for help in an escalations channel. When someone replies in Colibri, the reply goes back to the agent that asked.

## Status updates

Agents post with `colibri_post_status`. Each update is one message in the project channel. Follow-up details go into a thread under that message, which is only created when there is something to put in it. Long updates are split into several messages, with code blocks intact.

## Escalations

Agents call `colibri_escalate` when they need a decision. The message links to the project channel and tags the people or roles you choose. Approvals and questions that nobody answers in BB can be escalated after a grace period.

Answer by replying to the message or by opening a thread on it. When the question is settled, the agent closes it with `colibri_resolve_escalation`.

## Who can answer

Only accounts and roles you list can send replies to an agent. The list starts out empty, so nobody can until you add someone. Accounts are listed by DID, because handles and nicknames can change hands. Messages that a bridge brings in from another platform are never accepted.

## Setup

You need a Colibri account for the bot, its main password, and an invite to a Space. App passwords don't work with Spaces. Enter the account in the settings, then run `bb colibri join <invite>`. `bb colibri status` shows the connection and open escalations.
