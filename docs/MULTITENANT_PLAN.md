# Multi-tenant, role-based Paperclip — Plan (Phase 1)

Status: **APPROVED 2026-12-01. Phases 2–9 implemented (uncommitted branches `multitenant/phase-2` … `multitenant/phase-9`); open decisions listed under the Phase 9 notes.** All §13 recommendations accepted:
- Q1: legacy `member` rows become `operator`.
- Q2: first signup becomes admin only on private instances or with the env flag.
- Q3: server-side sessions.
- Q4: core-table RLS waits until Phase 9.
- Q5: the listed behavior changes are accepted.
- Q6: the acting user is the task's responsible user, falling back to `agent.acting_user_id`.
- Q7: OAuth and SSO are deferred.
- Q8: reuse the existing Teams provider.
- Q9: the argon2 and nodemailer dependencies are allowed.
- Q10: Plane is tested with mocks only.

Phase 4 implementation notes (2026-12-01):
- Per-user budgets are a separate `user_budget_limits` table, checked at run start, not a
  new `budget_policies` scope. Much of the existing budget code treats any scope that is
  not company or agent as a project, so a user scope would have reached the pause,
  incident and reservation machinery and the "budget hard-stop auto-pause" invariant.
  Limit: spend counts recorded cost events, so runs already in flight can overshoot.
- An agent's default acting person is `acting_user_id`, else its creator. Agents created by
  someone who later loses access therefore stop until an admin assigns another person.
- An external KMS key-encryption key is not implemented: it needs a new dependency
  (`@aws-sdk/client-kms`). The envelope format already records the key id.

Phase 5 implementation notes (2026-12-01):
- Admin two-factor is now on by default (`PAPERCLIP_AUTH_REQUIRE_ADMIN_2FA` defaults to
  `true`; set it to `false` to opt out). An owner or admin without 2FA gets
  `403 two_factor_required` on company APIs, and the UI sends them to `/auth/two-factor-setup`.
- `GET /companies/:id/me/capabilities` drives navigation. Project-scoped roles (manager,
  member, viewer) see only My projects, My agents, My tasks, My GitLab, Notifications and
  Account security. Hiding links is not access control; every route still checks.
- Notices go to the new `notifications` table: GitLab reconnect needed, agent paused, spend
  limit reached, invite accepted. A notice never fails the action that caused it.
- The project members dialog now shows for open projects too (project-scoped roles see an
  open project only when listed), and sets each person's project role.
- 2FA setup shows the setup key and an `otpauth://` link; there is no QR code, because no QR
  library ships with the UI.

Phase 9 implementation notes (2026-12-01):
- Core-table RLS (0524):
  - every public table with `company_id` limits the `paperclip_tenant` role to the current
    company, and `companies` to its own row;
  - tables without a company are closed to that role, except `user(id, name, image)` and the
    role matrix;
  - the server's own role is unaffected;
  - a test fails when a table with `company_id` lacks RLS;
  - notifications and integration lists now read under `withTenantContext` (alongside the audit log).
- Startup guard: weakened-isolation settings are logged as errors in authenticated mode.
  `PAPERCLIP_MULTITENANT_STRICT=true` refuses to start.
- Fixed the Phase 4 audit item "a wake with no task resumes the last task's conversation". A
  taskless wake no longer resumes an agent session left by a task run. Taskless runs still
  resume each other.
- Webhooks: 600 requests a minute per integration and IP (429 + Retry-After). Rejection audit
  rows are capped at 20 a minute per integration and reason.
- Isolation suite (`multitenant-isolation-suite.test.ts`), the seed (`pnpm db:seed:multitenant`)
  and the operator guide (`docs/MULTITENANT.md`).
- Decisions of 2026-12-01 (user: "do 1 2 3, skip 4"):
  1. Done: while a run prepares skills, project skill sources are limited to the run's own
     project (`withRunProjectSkillScope` in `skill-access.ts`). Company-wide sources are
     unchanged.
  2. Done (option A, approved 2026-12-02): per-project `AGENT_HOME`.
     - **Schema** (migration 0525, a maintenance deploy): `agent_file_roots` gains `home_key`
       ("" is the shared home) in its primary key, and working copies record
       `home_project_id`.
     - **How it works:** a home scope (`agent-home-scope.ts`) makes the folder path, the durable
       head and adoption follow the home. A new project home is seeded with the shared
       instruction entry only, never memory. The entry is refreshed from the shared home before
       every run, and warm reuse and adoption never cross homes.
     - **When it applies** (`agent-home-projects.ts`): a run on a project task, by an agent
       assigned to several projects or working outside its only project.
     - **Viewing:** `GET /agents/{id}/project-homes`, and `?projectHome=` on the bundle and
       file reads (read-only); the agent page has a "Project homes" panel.
  3. Done: an agent acting for nobody (no responsible or authorizing person) that is assigned
     to projects reads only those projects and the tasks assigned to it. Agents with no project
     assignment stay company-wide tools (`agentIsProjectScopedIn` in `authorization.ts`).
  4. Skipped: KMS for the key-encryption key.

Phase 8 implementation notes (2026-12-01):
- WhatsApp (Cloud API):
  - the App Secret is the webhook secret, and the verify token lives in config;
  - free-text replies only inside the 24-hour window, otherwise the configured template;
  - task comments are never sent.
- Outlook (Graph, app-only):
  - Paperclip creates its own Inbox subscription and renews it a day before expiry;
  - renewal is a deadline in `integrations.next_maintenance_at` (0523);
  - lifecycle events renew or recreate the subscription;
  - replies are Graph `reply` to the latest email in the thread.
- Teams: registers an existing Teams chat endpoint (decision Q8). The health check requires
  the endpoint's default project to equal the integration's project. Messages stay on the chat
  channel.
- Integration links: when a remote ID is already linked, the existing link is kept instead of
  failing. A failure there, right after a successful send, would retry and send to the
  customer twice.

Phase 7 implementation notes (2026-12-01):
- Support desks (Zammad, Crisp) create tasks with the same low-trust review containment as chat
  channels. Customer comments are quarantined, and only the integration's configured agent
  may work on the task.
- Task comments go out only as internal notes (Zammad) or private notes (Crisp). Reaching a
  customer is always the explicit `POST /api/issues/{id}/integration-replies`, which needs
  `issue:comment` on the task and use of the integration. The UI shows a "Reply to customer"
  box only on conversation tasks.
- Zammad requires `X-Hub-Signature-256` (SHA-1 alone is refused). Crisp plugin hooks are
  checked over `[timestamp;body]` with a 5-minute window. Crisp website hooks are unsigned and
  need `?key=<secret>`.

Phase 6 implementation notes (2026-12-01):
- Integration credentials and webhook secrets use the Phase 4 envelope encryption
  (columns on `integrations`), not `company_secrets`. This is the same scheme as the GitLab
  tokens, with AAD bound to the company and integration.
- Providers never touch the database. They read and change tasks through an
  `IntegrationSink`, which is limited to the integration's company and project and records
  changes as `integration:<id>`.
- The outbox is fed by committed task activity (`registerActivityObserver` in
  `activity-log.ts`), in process. A crash between commit and queueing loses that one change;
  editing the task again resends its full state.
- One delivery queue (`integration-delivery`) on the shared coordinator handles inbound
  events and outbound messages. It has no idle timer: it wakes on producer signals and real
  retry deadlines only.
- Plane tasks are created unassigned. Plane assignees are not mapped (Plane sends user IDs).
  Paperclip assignees go out as emails.
- Paused integrations hold their deliveries (`failed`, no deadline). Resuming requeues them.

Phase 4 context-isolation audit (2026-12-01). Fixed in Phase 4:
- A run's responsible person no longer falls back to the company default/owner before the
  agent's own acting person. A `company_default` identity never receives that person's
  GitLab token, and is not treated as the person to act for (matching GitHub).
- Parent tasks in a project the reader cannot see are no longer returned by
  `GET /issues/:id` or heartbeat-context, and cross-project parents are kept out of prompts.
- The run-start access check also covers the project whose workspace the run executes in.
- An explicit session resume (`resumeFromRunId`) is refused when the wake names a
  different task.

Open, for Phase 9 (each changes core orchestration):
- The per-agent fallback session (`agent_runtime_state.sessionId`) is shared across
  projects: a wake with no task resumes the last task's conversation.
- Skills are filtered by every project the agent and acting person can read, not by
  the run's own project.
- `AGENT_HOME` is one persistent directory per agent, shared across projects.
- An agent's own reads are not project-scoped when a run has no acting person.
  `PAPERCLIP_RESPONSIBLE_USER_AUTHZ_MODE=shadow` and `PAPERCLIP_ISSUE_PRIVACY_MODE=off|shadow`
  disable enforcement and must stay unset in multi-tenant deployments.

Further decisions (2026-12-01, Phase 3):
- Sessions use a 12-hour idle timeout with a 7-day absolute cap.
- Existing viewers are assigned as project viewers on every open project that exists at migration time.
- Project-scoped roles see an unprojected task only when they created it, are assigned to it, or are responsible for it.
- **Q1 superseded during implementation:** the project-scoped "Member" role is stored as
  `project_member`. The stored value `member` stays the legacy alias for `operator`,
  because Paperclip Cloud tenant sync still writes it for ordinary users and about 120
  existing tests use it that way. So no member→operator data rewrite is needed; 0515
  only backfills viewers.
Date: 2026-12-01. Base: `master` @ `c737187ec`. Latest migration: `0511_simple_the_hunter.sql`.

> Repo note: Paperclip keeps dated plans in `doc/plans/` and treats `docs/` as the public docs
> site. This file is at `docs/MULTITENANT_PLAN.md` because you asked for that path. I can move it
> to `doc/plans/2026-12-01-multitenant.md` if you want it to follow the repo convention.

---

## 0. Summary

Paperclip already has most of the multi-tenant scaffolding. The plan therefore **extends** that
scaffolding rather than adding a parallel system:

| Requirement | Already in Paperclip | Plan |
|---|---|---|
| Organization (tenant) | `companies` + `company_id` on almost every table; app-layer isolation; 404 for cross-tenant resources | **Organization = company.** No `organization_id` column is added (see §2.1). |
| Users, sessions | better-auth 1.7.16 (`user`, `session`, `account`, `verification`), DB-backed cookie sessions | Reuse. Add verification, reset, 2FA, lockout, invite-only signup. |
| Org roles | `owner, admin, operator, viewer` (+ legacy `member` → `operator`), mapped to grants **in code** (`company-member-roles.ts`) | Move the role→permission matrix into **data**. Add `manager` and a project-scoped `member`. |
| Fine-grained permissions | `principal_permission_grants` (per-principal keys) + `authorization.ts` policy engine | Keep both. Role permissions come from new tables, and per-principal grants still layer on top. |
| Project membership | `project_access_members` (user/agent, **no role**), used only for `private` projects | Add a `role` column. Project-scoped org roles see **only** their assigned projects, whether a project is open or private. |
| Invites | `invites` (hashed token, 72 h TTL, revoke, rate-limited accept), plus a join request that needs approval | Bind invites to an email address, assign projects and roles, set a 7-day TTL, add resend, and auto-approve email invites. |
| Per-user identity for agents | `issues.responsible_user_id`, `run_identity_contexts.responsibleUserId`, a no-fallback rule for GitHub (`doc/execution-github-identity.md`) | Reuse the same rule for GitLab. Add `agents.acting_user_id` as the default identity. |
| Encrypted credentials | `company_secrets` (`scope`, `ownerUserId`), `local_encrypted_v1` = AES-256-GCM with one master key; AWS SM provider; run redaction registry | Add an **envelope** scheme `local_encrypted_v2`. Store every integration credential as a user- or company-scoped secret. |
| Budgets | `budget_policies` scopes `company/agent/project`, enforcement and auto-pause; `cost_events.responsible_user_id` already recorded | Add a `user` scope. |
| Audit | `activity_log` (actor, action, entity; **no IP**) | Add a separate `audit_logs` table for security events, with IP and user agent. |
| Integrations | Plugin system (webhooks, jobs, settings UI, `plugin_entities`), chat-channels platform (Teams, Slack, …, with inbound/outbound ledgers), connection grants | One `integrations` core module. Ticket providers are built natively. Chat providers reuse the chat-channels transport (see §7). |
| GitLab, Plane, Zammad, Crisp, WhatsApp, Outlook mail | **None exist** (only a `glpat-` redaction regex) | New. |
| Postgres RLS | **None** | New, as defense in depth, rolled out in stages (see §2.3). |
| 2FA, SSO, reset, verification, lockout, CORS, security headers | None (there is a CSRF origin guard) | New. |

---

## 1. What exists today (verified file pointers)

**Auth**
- better-auth config: `server/src/auth/better-auth.ts`. It sets `emailAndPassword.enabled`, `requireEmailVerification: false`, and `disableSignUp` from `PAPERCLIP_AUTH_DISABLE_SIGN_UP`. better-auth's own limiter runs only in `authenticated` mode.
- Actor resolution: `server/src/middleware/auth.ts` (`actorMiddleware`). Actor types are `board` (session or board API key), `agent` (API key or run JWT), `local_implicit`, and `none`.
- CSRF: `server/src/middleware/board-mutation-guard.ts` checks the Origin/Referer allow-list.
- Host allow-list: `middleware/private-hostname-guard.ts`.
- Bootstrap: a `bootstrap_ceo` invite plus `claimFirstInstanceAdmin` (`routes/access.ts`), `services/board-bootstrap.ts`, and `instance_user_roles.instance_admin`.
- Deployment modes: `local_trusted` (implicit admin) and `authenticated`. Exposure is `private` or `public`.

**Access control**
- `server/src/routes/authz.ts`:
  - `assertCompanyAccess` throws 403 and is used on list/create routes.
  - `getAccessibleResource` / `hasCompanyAccess` return 404 for cross-tenant resources.
  - Viewers get read-only access.
- `server/src/services/access.ts` (`canUser`, `hasPermission`, member CRUD) and `services/authorization.ts` (3183 lines, the `decide`/`decideReads` policy engine, `projectDiscoveryCandidateIds`).
- `packages/shared/src/constants.ts`: `COMPANY_MEMBERSHIP_ROLES` (L1167), `PERMISSION_KEYS` (L1206), `BUDGET_SCOPE_TYPES` (L1056).
- `project_access_members` is authorization data, while `project_memberships` and `agent_memberships` only store **sidebar preferences**.
- `GET /companies/:companyId/user-directory` (`routes/access.ts:4401`) is open to **any** member. This has to change.

**Agents, heartbeat, checkout**
- `agents` has `company_id` and no owner or acting-user column. Agents reach projects through `project_access_members` (`subject_type='agent'`).
- Checkout:
  - Route: `routes/issues.ts` ~L17390.
  - Service: `services/issues.ts` ~L12934. Atomicity comes from a conditional `UPDATE … RETURNING`.
  - No check of the responsible user's project access at checkout or wake.
- Heartbeat: `services/heartbeat.ts`, which resolves the run identity at ~L2628-2710. Admission is in `services/heartbeat/run-admission.ts`, and cancellation in `heartbeat/run-control.ts`.
- Live events: `server/src/realtime/live-events-ws.ts` and `live-event-delivery.ts`.

**Secrets**
- `server/src/secrets/local-encrypted-provider.ts`: AES-256-GCM, random 12-byte IV, one master key from `PAPERCLIP_SECRETS_MASTER_KEY` or a key file.
- `aws-secrets-manager-provider.ts`.
- `services/run-secret-redaction.ts` keeps a per-run redaction registry.
- `packages/adapter-utils/src/command-redaction.ts` already matches `glpat-`.

**Integrations**
- Plugin SDK: `packages/plugins/sdk`.
- Plugin webhooks: `POST /api/plugins/:pluginId/webhooks/:endpointKey`, logged in `plugin_webhook_deliveries`. The **host does not verify signatures**.
- Jobs, `plugin_entities` and `external_objects` (external-ID mapping), and per-company settings in `plugin_company_settings`.
- Chat channels: `chat_endpoints`, `chat_deliveries` (inbound), `chat_publications` (outbound), `chat_identity_links`. The `microsoft-teams` provider already exists (`services/chat-teams-*.ts`).
- `services/app-webhook.ts` already implements HMAC-SHA256 with `timingSafeEqual` and idempotency keys.

**Conventions to follow**
- Drizzle schema in `packages/db/src/schema/*.ts`. Generate migrations with `pnpm db:generate`. Migrations are **forward-only**, every one is classified in `migration-compatibility.ts`, and the 5 newest snapshots are kept.
- zod validators in `packages/shared/src/validators/`. Routes are factories (`xRoutes(db)`). Errors come from `server/src/errors.ts`.
- `rules/api-route-expectations.mdc` requires, on every route: a company check, a permission check, an activity log entry on mutation, and consistent status codes.
- UI: React 19, Vite, react-router 7, react-query, radix/shadcn, and Tailwind 4. Read `DESIGN.md` before UI work. Many pages have a `.production.tsx` twin.
- Tests: Vitest, colocated or under `server/src/__tests__/`. DB tests use `getEmbeddedPostgresTestSupport()`; route tests use supertest with a mocked `req.actor`. `rules/test-budget.mdc` applies.

---

## 2. Tenancy and authorization design

### 2.1 Organization = company (decision)
`companies` already behaves as the tenant root. Every domain table carries `company_id`, and
`rules/company-scope-exceptions.mdc` enforces that. Adding `organization_id` beside it would
duplicate the key on about 200 tables for no isolation gain. So:

- In code and the DB, "organization" **is** `companies` and `company_id`. The UI and docs can say "Organization" where that helps.
- Every **new** tenant-owned table gets `company_id` (+ `project_id` where relevant).
- One deployment can still host several organizations. Owners and admins are per company, and `instance_admin` is the cross-org super admin.

### 2.2 Application layer: `can(actor, action, resource)`

A new module, `server/src/services/rbac/` (kept separate because `authorization.ts` is already over 3000 lines):

```ts
can(actor, action: PermissionKey, resource: { companyId; projectId?; kind; id? }): Promise<Decision>
// Decision = { allowed: true } | { allowed: false; hide: boolean }  // hide ⇒ 404
```

How a decision is made:
1. **Tenant gate.** The actor must have an active membership in `resource.companyId`. If not, the result is 404.
2. **Effective permissions.** These are `orgRolePerms ∪ principal_permission_grants`. When the resource has a `projectId`, add `projectRolePerms(project_access_members.role)`, capped by `orgRoleCeiling`. For example, an org `viewer` gets read keys only, even when they hold `developer` on a project.
3. **Project visibility.** Org roles with `scope = project` (`manager`, `member`, `viewer`) can see a project only when they have a `project_access_members` row for it. Anything else returns **404**.
4. The permission matrix is loaded from the DB and cached per request and per company, with invalidation on role changes.

How it is wired in:
- `authorization.decide` / `decideReads` and `authz.ts` helpers delegate to `can()`. Existing call sites keep working, and the project-scope rule applies everywhere at once.
- Project discovery (`projectDiscoveryCandidateIds`) and every list query for issues, agents, runs, costs, activity and documents get a `accessibleProjectIds(actor, companyId)` filter. This is `null` for org-wide roles.
- Callers:
  - **Websocket:** `live-event-delivery.ts` filters events through `can()` before fan-out.
  - **Heartbeat, checkout, background jobs:** call `can()` with the *acting user* (§6).
- **Coverage guard (test):**
  - A test walks the Express router stack and fails when a `/api/companies/:companyId/**` route is missing from a reviewed route-policy registry.
  - New routes cannot ship without being classified.
- **404 vs 403:**
  - Any resource or project the actor cannot see returns 404. This changes current behavior, where project denials return 403.
  - 403 is kept only when the actor can *see* the resource but lacks a write permission.

### 2.3 Database layer: Postgres RLS (defense in depth)

There are two traps here.
- Paperclip connects as the table owner, and the embedded Postgres connects as a **superuser**. Both bypass RLS.
- Thousands of existing queries (heartbeat, workers) set no session variables.

Design:
- A migration creates the role `paperclip_tenant` (`NOLOGIN NOBYPASSRLS`) and grants it DML on the tenant tables.
- `withTenantContext(db, { userId, companyId }, fn)` runs `fn` in a transaction. That transaction does:
  - `SET LOCAL ROLE paperclip_tenant`
  - `set_config('app.current_user_id', …, true)`
  - `set_config('app.current_org_id', …, true)`
- Policy per table, with `ENABLE` + `FORCE ROW LEVEL SECURITY`:
  `USING (company_id = nullif(current_setting('app.current_org_id', true), '')::uuid)`.
  Credential tables add `AND owner_user_id = current_setting('app.current_user_id', true)` for user-scoped rows.
- Because the policies attach to `paperclip_tenant`, sessions that never `SET ROLE` (migrations, system workers) behave exactly as today. Board request handlers move under `withTenantContext` in stages.
- Feature flag `PAPERCLIP_RLS=off|enforce` (default `enforce` for new tables, `off` for core tables until each stage passes).
- **Rollout order:**
  1. New credential and integration tables (Phase 2/4).
  2. `projects`, `project_access_members`, `issues`, `issue_comments`, `agents`, `heartbeat_runs`, `cost_events`, `activity_log` (Phase 9, after the isolation suite is green with RLS on).
- Managed databases where the migration user lacks `CREATEROLE` need a documented manual step.

### 2.4 Roles and permissions as data

New tables (all additive). System roles have `company_id IS NULL`; orgs can later clone them into custom roles.

- `access_roles(id, company_id NULL, key, label, scope 'org'|'project', is_system, ceiling jsonb NULL, created_at)`
- `access_permissions(key PK, scope 'org'|'project', description)`, seeded from `PERMISSION_KEYS` plus the new keys
- `access_role_permissions(role_id, permission_key)`, a composite PK
- `company_memberships.membership_role` keeps its text value and resolves to `access_roles.key`. `grantsForHumanRole` becomes a read of the table.
- `project_access_members` gets the additive column `role text NULL` (`project_admin|developer|viewer`). NULL is treated as `developer`, which preserves today's semantics.

**New permission keys:** `org:settings_manage`, `users:list`, `projects:create`, `projects:read_all`,
`budgets:manage`, `costs:view_all`, `audit:view`, `integrations:manage`. Project scope (all
namespaced under `project:` so they never collide with org keys):
`project:read`, `project:update`, `project:members_manage`, `project:invite`, `project:issues_read`,
`project:issues_write`, `project:issues_checkout`, `project:agents_read`, `project:agents_invoke`,
`project:runs_read`, `project:costs_read`, `project:integrations_use`, `project:gitlab_link_repo`.

**Grant modes.** The existing 23 keys stay *materialized*: a member's role defaults are
written as `principal_permission_grants` rows, so an admin can still revoke one key for one
person. The new governance keys are *role_live*: `authorization.decidePrincipalGrant` reads
them from `access_role_permissions` on every check. Existing members get them without a
backfill. `access_permissions.grant_mode` records the mode of each key.

**Default matrix.** Org roles marked *(proj)* see only their assigned projects. In those columns, project keys come from the project role.

| Permission | owner | admin | operator (existing; stored `member` = operator) | manager *(proj)* | member *(proj, key `project_member`)* | viewer *(proj)* |
|---|:-:|:-:|:-:|:-:|:-:|:-:|
| org:settings_manage | ✔ | ✔ | | | | |
| users:list (full directory) | ✔ | ✔ | ✔ | | | |
| users:invite (org-wide) | ✔ | ✔ | | | | |
| users:manage_permissions / change roles | ✔ | ✔ | | | | |
| projects:create | ✔ | ✔ | ✔ | | | |
| projects:read_all (all projects) | ✔ | ✔ | ✔ (open only) | | | |
| agents:create / configure (org) | ✔ | ✔ | ✔ | | | |
| budgets:manage | ✔ | ✔ | | | | |
| costs:view_all | ✔ | ✔ | | | | |
| audit:view (security audit) | ✔ | ✔ | | | | |
| integrations:manage (org connections) | ✔ | ✔ | | | | |
| Project role ceiling | — | — | — | project_admin | developer | viewer |

| Project permission | project_admin | developer | viewer |
|---|:-:|:-:|:-:|
| project:read, project:issues_read, project:agents_read, project:runs_read | ✔ | ✔ | ✔ |
| project:costs_read (this project) | ✔ | ✔ | |
| project:issues_write, project:issues_checkout, project:agents_invoke (wake/heartbeat) | ✔ | ✔ | |
| project:integrations_use (project connections) | ✔ | ✔ | |
| project:update, project:gitlab_link_repo | ✔ | | |
| project:members_manage, project:invite | ✔ | | |

Rules:
- `owner` and `admin` implicitly hold `project_admin` on every project.
- A `manager` always acts as `project_admin` on assigned projects. A `member` gets the project role written on their row. A `viewer` is capped at `viewer`.
- **User directory:**
  - Project-scoped roles see only users who share at least one project with them, limited to `{id, name, avatar}`.
  - Everyone else gets today's directory.

---

## 3. Authentication and accounts

| Item | Approach |
|---|---|
| Password hash | better-auth defaults to scrypt. Configure `emailAndPassword.password.{hash,verify}` to use **argon2id** (`@node-rs/argon2`). On login, verify legacy scrypt hashes and re-hash them. |
| Email verification | `requireEmailVerification: true` in `authenticated` mode, with better-auth `sendVerificationEmail` |
| Password reset | better-auth `sendResetPassword`. Tokens live in the existing `verification` table, so **no new `password_reset_tokens` table** is needed (hashed, single-use, 30 min). |
| Email delivery | A new `server/src/services/email/` with a transport interface. SMTP via env, or a dev `outbox` transport that writes to the instance dir; it is never logged. In Phase 8, the transport can switch to the Microsoft Graph integration. |
| Sessions and refresh | Keep better-auth DB sessions: an httpOnly, Secure, SameSite=Lax cookie with rolling refresh (`updateAge`) and a short idle timeout. Server-side sessions are revocable immediately, which JWT refresh pairs cannot do. "Logout all" calls `revokeSessions`. Agents keep their existing run JWTs. |
| 2FA (TOTP) | The better-auth `twoFactor` plugin (adds a `two_factor` table, `user.two_factor_enabled`, backup codes). **Required** for owner/admin and instance_admin in `authenticated` mode. Until enrolled, those users can reach only the 2FA-setup endpoints. |
| SSO-ready | Add an `auth_identity_providers(company_id, kind 'oidc', issuer, client_id, secret_ref, enabled)` table, unused for now. better-auth `account.providerId` already models external identities. |
| First user = Super Admin | See open question Q2. |
| Invite-only signup | `PAPERCLIP_AUTH_SIGNUP_MODE=invite_only|open|disabled` (default `invite_only` after bootstrap). A better-auth `before` hook on sign-up requires a valid, unexpired invite whose email matches. |
| Rate limit and lockout | better-auth limiter is always on in `authenticated` mode. New table `auth_login_throttle(key_hash, failed_count, window_started_at, locked_until)`, keyed on hash(email) and hash(IP), with exponential lockout after 5 failures. Responses are generic so they don't reveal which accounts exist. Invite endpoints move from the in-memory limiter to the same table, so the limit holds across multiple server instances. |

---

## 4. Projects, membership, invites

- **Visibility:** project-scoped org roles see a project only when they have a `project_access_members` row. `open` and `private` keep their meaning for org-wide roles.
- **Assign/remove members:** reuse `resource-memberships` routes, plus the new `role`. Guarded by `project:members_manage`.
- **Invite changes** (additive columns on `invites`):
  - `email text NULL`, stored lowercased.
  - `last_sent_at`, `send_count`.
  - New child table `invite_project_assignments(invite_id, company_id, project_id, project_role)`.
  - The org role stays in `defaults_payload.role`.
- **Token:** keep the existing scheme (`pcp_invite_` + 32 random bytes, stored as SHA-256). Since only the hash is stored and the token is single-use, a signature adds nothing, so the token stays unsigned.
- **TTL:** 7 days, set by `PAPERCLIP_INVITE_TTL_HOURS`. Today it is 72 h.
- **Single use:** `UPDATE invites SET accepted_at=now() WHERE id=? AND accepted_at IS NULL AND revoked_at IS NULL AND expires_at>now() RETURNING`.
- **Email binding:** for invites with `email`, the accepting session's **verified** email must match case-insensitively. Otherwise the result is 404 (not "wrong email"), so the invite's existence is not revealed.
- **Auto-approve:**
  - An email invite issued by someone holding `users:invite`, or `project:invite` for every listed project, creates the membership directly.
  - Link invites with no email keep today's join-request approval.
- **Resend** rotates the token (the old link dies) and is audited. **Revoke** is unchanged.
- **Admin list:** a status filter `pending|accepted|expired|revoked`.
- **Accept flow (UI):** sign up or log in, then verify email, then the GitLab token step (when any assigned project has a GitLab link), then land on the first assigned project.

---

## 5. GitLab per-user tokens

**Tables** (new, `company_id` on all):
- `gitlab_instances(id, company_id, base_url, label, created_by_user_id, webhook_secret_id → company_secrets, status, created_at)`. This is the integration row for GitLab and joins the `integrations` registry in Phase 6.
- `user_gitlab_credentials(id, company_id, gitlab_instance_id, user_id, secret_id → company_secrets (scope=user, owner_user_id=user_id), token_kind 'personal'|'project'|'group'|'oauth', token_last4, gitlab_user_id, gitlab_username, scopes text[], expires_at, status 'active'|'expired'|'revoked'|'invalid'|'insufficient', last_validated_at, last_error_code, created_at, updated_at)`. Unique on `(gitlab_instance_id, user_id)`.
- `gitlab_project_links(id, company_id, project_id, gitlab_instance_id, gitlab_project_id, path_with_namespace, web_url, default_branch, webhook_id NULL, linked_by_user_id, created_at)`.

**Validation on save:**
- Steps:
  1. Call `GET /api/v4/personal_access_tokens/self` to check `active`, `revoked`, `scopes` and `expires_at`.
  2. Call `GET /api/v4/user`.
  3. For every linked project the user is assigned to, call `GET /api/v4/projects/:id` and read `permissions.project_access` / `group_access` to confirm the access level.
- Required scopes: `api`, or `read_api` + `read_repository` + `write_repository`.
- The token is rejected if any of these checks fails.
- Endpoints and scope names **will be re-checked against the current GitLab docs** before implementation, as the brief requires.

**Use:**
- Extend the git credential broker (`git-credentials.ts`, GitHub-only today) with a GitLab host matcher.
- The token is resolved **only** for the run's *effective acting user* (§6) and handed to the git process. It is never persisted in the workspace.
- The token is registered in the run redaction registry, and the `glpat-` pattern stays as a backstop.
- **There is no code path that resolves another user's credential.** A test asserts this.

**Expiry and revocation:**
- Re-validate daily and whenever git or GitLab returns 401/403.
- On failure:
  1. Set the credential status.
  2. Pause agents whose `acting_user_id` is that user (`pauseReason='gitlab_credential_invalid'`).
  3. Block runs of shared agents on that user's tasks at admission.
  4. Write a notification and an audit event.
  5. The UI shows a "Reconnect GitLab" banner.
- Admins import or link repos with *their* credential. Webhooks are created per link with a generated secret. The inbound route verifies `X-Gitlab-Token` with `timingSafeEqual` (plus GitLab's signing header if the current docs offer one), dedupes on the event UUID header, and routes by `gitlab_project_links`.
- OAuth app flow: optional, deferred until after Phase 8 (see Q7).

**Encryption, applying to all credentials:**
- New provider scheme `local_encrypted_v2`. A random 256-bit DEK per secret version encrypts the value with AES-256-GCM. The DEK is wrapped by the KEK with AES-256-GCM.
- The KEK comes from `PAPERCLIP_SECRETS_MASTER_KEY`, or from AWS KMS when `PAPERCLIP_SECRETS_KMS_KEY_ID` is set.
- The stored record holds `kek_id`, so the KEK can be rotated without re-encrypting values.
- v1 values stay readable and are re-wrapped lazily on the next write.
- APIs return only `token_last4`, `status`, `scopes` and `expires_at`.

---

## 6. Agents and harness scoping

**Schema:** add `agents.acting_user_id text NULL` (FK → `user.id`). This is additive; NULL keeps today's behavior.

Agent ↔ project assignment reuses `project_access_members` with `subject_type='agent'`, so **no new `agent_project_access` table** is needed.
- Agents with no project rows are org-wide. Only org-wide roles can see or invoke them.
- A project-scoped user sees an agent only if the agent shares one of their projects.

**Effective acting user** for a run is `issue.responsible_user_id ?? agent.acting_user_id`. This is the existing GitHub rule, and it is recorded in `run_identity_contexts`.
- There is never a fallback to the admin or another user.
- With no acting user, the run gets no GitLab credential.

**Re-verification:**
- Where:
  - in `heartbeat/run-admission.ts` (wake and run start)
  - inside the checkout transaction in `issues.checkout()`
- What is required, all at the same time:
  1. The acting user's membership is `active`.
  2. `can(actingUser, 'issues:checkout', issue)` passes.
  3. The project's GitLab link (if any) has an `active` credential for that user.
  4. The integration permission exists for integration-driven runs.
- On failure, the run is cancelled with reason `acting_user_access_revoked`, and agents dedicated to that user are paused.
- Membership removal or suspension also calls `run-control` immediately to cancel that user's in-flight runs. "Next heartbeat" is the backstop.

**Budgets:**
- Add `user` to `BUDGET_SCOPE_TYPES`.
- Enforcement in `budgets.ts` adds the scope `cost_events.responsible_user_id`, which already exists.
- Project budgets already exist; they get UI exposure for project_admins (read-only).

**Context isolation:** audit and enforce, with tests:
1. Prompt and context builders include only issues, comments and documents from the run's project. This also covers `cross-issue-influence-limit.ts`.
2. Agent session and memory state (`agent_task_sessions`, `agent_runtime_state`) is keyed by `(agent, project)` when the agent is assigned to more than one project.
3. Project-scoped skills and instructions are never injected into another project's run.

What the audit finds will be reported in Phase 4 before anything changes.

**Personal agents (decision of 2026-12-02, option B):** Members may create their own agent. It:
- is fixed to its creator: `personal_owner_user_id` and `acting_user_id` are both the creator, and the run identity is always the creator;
- is visible and usable only by its creator and company owners/admins (`decidePersonalAgent` in `services/authorization.ts`);
- is limited to Claude Code or Codex, with no host commands;
- uses only AI connections the creator may already use.

See docs/MULTITENANT.md, "Personal agents".

---

## 7. Integrations framework

**Decision:** a core module `server/src/integrations/`, not plugins.
- The plugin system has webhooks, jobs and settings. It lacks per-project scoping, per-user and per-agent permissions, an outbound retry ledger, and host-side signature verification. Those are host security concerns.
- Providers are in-process classes behind one interface.

```ts
interface IntegrationProvider {
  type: 'gitlab'|'plane'|'zammad'|'crisp'|'msteams'|'outlook'|'whatsapp'
  configSchema: z.ZodType; credentialSchema: z.ZodType
  connect(ctx, input): Promise<ConnectResult>
  validate(ctx): Promise<HealthResult>       // "Test connection"
  sync(ctx, cursor?): Promise<SyncResult>
  verifyWebhook(req): VerifiedEvent | null    // signature + idempotency key
  handleWebhook(ctx, event): Promise<void>
  send(ctx, message): Promise<SendResult>
  disconnect(ctx): Promise<void>
}
```

**Tables** (new, all with `company_id`):
- `integrations(id, company_id, project_id NULL, type, name, config jsonb, credential_secret_id → company_secrets, webhook_secret_id, status 'active'|'paused'|'error'|'disconnected', last_health jsonb, created_by_user_id, timestamps)`
- `integration_permissions(id, company_id, integration_id, subject_type 'user'|'agent'|'project_role', subject_id, can_use bool, can_manage bool)`
- `integration_events(id, company_id, integration_id, provider_event_id, idempotency_key UNIQUE(integration_id, idempotency_key), event_type, signature_ok, payload_redacted jsonb, status 'received'|'processed'|'failed'|'dead', attempts, next_attempt_at, last_error, received_at, processed_at)`
- `outbound_messages(id, company_id, integration_id, issue_id NULL, kind, payload jsonb, status 'pending'|'sending'|'sent'|'failed'|'dead', attempts, next_attempt_at, last_error, provider_message_id, idempotency_key, created_at, sent_at)`
- `integration_links(id, company_id, integration_id, project_id, local_kind 'issue'|'comment', local_id, remote_kind, remote_id, remote_url, remote_version, last_synced_at)`. This maps records for two-way sync and loop prevention.

**Workers:**
- A single retry worker with exponential backoff and jitter, at most 8 attempts, then `dead`.
- It wakes on events (`afterTransactionCommit` + `next_attempt_at` timers) and never polls while idle, per `rules/sleep-aware-background-work.mdc`.
- A dead-letter admin view offers retry and discard.

**Webhook routing:** `POST /api/integrations/:integrationId/webhook`. There is no session; the provider verifies the signature before any processing.

**Provider notes** (endpoints and auth flows will be checked against current official docs when each provider is built, not taken from memory):
1. **Plane:** API key with workspace and project mapping, and webhooks signed with HMAC (`X-Plane-Signature`).
   - Two-way: work items ↔ issues (title, description, state ↔ status map, assignee via user mapping, comments).
   - Loops are prevented with `integration_links.remote_version` plus an origin marker.
2. **Zammad:** token auth. A trigger/webhook (HMAC signature) creates issues. Agents reply or post internal notes via ticket articles. Status sync.
3. **Crisp:** plugin token, web hooks with signature. Conversations become issues; replies are sent with the message API.
4. **Teams:** reuse the existing `microsoft-teams` chat provider (Bot Framework) for inbound commands and notifications. Register it in `integrations` with per-project scoping instead of rebuilding.
5. **Outlook / M365 mail:** Microsoft Graph with OAuth (delegated or app). Uses `sendMail`, a change-notification subscription with `clientState` validation and renewal, and mail-thread ↔ issue links through `conversationId`.
6. **WhatsApp Cloud API:** `X-Hub-Signature-256` HMAC with the app secret, a verify-token handshake, the 24 h session window, and template messages outside it.

Every provider gets a settings UI, a "Test connection" button, project scoping, and `docs/integrations/<provider>.md`.

---

## 8. Audit, security, ops

- **`audit_logs`** (new): `id, company_id NULL, actor_type, actor_user_id, actor_agent_id, action, resource_type, resource_id, ip, user_agent, outcome 'success'|'denied'|'failure', details jsonb (redacted), created_at`.
  - `company_id` is NULL only for instance-level auth events such as login. This exception gets added to `rules/company-scope-exceptions.mdc`.
  - Covers logins (success and fail), lockouts, 2FA changes, role changes, member removal, invites, token add/remove/invalid, integration changes, and agent start/stop/pause.
  - Admin-only viewer with filters. `activity_log` stays as it is, for domain activity.
- **Security headers:** middleware setting CSP, `X-Content-Type-Options`, `Referrer-Policy`, `frame-ancestors`, and HSTS when HTTPS. Written by hand, without helmet, to avoid a new dependency, unless you prefer helmet.
- **CORS:** explicit allow-list via `PAPERCLIP_CORS_ORIGINS` (default same-origin only). Keep the existing CSRF origin guard. Cookies are SameSite=Lax and Secure in public exposure.
- **Validation:** zod on every new endpoint. The route-coverage test (§2.2) also asserts that a body validator is present on mutating routes.
- **`.env.example`:** document every new env var (master key or KMS, SMTP, signup mode, CORS, invite TTL, RLS flag).
- **Redaction:** central `redactSecrets()` applied to `audit_logs.details`, `integration_events.payload_redacted`, logs, and transcripts. Test: the API, logs and transcripts never contain a seeded token.

---

## 9. UI (React, shadcn, react-query, following `DESIGN.md`)

- **Auth pages:** Login, Sign up (with invite), Verify email, Forgot and Reset password, 2FA setup and challenge.
- **Admin navigation:** Users & Roles, Invites, Projects (link GitLab repos, assign members), Integrations (incl. dead letters), Agents, Budgets, Audit Log, Org Settings. These extend `CompanyAccess.tsx`, `CompanySettingsSidebar`, `AuditHub`, `CompanyConnections` and the budget pages where possible.
- **Member navigation:** My Projects, My Agents, My Tasks, My GitLab Token, My Notifications. Built from a server-provided `GET /companies/:id/me/capabilities`, so navigation never decides access by itself.
- A "Reconnect GitLab" banner and an onboarding gate.
- **Notifications:** a new `notifications(id, company_id, user_id, kind, title, body, resource_type, resource_id, read_at, created_at)` table. The existing inbox is issue-centric, so it does not cover credential and system notices.

---

## 10. DB changes and migration order

All changes below are **additive**: new tables, nullable columns, new enum values in text columns, and new indexes created `CONCURRENTLY` where the compatibility checker requires it. **There are no drops, renames, or type changes to existing tables.** The one data-touching item is flagged as Q1.

| # | Phase | Migration content |
|---|---|---|
| 0512 ✅ | 2 | `access_roles`, `access_permissions`, `access_role_permissions` + seed matrix; `auth_login_throttle`, `two_factor` (+ `user.two_factor_enabled`), `auth_identity_providers`; `audit_logs` (`0512_equal_midnight`) |
| 0513 ✅ | 2 | role `paperclip_tenant`, grants, RLS helper functions, RLS on `audit_logs` (`0513_tenant_rls_plumbing`) |
| 0514 ✅ | 3 | `project_access_members.role` (nullable, CHECK NOT VALID); `invites.email`, `invites.last_sent_at`, `invites.send_count`; `invite_project_assignments` (`0514_graceful_the_hand`) |
| 0515 ✅ | 3 | Data backfill: existing viewers become project viewers on every open project (`0515_project_scoped_roles_backfill`) |
| 0516 ✅ | 3 | Fix latent bug: `paperclip_skill_access_runtime_changed` failed on UPDATE for argument-less triggers (`project_access_members`) (`0516_skill_access_trigger_update_guard`) |
| 0517 ✅ | 4 | `agents.acting_user_id`; `gitlab_instances`, `user_gitlab_credentials` (envelope-encrypted token), `gitlab_project_links`, `gitlab_webhook_deliveries` (`0517_cloudy_warbound`) |
| 0518 ✅ | 4 | RLS on the GitLab tables; under the tenant role a person sees only their own credential row (`0518_gitlab_rls`) |
| 0519 ✅ | 4 | `user_budget_limits`: per-person monthly spend limits, kept separate from `budget_policies` (`0519_chief_christian_walker`) |
| 0520 ✅ | 5 | `notifications`, with one unread notice per `(user, dedupe_key)` (`0520_silly_chamber`) |
| 0521 ✅ | 6 | `integrations`, `integration_permissions`, `integration_events`, `outbound_messages`, `integration_links` (`0521_smiling_steel_serpent`) |
| 0522 ✅ | 6 | RLS on the integration tables (`0522_integrations_rls`) |
| 0523 ✅ | 8 | `integrations.state`, `integrations.next_maintenance_at` (provider upkeep, Outlook subscriptions) (`0523_nebulous_spitfire`) |
| 0524 ✅ | 9 | RLS on every core table with `company_id`; tenant role closed on tables without a company (`0524_core_tenant_rls`) |

The numbers are indicative. `pnpm db:generate` assigns the real names.

**Reversibility:** Drizzle and this repo are forward-only. Each migration will ship a hand-written
`packages/db/src/migrations-down/NNNN_*.down.sql` (drop the new tables and columns, revoke the role),
plus a `pnpm db:rollback --to NNNN` script. These are tested once per phase in a single embedded-PG test.

**Seed:** `server/scripts/seed-multitenant.ts` (`pnpm db:seed:multitenant`) creates 1 org, 1 admin
(2FA pre-enrolled with a printed secret), 2 members, and 3 projects:
- Member A is in P1.
- Member B is in P2.
- P3 is admin-only.

It also creates one agent per user and fake GitLab credentials that point to a mock server.

---

## 11. Testing strategy

- **Isolation suite** (`server/src/__tests__/multitenant/`, one embedded-PG database per file, shared fixtures from the seed):
  - Member A gets 404 for B's projects, agents, issues, runs, costs, activity and credentials, on read, update and list.
  - Lists exclude these items.
  - A sees the directory as name and avatar only, for co-members only.
- Agent for Member A: the credential resolver returns only A's token. Admin's and B's tokens are unreachable.
- Revoking a membership cancels in-flight runs, and the next admission fails.
- Invite cases: expired, reused, wrong-email, revoked → all fail.
- Secret leakage: a seeded token never appears in any API response body, the captured log stream, `audit_logs`, or transcripts.
- Webhooks: bad signatures, replays and stale timestamps are rejected, for every provider.
- RLS: with `PAPERCLIP_RLS=enforce`, a raw query under `withTenantContext(A)` cannot read org B's rows.
- The route-coverage contract test.
- Providers: unit tests against recorded fixtures, plus integration tests with an HTTP mock (msw or nock, whichever the repo already uses).

---

## 12. Delivery phases

1. **This plan** ← you are here
2. Auth hardening, roles as data, `can()`, audit_logs, RLS plumbing
3. Project membership roles, project-scoped visibility, invites v2
4. GitLab instances and credentials, envelope encryption, acting user, re-verification, user budgets, context-isolation audit
5. Admin and Member UI
6. Integration framework + Plane
7. Zammad, Crisp
8. Teams (adapt the existing provider), Outlook, WhatsApp
9. Core-table RLS, hardening, full isolation suite, docs

Work happens on a branch per phase (`multitenant/phase-N`). I will not commit or push unless you ask.

---

## 13. Open questions (need your decision before Phase 2)

- **Q1. Legacy `member` role (data change).** Today `member` is a legacy alias for `operator`, which sees all open projects. To give `member` the new project-scoped meaning, existing rows with `membership_role='member'` need an `UPDATE` to `'operator'`. This keeps their current access. It changes data in an existing table. OK?
- **Q2. First-user bootstrap.** Today a public instance requires a one-time bootstrap token, which stops an outsider from becoming admin by signing up first. Proposal: "first signup becomes Super Admin" only when exposure is `private` or `PAPERCLIP_ALLOW_FIRST_SIGNUP_ADMIN=true`. Otherwise keep the token. OK?
- **Q3. Sessions vs JWT.** I propose revocable server-side sessions with rolling refresh in place of JWT access and refresh tokens. "Logout everywhere" takes effect immediately. OK?
- **Q4. RLS scope.** Credential, integration and audit tables get RLS in Phases 2-4. Core tables (`issues`, `agents`, …) get it in Phase 9, behind a flag, because every request path has to run under `withTenantContext`. OK, or do you want core tables earlier?
- **Q5. Behavior changes for existing users:**
  - project-access denials change from 403 to 404
  - the user directory is restricted for project-scoped roles
  - invite TTL goes from 72 h to 7 days
  - email invites auto-approve
  - 2FA becomes mandatory for owner/admin in `authenticated` mode

  OK?
- **Q6. Acting user rule.** The effective acting user is `issue.responsible_user_id`, falling back to `agent.acting_user_id`. So an admin-owned agent working on a Member's task uses the **Member's** token, matching the existing GitHub rule. Is that what you want, or should an agent always use only its own `acting_user_id`?
- **Q7. Optional items.** Should GitLab OAuth and OIDC SSO (beyond the schema stub) be deferred until after Phase 9?
- **Q8. Teams.** Should I reuse the existing Bot Framework Teams provider instead of building a new Graph-based one?
- **Q9. Dependencies.** May I add `@node-rs/argon2` (password hashing) and an SMTP client (`nodemailer`)? Also the better-auth `twoFactor` plugin, which ships with the existing package.
- **Q10. Plane.** The Plane MCP server in this environment returns 401. Do you have a test Plane workspace or API key for Phase 6, or should Phase 6 use mocks only?
