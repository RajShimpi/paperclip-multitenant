# Running Paperclip for several teams (multi-tenant)

This guide is for operators who run one Paperclip server for several companies, or for one
company whose people must only see their own projects. The design and its decisions are in
[MULTITENANT_PLAN.md](./MULTITENANT_PLAN.md).

## Concepts

- **Company:** the tenant. Every task, project, agent, integration, credential and audit
  record belongs to exactly one company.
- **Company roles:**

  | Role | Sees | Typical use |
  |---|---|---|
  | owner, admin | the whole company | runs the company, manages members, integrations, budgets, audit log |
  | operator | the whole company, no governance | legacy full member (stored `member` is the same role) |
  | manager | only assigned projects; can manage their members | team lead |
  | member (`project_member`) | only assigned projects | developer |
  | viewer | only assigned projects, read-only | stakeholder |

- **Project roles** apply to manager, member and viewer:
  - `project_admin`: everything in the project, including members and integrations;
  - `developer`: tasks, agents, runs, costs and integrations;
  - `viewer`: read-only.

  Managers always act as `project_admin` on their projects.
- **Hidden means 404.** A resource someone may not see answers like one that does not exist.

## Sign-in and accounts

- Passwords are hashed with argon2id, with a minimum of 12 characters. Repeated failed sign-ins
  lock the account and the source address for a while.
- **Two-factor authentication** (an authenticator app) is required for owners and admins. They
  are sent to set it up before they can continue. To opt out, set
  `PAPERCLIP_AUTH_REQUIRE_ADMIN_2FA=false`; this is not recommended.
- **Signup is by invite** (`PAPERCLIP_AUTH_SIGNUP_MODE`). An invite is for one email address,
  works once, expires after 7 days (`PAPERCLIP_INVITE_TTL_HOURS`), and can give access to
  specific projects with a project role. Invites can be resent and revoked.
- **Sessions** end after 12 idle hours and after 7 days at most
  (`PAPERCLIP_SESSION_IDLE_HOURS`, `PAPERCLIP_SESSION_MAX_DAYS`).
- **Email** (verification, password reset, invites) needs `PAPERCLIP_EMAIL_TRANSPORT=smtp`,
  `PAPERCLIP_SMTP_URL` and `PAPERCLIP_EMAIL_FROM`. For local testing,
  `PAPERCLIP_EMAIL_TRANSPORT=outbox` writes emails to `PAPERCLIP_EMAIL_OUTBOX_DIR`.

## Isolation, in layers

1. **Application checks.** Every route checks company access and the person's permissions
   (`can(actor, action, resource)`). Project-scoped roles get filtered lists and 404 for
   hidden items.
2. **Agents act for a person.** An agent runs with the permissions of its acting person: the
   task's responsible person, otherwise the agent's `acting_user_id`. An agent acting for nobody
   reads only the projects it is assigned to; an agent assigned to no project is a company-wide
   tool. While a run prepares skills, project skills are limited to that run's project.
   An agent that works in several projects keeps a separate home (`AGENT_HOME` memory) per
   project; its instructions stay shared. The agent page lists these homes read-only.
   Migration 0525 widens a primary key, so deploy it with the previous release stopped.
   - That person's access is checked again when a run starts and when a task is checked out.
   - The agent uses only that person's GitLab token; there is never a fallback to someone else's.
   - Per-person and per-project budgets stop runs.
3. **Database row-level security.**
   - **Policies:** every table with a `company_id` has a policy that limits the restricted
     `paperclip_tenant` role to the current company's rows. Tables without a company (sign-in
     data, sessions, instance settings) are closed to that role.
   - **Which reads use it:** reads that run inside `withTenantContext`. Today these are the
     audit log, notifications and integration lists. They switch to that role for their
     transaction.
   - **Other access is unchanged:** the server's own role (the table owner) is not
     restricted.
   - **The setting:** `PAPERCLIP_RLS` is `auto` by default. Set it to `enforce` to refuse
     tenant reads when the role cannot be used. Do not set it to `off` in production.

   If your database user cannot create roles, create `paperclip_tenant` as an administrator:

   ```sql
   CREATE ROLE paperclip_tenant NOLOGIN NOBYPASSRLS;
   GRANT paperclip_tenant TO <the role Paperclip connects as>;
   ```

   Then run the migrations again.

### Settings that weaken isolation

These exist for migration and debugging. With `deploymentMode: authenticated` each one is
logged as an error at startup. With `PAPERCLIP_MULTITENANT_STRICT=true` the server refuses to
start:

- `PAPERCLIP_ISSUE_PRIVACY_MODE=off` or `shadow`
- `PAPERCLIP_RESPONSIBLE_USER_AUTHZ_MODE=shadow`
- `PAPERCLIP_RLS=off`
- `PAPERCLIP_AUTH_REQUIRE_ADMIN_2FA=false`

Set `PAPERCLIP_MULTITENANT_STRICT=true` for multi-tenant production.

## Secrets

- **Envelope encryption:** GitLab tokens, integration credentials and webhook secrets use
  AES-256-GCM with a per-value key. That key is wrapped by a key-encryption key derived from
  the instance master key, and each value is bound to its company and owner.
- **Never shown again:** the API never returns a stored secret, only its last four characters.
- **Kept out of logs:** logs strip query strings, and the audit log redacts secret-looking
  fields.
- **Back up the master key:** losing it makes stored credentials unreadable.

## Personal agents

Any member except a Viewer can create an agent for themselves. In the UI they choose **New agent**, and Members get a short **Create my agent** form instead of the full setup. The API call is `POST /api/companies/:companyId/personal-agents`.

- **Who it works for:** it always acts for the person who created it. Its runs use that person's access and GitLab token, whoever owns the task or woke the agent. Nobody can change this.
- **Who can use it:** only the creator can see it, run it, change it or assign tasks to it. Coworkers, managers, and company owners and admins all get "not found", even when they share a project with the agent. The one exception is the instance admin (the server operator), who keeps access for emergencies. Anyone who can edit a task can still use **Stop agent** on that task.
- **What the creator can change:**
  - Allowed: name, look, model, AI connection and instruction text.
  - Not allowed: commands, environment variables, working folder, agent type, budget or permissions. Those need an admin.
- **What it can be:** Claude Code or Codex only. It cannot create other agents.
- **AI connections stay under admin control.** A Member can pick either:
  - a connection that an admin shared with all agents, or
  - their own personal account.

  A connection shared only with specific agents cannot be picked.
- **When admin approval is on:** if the company requires approval for new agents, Members cannot create one. An admin has to create it for them.
- **Audit:** each creation is recorded as `agent.personal_created`.
- **Database:** the owner is stored in `agents.personal_owner_user_id`, added by migration 0527 (which has a down script).

## Repository downloads

The first time an agent works on a project linked to a repository, Paperclip downloads (clones) the repository. To keep that fast, files larger than 1 MB in the repository's history are skipped (a Git partial clone). Commit history, `git log`, `git blame` and every file under the limit are still downloaded. If a later checkout needs a skipped file, Git fetches it on demand with the same person's token.

**Before every run** Paperclip fetches the latest code from the remote, using the same person's token, and updates the project's checkout. It only fast-forwards: it never touches uncommitted changes, never rewrites commits that aren't pushed yet, and never overwrites untracked files. When it can't update safely (or the remote can't be reached), the checkout stays as it is and the agent is told how far behind it is and to run `git pull` itself. Set `PAPERCLIP_GIT_AUTO_UPDATE=off` to keep checkouts exactly as they are between runs. Folders configured as someone's own local path are never updated.

This matters most for repositories whose history contains large deleted files, such as database dumps or archives. Set `PAPERCLIP_GIT_CLONE_MAX_BLOB_SIZE` to change the limit (for example `500k` or `5m`), or to `off` to download everything. Git servers without partial-clone support simply send everything.

## Integrations

Settings → Integrations connects:
- [Plane](./integrations/plane.md);
- [Zammad](./integrations/zammad.md) and [Crisp](./integrations/crisp.md);
- [WhatsApp](./integrations/whatsapp.md) and [Outlook](./integrations/outlook.md);
- [Teams](./integrations/teams.md) (an existing Teams chat endpoint);
- [GitLab](./integrations/gitlab.md), which has its own page.

**Safeguards:**
- Every webhook is verified (a signature, `clientState` or verify token) before it is stored.
  Retries are deduplicated.
- Each integration webhook accepts 600 requests a minute per client address, and rejection
  audit entries are rate-limited.
- Put a reverse-proxy rate limit in front as well.
- Customer channels (Zammad, Crisp, WhatsApp, Outlook) create **quarantined** tasks under
  low-trust review. Task comments never reach the customer; only **Reply to customer** does.

**Failures:**
- Deliveries are retried with exponential backoff for up to 8 attempts, then wait in
  **Failed deliveries** for a person to retry or discard them.
- The person who connected the integration is notified.

**Public address:** `PAPERCLIP_PUBLIC_URL` must be the public HTTPS address. Webhook URLs and
the Outlook subscription use it.

## Audit log

Settings → Audit log (owners and admins) shows sign-ins, invites, role changes, credential
changes, integration changes, rejected webhooks and customer replies. Each entry records who
did it, the outcome, and the address it came from.

## Demo data

```sh
DATABASE_URL=postgres://… pnpm db:seed:multitenant
```

This creates "Acme (demo)" with:
- an owner, two project members and a viewer, each with a password printed once;
- three projects, one agent per person, and mock GitLab credentials.

It refuses to run in production or twice.

## Rolling back

Each multi-tenant migration (0512 to 0524) has a down script in
`packages/db/src/migrations-down/`. To roll back:

```sh
pnpm --filter @paperclipai/db rollback <migration tag> --confirm
```

This reverts every migration from the newest down to and including that tag.

## Known limits

See "Open, for Phase 9" and the Phase 9 notes in [MULTITENANT_PLAN.md](./MULTITENANT_PLAN.md).
In short:
- A company-wide agent (assigned to no project) keeps one shared home for all its work.
  Assign agents to projects to give them per-project homes.
- Missed Outlook mail is not backfilled.
- The webhook limits are per process.
- An external KMS for the key-encryption key is not built in.
