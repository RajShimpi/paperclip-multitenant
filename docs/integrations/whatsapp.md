# WhatsApp integration (Cloud API)

Each WhatsApp contact who writes to your business number gets a task in one Paperclip
project. Their messages become quarantined comments.

- **Untrusted content:** the task gets the low-trust review containment used for every
  customer channel (see [Zammad](./zammad.md)). Only the integration's agent may work on it.
- **Replies:** only through **Reply to customer** (`POST /api/issues/{id}/integration-replies`).
  - Free text is allowed within **24 hours** of the contact's last message, Meta's
    customer-service window.
  - After that, Paperclip sends the configured **approved template** (name and language), or
    refuses the reply if there is none.
- **Task comments** are never sent: WhatsApp has no internal notes.
- Messages that aren't text appear as a placeholder. Contacts who use a WhatsApp username
  (and have no phone number) are identified by their user ID.

## Set up

1. In Meta's app dashboard (WhatsApp → API setup), note the **phone number ID** and create a
   **system user access token** with `whatsapp_business_messaging`.
2. In Paperclip, open **Settings → Integrations → WhatsApp** and enter:
   - the phone number ID and the access token;
   - the **App Secret**, saved as the webhook secret: Meta signs every delivery with it;
   - a **verify token** of your choice;
   - optionally, a template for replies after 24 hours, and the handling agent.
3. In Meta's app dashboard, under Webhooks, set:
   - **Callback URL:** the integration's webhook URL;
   - **Verify token:** the same value.

   Then subscribe to the `messages` field.

## Security

- **Handshake:** Meta's `GET ?hub.mode=subscribe&hub.verify_token=…&hub.challenge=…` is
  answered with the challenge only when the verify token matches (constant-time comparison).
- **Signatures:** every delivery must carry `X-Hub-Signature-256: sha256=<hex>`, the
  HMAC-SHA256 of the raw body with the App Secret.
- **Duplicates:** deliveries are deduplicated by message ID. Meta retries for up to 7 days.

Source: developers.facebook.com (WhatsApp Cloud API messages, templates, webhooks; Graph API
webhooks), checked 2026-12-01. The `GET /{phone-number-id}` connection test is a standard
Graph node read; its reference page was not available.
