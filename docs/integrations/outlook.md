# Outlook / Microsoft 365 mail integration

Email threads sent to one shared mailbox become tasks in one Paperclip project. Each email
becomes a quarantined comment.

- **Untrusted content:** the task gets the low-trust review containment used for every
  customer channel. Only the integration's agent may work on it.
- **Replies:** only through **Reply to customer**. Paperclip sends a Microsoft Graph `reply` to
  the latest email in the thread.
- **Task comments** are never emailed.
- **Echo protection:** emails sent from the mailbox itself are skipped.

## Set up (app-only, least privilege)

1. In Microsoft Entra ID, register an application:
   - add the **Microsoft Graph application permissions** `Mail.Read` and `Mail.Send`;
   - grant admin consent;
   - create a client secret.
2. **Limit the app to the one mailbox** with Exchange **RBAC for Applications**. For each of
   `Application Mail.Read` and `Application Mail.Send`, run `New-ManagementRoleAssignment` with a
   management scope that contains only that mailbox.

   Then remove the unscoped consent from Entra ID. Otherwise the app keeps access to every
   mailbox. Microsoft says scope changes take 30 minutes to 2 hours.
3. In Paperclip, open **Settings → Integrations → Outlook** and enter:
   - the tenant ID and the mailbox address;
   - the client ID and secret;
   - a random **notification secret** (at most 128 characters). Graph sends it back with every
     notification as `clientState`.

Paperclip then creates the Graph subscription itself. The server must be reachable over HTTPS
at its public URL (`PAPERCLIP_PUBLIC_URL`).

## How the subscription is kept

- **Creating it:** Paperclip creates a subscription for new messages in the Inbox and renews
  it one day before it expires. Graph allows under 7 days; Paperclip asks for 10,000 minutes.
  The renewal is a deadline the delivery worker keeps (`integrations.next_maintenance_at`).
  Nothing polls.
- **Validation:** when the subscription is created, Graph checks the URL with
  `?validationToken=`, and Paperclip echoes it as `text/plain`.
- **Notifications:** every notification must carry the `clientState`, compared in constant
  time. Graph does not sign notifications any other way.
- **Lifecycle events:**
  - `reauthorizationRequired` triggers an immediate renewal;
  - `subscriptionRemoved` and `missed` trigger an immediate re-creation. Missed mail is
    **not** backfilled.
- **Changing the notification secret** re-creates the subscription.

Source: learn.microsoft.com (client credentials, sendMail, reply, subscriptions, change
notifications, lifecycle events, RBAC for Applications), checked 2026-12-01.
