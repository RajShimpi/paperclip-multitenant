# Crisp integration

Crisp chat conversations become tasks in one Paperclip project.

| Crisp | Paperclip |
|---|---|
| `message:send` from a visitor | Task created on first message (assigned to the integration's agent if set); each message becomes a quarantined comment |
| `session:set_state` resolved / unresolved | Task done / reopened |
| ← Task comment | **Private note** in the conversation |
| ← **Reply to customer** (explicit action) | Text message to the visitor |
| ← Task done | Conversation resolved (only if *Resolve the conversation when the task is done* is on) |

Messages that aren't text (files, carousels…) appear as a placeholder that points to Crisp.

## Customer content is untrusted

This works the same as for [Zammad](./zammad.md): the task gets low-trust review containment,
visitor comments are quarantined, and only the explicit **Reply to customer** action
(`POST /api/issues/{id}/integration-replies`) sends anything to the visitor.

## Set up

1. Create a Crisp plugin in the Marketplace. Request a token with the
   `website:conversation:messages` and `website:conversation:states` scopes, and install the
   plugin on your website.
2. In Paperclip: **Settings → Integrations → Connect a service → Crisp**. Enter the project,
   the website ID, the plugin token identifier and key, and the hook signing secret.
3. Add a **plugin hook** for `message:send` and `session:set_state` that points to the
   integration's webhook URL.

### Signatures

Plugin hooks are signed. Paperclip computes HMAC-SHA256 over `[timestamp;raw body]` with the
signing secret, compares it with `X-Crisp-Signature`, and refuses hooks whose
`X-Crisp-Request-Timestamp` is more than 5 minutes off (replays). Crisp does not document
whether the signature is hex or base64, so both are accepted.

Website hooks are **not signed**. If you use them, set *Hook type* to *Website hook* and
append `?key=<webhook secret>` to the URL. The key is compared in constant time and query
strings are not logged, but a signed plugin hook is the safer choice.

Source: docs.crisp.chat (REST API v1, plugin and website hooks), checked 2026-12-01.
