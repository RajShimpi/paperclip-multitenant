# GitLab

Paperclip agents work in GitLab with the identity and permissions of the person they work
for. An agent never borrows an administrator's token, or anyone else's.

## How it works

| Piece | What it does |
|---|---|
| **GitLab instance** | A company connects gitlab.com or a self-hosted GitLab by base URL (sub-path installs such as `https://example.com/gitlab` work). Requires the `integrations:manage` permission (owners and admins). |
| **Personal token** | Every person saves their own access token. It is validated, envelope-encrypted, bound to that person, company and instance, and never returned (the API shows the last four characters only). |
| **Project link** | A Paperclip project is linked to one or more GitLab projects, by an admin or by the project's admin, using their own token. |
| **Acting person** | A run acts for the task's responsible person, else the agent's acting person (`PUT /api/agents/:id/acting-user`; default: whoever created the agent). Git operations against the instance use **only that person's token**. With no usable token there is no token at all: git fails to authenticate rather than fall back to someone else. |

## Access from GitLab (who sees which project)

Projects can follow GitLab access instead of being assigned by hand.

1. **Import.** A manager with integration rights opens **Settings → GitLab → Import projects**,
   picks GitLab projects, and gets one linked Paperclip project per GitLab project. The new
   project's workspace points at the repository's clone URL.
2. **Each person's own token decides.** When someone saves their GitLab token, Paperclip asks
   GitLab (with that token) which linked projects they can open, and gives them those projects:

   | GitLab level | Paperclip project role |
   |---|---|
   | Maintainer (40), Owner (50) | Project admin |
   | Developer (30) | Developer |
   | Guest, Planner, Reporter, Security Manager (10–25) | Viewer |

   Projects they cannot open in GitLab stay invisible to project-scoped people.
3. **Re-checks.** Access is re-checked when a person saves or removes a token, when a manager
   clicks **Sync access now**, and daily (a per-instance deadline, `next_access_sync_at`). A
   GitLab outage changes nothing.
4. **Removing access.** When GitLab access ends, access the sync gave (`source = gitlab`) is
   removed. Access a manager granted in Paperclip (`source = manual`) stays.
5. **Managing from Paperclip.** In a project's **Manage members**, "Also apply in GitLab" is on
   by default:
   - **Adding** a person also adds them to the GitLab project, with the manager's own token.
     The manager needs Maintainer access there, and the person must have connected GitLab.
   - **Changing a role** changes the GitLab level: Project admin → Maintainer,
     Developer → Developer, Viewer → Reporter.
   - **Removing** a person removes their direct GitLab membership. Access inherited from a
     GitLab group cannot be removed per project. In that case, or when "Also apply in GitLab"
     is off, the person is recorded in `gitlab_access_exclusions` so the sync does not give
     the project back. Adding them again in Paperclip clears it.

Source: docs.gitlab.com (projects list, project members), checked 2026-12-02.

## Token validation (on save and on re-check)

Checked against the GitLab REST API, as documented on docs.gitlab.com (verified 2026-12-01):

1. `GET /api/v4/user`: the token authenticates, and the user is `active`.
2. `GET /api/v4/personal_access_tokens/self`: `active`, not `revoked`, `expires_at` in the future, and scopes include `api`, or `read_api` **and** `write_repository`. This endpoint is documented for personal access tokens only. A project or group access token (a bot user) is accepted when its per-project access check passes.
A token that fails either check is not stored, and the response gives the reason: `gitlab_invalid`, `gitlab_revoked`, `gitlab_expired`, `gitlab_insufficient_scope`, or `gitlab_unreachable`.

Since 2026-12-02 a token is no longer refused for missing access to a linked repository.
Repository access decides which projects the person gets (see above). At run start Paperclip
still checks that the acting person has access to the project and a usable token, and GitLab
itself refuses any repository the token cannot reach.

## When a token stops working

- `POST /api/companies/:companyId/gitlab/instances/:instanceId/credential/validate` re-checks a token on demand. A failed check marks it `expired`, `revoked`, `invalid` or `insufficient`.
- At every run start, Paperclip checks that the acting person still has a usable credential for each instance linked to the task's project. If not, the run stops as `configuration_incomplete` (reason `gitlab_credential_required` or `gitlab_credential_unusable`). An agent dedicated to that person is paused, and an audit event is recorded.
- `GET /api/companies/:companyId/gitlab/me` returns `required` and `needsReconnect` for each instance. The UI uses them for the onboarding step and the "Reconnect GitLab" banner (Phase 5).

## Webhooks

Linking a project creates a GitLab webhook for push, merge request, issue and pipeline
events, when Paperclip has a public URL (`PAPERCLIP_PUBLIC_URL` or the auth public base
URL). The linker needs Maintainer access to create it.

- On GitLab 19.1+, the hook gets a **signing token** (Standard Webhooks: `webhook-id`, `webhook-timestamp`, `webhook-signature` = `v1,` + base64 HMAC-SHA256 over `id.timestamp.body`). When a signing key exists, only a valid signature is accepted, so a sender cannot downgrade to the shared secret.
- On older GitLab, the hook gets a **secret token** (`X-Gitlab-Token`), compared in constant time.
- Timestamps outside ±5 minutes are rejected. Deliveries are deduplicated by `webhook-id` / `Idempotency-Key` / `X-Gitlab-Event-UUID`.
- Unknown links and failed verification get the same `401`, so nothing can be enumerated. Every rejection writes an `integration.webhook_rejected` audit event.
- Verified events are logged on the linked Paperclip project (`gitlab.push`, `gitlab.merge_request`, …) with a small summary. Acting on events automatically is part of the integration framework (Phase 6).

## Security notes

- The token reaches git through an environment variable read by a credential helper. The helper is scoped to the instance URL and re-checks the requested host. The token never appears in argv or remote URLs.
- Every token handed to a run is registered in that run's redaction registry, so transcripts and logs show a placeholder. If registration fails, the token is not handed out.
- Requests to GitLab send the token only in `PRIVATE-TOKEN`, refuse redirects, and time out after 10 s. Base URLs must be `https` except on loopback, or with `PAPERCLIP_GITLAB_ALLOW_HTTP=true`.
- Encryption: AES-256-GCM with a per-value data key, wrapped by a key-encryption key derived (HKDF) from the instance master key (`PAPERCLIP_SECRETS_MASTER_KEY` / key file). Envelopes record the key id for rotation. An external KMS key-encryption key is not implemented yet.
- Database: the GitLab tables carry tenant row-level-security policies. Under the tenant role, a person can read only their own credential row.

## API summary

| Method | Path | Who |
|---|---|---|
| GET | `/api/companies/:companyId/gitlab/instances` | members |
| POST / DELETE | `/api/companies/:companyId/gitlab/instances[/:instanceId]` | `integrations:manage` |
| GET | `/api/companies/:companyId/gitlab/me` | members (own status) |
| PUT / DELETE | `/api/companies/:companyId/gitlab/instances/:instanceId/credential` | members (own token) |
| POST | `…/credential/validate` | members (own token) |
| GET | `/api/companies/:companyId/gitlab/instances/:instanceId/projects?search=` | members, with their own token |
| GET / POST / DELETE | `/api/projects/:id/gitlab-links[/:linkId]` | readers / `integrations:manage` or project admin |
| POST | `/api/gitlab/webhooks/:linkId` | GitLab (signature / token) |
| GET / PUT | `/api/agents/:id/acting-user` | readers / configurers (others: `org:settings_manage`) |

## One branch per task

Agents never work on a GitLab project's default branch. Every task gets its own working copy (a Git worktree) on a new branch, named `paperclip/<task id>-<title>`, made from the latest default branch. Every run on that task reuses it. Agents commit and push to that branch, and merging stays a human step through a merge request.

Imported projects get this automatically: `executionWorkspacePolicy` is set to `isolated_workspace` with a `git_worktree` strategy. It needs the instance's **isolated workspaces** experimental setting turned on.

Paperclip cannot stop a person's token from pushing elsewhere if an agent tries. For a hard guarantee, protect the default branch in GitLab, so merges happen only through merge requests.
