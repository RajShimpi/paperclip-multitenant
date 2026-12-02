# Plane integration

Two-way sync between one [Plane](https://plane.so) project and one Paperclip project.

| Plane | Paperclip |
|---|---|
| Work item created or updated | Task created or updated (title, description, status, priority) |
| Work item comment created | Task comment (system author, prefixed "From Plane") |
| ← Work item created or updated | Task created or updated by a person or agent |
| ← Work item comment | Task comment |

Not synced: Plane assignees (Plane sends user IDs, and there is no user mapping yet),
deletions and archives (deleting a work item leaves the task in place), labels, cycles and
modules. Tasks created from Plane are **unassigned**. A person decides whether an agent
works on them.

## Set up

You need the **Integrations** permission (company owners and admins).

1. In Plane, create an API key under **Profile settings → Personal access tokens**.
2. In Paperclip, open **Settings → Integrations → Connect Plane**. Enter:
   - the Paperclip project to sync;
   - the Plane API URL: `https://api.plane.so` for Plane Cloud, or your instance URL;
   - the workspace slug (from the Plane URL) and the Plane project ID (a UUID);
   - the API key.
3. Click **Test connection**. Paperclip calls `GET /api/v2/users/me/` and reads the project.
4. In Plane, create a workspace webhook (work items and work item comments):
   - **URL:** the webhook URL shown on the integration;
   - **Secret:** copy Plane's generated secret (`plane_wh_…`) and save it on the integration
     as the webhook secret.

   Until a webhook secret is stored, Paperclip refuses every webhook for the integration.

The base URL must use `https`. For a local test server only, set
`PAPERCLIP_INTEGRATIONS_ALLOW_HTTP=true`.

## Security

- The API key and the webhook secret are envelope-encrypted (AES-256-GCM, key bound to the
  company and integration). The API returns only the last four characters of the key.
- Every webhook is checked against `X-Plane-Signature`: an HMAC-SHA256 hex digest of the raw
  body, keyed with the webhook secret and compared in constant time. Unknown integrations and
  bad signatures both answer `401`, so the endpoint reveals nothing. Rejections are recorded
  in the audit log as `integration.webhook_rejected`.
- Deliveries are deduplicated by Plane's `event_id`, which stays the same across Plane's
  retries.
- A webhook only affects the Paperclip project its integration is linked to. Work items from
  another Plane project are ignored.
- Who can see an integration: integration managers; people granted access to it; and people
  whose project role on its project includes `project:integrations_use` (project admins and
  developers). Everyone else gets `404`.

## Echo prevention

Every link between a task and a work item stores:

- Plane's `updated_at` from the last write or read. A webhook that is no newer is Paperclip's own
  change coming back, and is ignored.
- a fingerprint of the task's synced fields. A task change that does not alter them is not
  sent again.

Changes Paperclip makes because of a Plane webhook are recorded as the integration
(`integration:<id>`), and the outbox never sends those back. Paperclip's own writes to Plane
carry `external_source: "paperclip"`, and Plane comments with that marker are ignored.

## Delivery and failures

Incoming events and outgoing updates are stored first, then processed by the integration
delivery worker:

- Retries back off from 30 seconds, doubling up to 6 hours, with jitter. Plane's
  `Retry-After` is honoured on `429`.
- After 8 attempts, or at once for errors that cannot succeed (`401`/`403`, other `4xx`),
  the item is marked **dead**. The person who connected the integration gets a notification.
  A refused API key also sets the integration's status to `error`.
- **Settings → Integrations → Failed deliveries** lists dead items, plus items held while the
  integration was paused. You can retry or discard each one. Resuming a paused integration
  requeues what it held.
- The worker uses no timer when idle. It wakes when a webhook or task change is stored, and
  when a retry is due.

## Limits

- Plane Cloud allows 60 API requests a minute per key.
- Each task change sends the task's current state, and changes waiting to be sent are
  combined. A burst of edits makes one call.
- Outgoing changes are queued from committed task activity in the server process. A task
  change made while the server crashes between commit and queueing is not sent. Edit the task
  again, or use **Retry**, to resend it.
- Sources: developers.plane.so (API v2 reference and webhooks), checked 2026-12-01. The
  work-item states list path (`/projects/{id}/states/`) follows the v2 pattern; its reference
  page was not available.
