# Zammad integration

Zammad tickets become tasks in one Paperclip project. Paperclip handles them with the same
care as other outside content.

| Zammad | Paperclip |
|---|---|
| New ticket (any trigger that calls the webhook) | Task created, assigned to the integration's agent if one is set |
| Customer article | Quarantined comment ("Customer … wrote") |
| Agent article written in Zammad | Comment ("… wrote in Zammad", marked if internal) |
| Ticket closed, merged or removed | Task marked done; reopening the ticket reopens it |
| ← Task comment | **Internal note** on the ticket |
| ← **Reply to customer** (explicit action on the task) | Email to the customer, or a public note |
| ← Task done | Ticket closed (only if *Close the ticket when the task is done* is on) |

## Customer content is untrusted

A ticket's text comes from outside the company, and anyone can open a ticket. So:

- the task gets the **low-trust review** containment chat channels use. Only the
  integration's agent may work on it, and only with read-only and test tools; its output goes
  through review;
- customer comments are quarantined (`sourceTrust.disposition = "quarantined"`);
- nothing reaches the customer unless a person or agent uses **Reply to customer**
  (`POST /api/issues/{id}/integration-replies`). That needs permission to comment on the
  task and to use the integration. Ordinary comments only ever become internal notes.

## Set up

1. In Zammad, create an access token for an agent account (with `ticket.agent`).
2. In Paperclip: **Settings → Integrations → Connect a service → Zammad**. Enter the project,
   the Zammad URL (https), the token, and optionally the handling agent.
3. In Zammad, under **Manage → Webhook**, add a webhook:
   - **Endpoint:** the integration's webhook URL;
   - **HMAC signature token:** a long random value, also saved in Paperclip as the webhook
     secret.
4. In Zammad, under **Manage → Trigger**, choose when to call it. For example: "Action is
   created or updated" with webhook = the one above.

Paperclip requires `X-Hub-Signature-256` (HMAC-SHA256 of the body) and does not accept the
SHA-1 header alone. Retries are recognized by the article ID (or the ticket's
`updated_at`), because `X-Zammad-Delivery` is random per request.

Notes Paperclip writes carry `X-Zammad-Suppress-Notifications: true`. Articles Paperclip
creates are linked, so the webhook that echoes them back is ignored.

Source: docs.zammad.org (REST API) and admin-docs.zammad.org (webhooks), checked 2026-12-01.
