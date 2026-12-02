import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  CredentialDecryptionError,
  createStaticKek,
  credentialLast4,
  decryptCredential,
  encryptCredential,
} from "../secrets/credential-envelope.js";
import { normalizeGitlabBaseUrl, scopesAllowAgentWork, validateGitlabToken, type FetchLike } from "../services/gitlab/gitlab-api.js";
import { generateGitlabWebhookSecrets, signGitlabWebhook, verifyGitlabWebhook } from "../services/gitlab/gitlab-webhooks.js";
import { buildGitlabAuthInvocation, GITLAB_GIT_TOKEN_ENV_KEY, matchGitlabInstance } from "../services/gitlab/gitlab-git-auth.js";

const kek = createStaticKek("test:v1", randomBytes(32));

describe("credential envelope encryption", () => {
  it("round-trips, never stores the plaintext, and uses a fresh data key per value", () => {
    const token = "glpat-AAAAAAAAAAAAAAAAAAAA";
    const a = encryptCredential(token, "owner-1", kek);
    const b = encryptCredential(token, "owner-1", kek);
    expect(JSON.stringify(a)).not.toContain(token);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(a.wrappedKey.ciphertext).not.toBe(b.wrappedKey.ciphertext);
    expect(decryptCredential(a, "owner-1", [kek])).toBe(token);
  });

  it("refuses a blob moved to another owner, a tampered blob, and an unknown key", () => {
    const sealed = encryptCredential("secret-value", "company:a:user:1", kek);
    expect(() => decryptCredential(sealed, "company:a:user:2", [kek])).toThrow(CredentialDecryptionError);
    const tampered = { ...sealed, ciphertext: Buffer.from("tampered-bytes").toString("base64") };
    expect(() => decryptCredential(tampered, "company:a:user:1", [kek])).toThrow(CredentialDecryptionError);
    expect(() => decryptCredential(sealed, "company:a:user:1", [createStaticKek("other", randomBytes(32))])).toThrow(/No key-encryption key/);
    expect(() => decryptCredential(sealed, "company:a:user:1", [createStaticKek("test:v1", randomBytes(32))])).toThrow(CredentialDecryptionError);
    expect(() => decryptCredential({ scheme: "nope" }, "x", [kek])).toThrow(/Unknown credential format/);
  });

  it("shows at most the last four characters, and nothing for short values", () => {
    expect(credentialLast4("glpat-abcdefghijklmnop")).toBe("mnop");
    expect(credentialLast4("short")).toBe("");
  });
});

type Route = (url: URL, init: RequestInit) => { status: number; body?: unknown };

function fakeGitlab(routes: Record<string, Route>): FetchLike & { calls: Array<{ url: string; token: string | null }> } {
  const calls: Array<{ url: string; token: string | null }> = [];
  const fetchImpl = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const headers = new Headers(init.headers);
    calls.push({ url: url.pathname + url.search, token: headers.get("PRIVATE-TOKEN") });
    const key = Object.keys(routes).find((pattern) => new RegExp(`^${pattern}$`).test(url.pathname));
    const result = key ? routes[key]!(url, init) : { status: 404, body: { message: "404 Not Found" } };
    return new Response(result.body === undefined ? null : JSON.stringify(result.body), { status: result.status });
  }) as FetchLike & { calls: typeof calls };
  fetchImpl.calls = calls;
  return fetchImpl;
}

const BASE = "https://gitlab.example.test";

function validRoutes(overrides: Partial<Record<string, Route>> = {}): Record<string, Route> {
  return {
    "/api/v4/user": () => ({ status: 200, body: { id: 7, username: "alice", state: "active", bot: false } }),
    "/api/v4/personal_access_tokens/self": () => ({ status: 200, body: { id: 1, scopes: ["api"], active: true, revoked: false, expires_at: "2099-01-01" } }),
    "/api/v4/projects/101/members/all/7": () => ({ status: 200, body: { id: 7, access_level: 30 } }),
    ...overrides,
  } as Record<string, Route>;
}

describe("GitLab token validation", () => {
  it("accepts an active token with enough scope and Developer access on every linked project", async () => {
    const fetchImpl = fakeGitlab(validRoutes());
    const result = await validateGitlabToken({ baseUrl: BASE, token: "tok", gitlabProjectIds: [101], fetchImpl });
    expect(result).toMatchObject({ ok: true, gitlabUserId: 7, gitlabUsername: "alice", tokenKind: "personal", scopes: ["api"] });
    expect(fetchImpl.calls.every((call) => call.token === "tok")).toBe(true);
  });

  it.each([
    ["invalid", { "/api/v4/user": () => ({ status: 401 }) }],
    ["revoked", { "/api/v4/personal_access_tokens/self": () => ({ status: 200, body: { scopes: ["api"], active: false, revoked: true } }) }],
    ["expired", { "/api/v4/personal_access_tokens/self": () => ({ status: 200, body: { scopes: ["api"], active: true, revoked: false, expires_at: "2001-01-01" } }) }],
    ["insufficient_scope", { "/api/v4/personal_access_tokens/self": () => ({ status: 200, body: { scopes: ["read_api"], active: true, revoked: false } }) }],
    ["no_project_access", { "/api/v4/projects/101/members/all/7": () => ({ status: 200, body: { access_level: 20 } }) }],
    ["no_project_access", { "/api/v4/projects/101/members/all/7": () => ({ status: 404 }) }],
  ] as const)("rejects a token that is %s", async (code, overrides) => {
    const result = await validateGitlabToken({ baseUrl: BASE, token: "tok", gitlabProjectIds: [101], fetchImpl: fakeGitlab(validRoutes(overrides as Record<string, Route>)) });
    expect(result).toMatchObject({ ok: false, code });
  });

  it("accepts a project-token bot user on the strength of its project access", async () => {
    const result = await validateGitlabToken({
      baseUrl: BASE, token: "tok", gitlabProjectIds: [101],
      fetchImpl: fakeGitlab(validRoutes({
        "/api/v4/user": () => ({ status: 200, body: { id: 7, username: "project_101_bot", state: "active", bot: true } }),
        "/api/v4/personal_access_tokens/self": () => ({ status: 404 }),
      })),
    });
    expect(result).toMatchObject({ ok: true, tokenKind: "project" });
  });

  it("refuses to follow redirects that could carry the token elsewhere", async () => {
    const result = await validateGitlabToken({
      baseUrl: BASE, token: "tok", gitlabProjectIds: [],
      fetchImpl: fakeGitlab({ "/api/v4/user": () => ({ status: 302 }) }),
    });
    expect(result).toMatchObject({ ok: false, code: "unreachable" });
  });

  it("requires https outside loopback and rejects URLs with credentials", () => {
    expect(normalizeGitlabBaseUrl("https://gitlab.example.com/")).toBe("https://gitlab.example.com");
    expect(normalizeGitlabBaseUrl("https://example.com/gitlab/")).toBe("https://example.com/gitlab");
    expect(normalizeGitlabBaseUrl("http://localhost:8929")).toBe("http://localhost:8929");
    expect(() => normalizeGitlabBaseUrl("http://gitlab.example.com", {})).toThrow(/https/);
    expect(() => normalizeGitlabBaseUrl("https://user:pass@gitlab.example.com")).toThrow();
    expect(scopesAllowAgentWork(["read_api", "write_repository"])).toBe(true);
    expect(scopesAllowAgentWork(["read_repository", "read_api"])).toBe(false);
  });
});

describe("GitLab webhook verification", () => {
  const body = Buffer.from(JSON.stringify({ object_kind: "push" }));
  const now = new Date("2026-12-01T12:00:00Z");
  const ts = String(Math.floor(now.getTime() / 1000));

  it("accepts a valid Standard Webhooks signature and rejects a forged or stale one", () => {
    const { signingKey } = generateGitlabWebhookSecrets();
    const signature = signGitlabWebhook(signingKey, "msg_1", ts, body);
    const headers = { "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": `v1,AAAA ${signature}`, "x-gitlab-event": "Push Hook" };
    expect(verifyGitlabWebhook({ headers, rawBody: body, secrets: { signingKey }, now })).toEqual({ ok: true, verifiedBy: "signature", deliveryId: "msg_1", eventName: "Push Hook" });
    expect(verifyGitlabWebhook({ headers: { ...headers, "webhook-signature": "v1,Zm9yZ2Vk" }, rawBody: body, secrets: { signingKey }, now }))
      .toMatchObject({ ok: false, reason: "bad_signature" });
    expect(verifyGitlabWebhook({ headers, rawBody: Buffer.from("{\"tampered\":1}"), secrets: { signingKey }, now }))
      .toMatchObject({ ok: false, reason: "bad_signature" });
    expect(verifyGitlabWebhook({ headers, rawBody: body, secrets: { signingKey }, now: new Date(now.getTime() + 10 * 60_000) }))
      .toMatchObject({ ok: false, reason: "stale_timestamp" });
  });

  it("does not let a sender fall back to the shared token when a signing key exists", () => {
    const secrets = generateGitlabWebhookSecrets();
    expect(verifyGitlabWebhook({ headers: { "x-gitlab-token": secrets.secretToken, "idempotency-key": "k" }, rawBody: body, secrets, now }))
      .toMatchObject({ ok: false, reason: "missing_signature" });
  });

  it("checks the secret token in constant time when only a token is configured", () => {
    const { secretToken } = generateGitlabWebhookSecrets();
    const headers = { "x-gitlab-token": secretToken, "x-gitlab-event-uuid": "uuid-1", "x-gitlab-event": "Merge Request Hook" };
    expect(verifyGitlabWebhook({ headers, rawBody: body, secrets: { secretToken }, now })).toMatchObject({ ok: true, verifiedBy: "secret_token", deliveryId: "uuid-1" });
    expect(verifyGitlabWebhook({ headers: { ...headers, "x-gitlab-token": "wrong" }, rawBody: body, secrets: { secretToken }, now }))
      .toMatchObject({ ok: false, reason: "bad_token" });
    expect(verifyGitlabWebhook({ headers: {}, rawBody: body, secrets: {}, now })).toMatchObject({ ok: false, reason: "no_secret_configured" });
  });
});

describe("GitLab git authentication", () => {
  const instances = [{ id: "i1", baseUrl: "https://gitlab.example.test" }, { id: "i2", baseUrl: "https://corp.example.test/gitlab" }];

  it("matches remotes by host and sub-path, including scp-style remotes", () => {
    expect(matchGitlabInstance("https://gitlab.example.test/group/repo.git", instances)?.id).toBe("i1");
    expect(matchGitlabInstance("git@gitlab.example.test:group/repo.git", instances)?.id).toBe("i1");
    expect(matchGitlabInstance("https://corp.example.test/gitlab/team/repo.git", instances)?.id).toBe("i2");
    expect(matchGitlabInstance("https://corp.example.test/other/repo.git", instances)).toBeNull();
    expect(matchGitlabInstance("https://github.com/org/repo.git", instances)).toBeNull();
    expect(matchGitlabInstance("https://user:pat@gitlab.example.test/group/repo.git", instances)).toBeNull();
  });

  it("keeps the token out of argv, scopes the helper to the instance, and clears ambient helpers", () => {
    const token = "glpat-SECRETSECRETSECRET";
    const invocation = buildGitlabAuthInvocation("https://gitlab.example.test", token);
    expect(invocation.configArgs.join(" ")).not.toContain(token);
    expect(invocation.configArgs).toContain("credential.helper=");
    expect(invocation.configArgs.some((arg) => arg.startsWith("credential.https://gitlab.example.test.helper="))).toBe(true);
    expect(invocation.env[GITLAB_GIT_TOKEN_ENV_KEY]).toBe(token);
    const empty = buildGitlabAuthInvocation("https://gitlab.example.test", null);
    expect(empty.env[GITLAB_GIT_TOKEN_ENV_KEY]).toBe("");
    expect(empty.env.GH_TOKEN).toBeUndefined();
  });
});
