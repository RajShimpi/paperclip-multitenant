/**
 * First clones skip large files in the repository's history (decision of 2026-12-02): a repo
 * whose history holds a big deleted archive no longer takes minutes to prepare. History and
 * every current file stay available, and a copy made from a trimmed clone still works offline.
 */
import { execFile as execFileCallback } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeManagedCheckoutRefresh, managedCloneBlobLimit, materializeManagedProjectWorkspace, refreshManagedCheckoutFromRemote } from "../services/managed-repository-checkout.js";

const execFile = promisify(execFileCallback);
const directories: string[] = [];
afterEach(async () => { vi.unstubAllEnvs(); await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

const git = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) =>
  execFile("git", ["-C", cwd, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args], { env: { ...process.env, ...env } });
const offline = { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" };

async function remoteWithBigDeletedFile() {
  const root = await mkdtemp(path.join(tmpdir(), "paperclip-partial-clone-"));
  directories.push(root);
  const origin = path.join(root, "origin");
  await mkdir(origin);
  await execFile("git", ["init", "--initial-branch=main", origin]);
  await git(origin, ["config", "uploadpack.allowFilter", "true"]);
  await writeFile(path.join(origin, "app.toml"), "name = \"app\"\n");
  await git(origin, ["add", "."]);
  await git(origin, ["commit", "-m", "app"]);
  await writeFile(path.join(origin, "dump.rdb"), randomBytes(2 * 1024 * 1024));
  await git(origin, ["add", "."]);
  await git(origin, ["commit", "-m", "accidentally commit a dump"]);
  const bigBlob = (await git(origin, ["rev-parse", "HEAD:dump.rdb"])).stdout.trim();
  await git(origin, ["rm", "-q", "dump.rdb"]);
  await git(origin, ["commit", "-m", "remove the dump"]);
  return { root, repoUrl: `file://${origin}`, bigBlob };
}

const hasObject = (cwd: string, id: string) => git(cwd, ["cat-file", "-e", id], offline).then(() => true, () => false);

describe("trimmed first clones", () => {
  it("reads the size limit from configuration", () => {
    expect(managedCloneBlobLimit({})).toBe("1m");
    expect(managedCloneBlobLimit({ PAPERCLIP_GIT_CLONE_MAX_BLOB_SIZE: "500k" })).toBe("500k");
    expect(managedCloneBlobLimit({ PAPERCLIP_GIT_CLONE_MAX_BLOB_SIZE: "off" })).toBeNull();
    expect(managedCloneBlobLimit({ PAPERCLIP_GIT_CLONE_MAX_BLOB_SIZE: "--upload-pack=evil" })).toBe("1m");
  });

  it("skips large files in history but keeps the history and current files", async () => {
    const { root, repoUrl, bigBlob } = await remoteWithBigDeletedFile();
    const target = path.join(root, "checkout");
    await materializeManagedProjectWorkspace(target, { repoUrl });
    expect(await readFile(path.join(target, "app.toml"), "utf8")).toContain("app");
    expect(await hasObject(target, bigBlob)).toBe(false);
    expect((await git(target, ["rev-list", "--count", "HEAD"], offline)).stdout.trim()).toBe("3");
    expect((await git(target, ["config", "--get", "remote.origin.promisor"])).stdout.trim()).toBe("true");
    // The skipped file is still reachable on demand from the remote.
    await git(target, ["cat-file", "-e", bigBlob]);
    expect(await hasObject(target, bigBlob)).toBe(true);
  });

  it("clones everything when the limit is turned off", async () => {
    vi.stubEnv("PAPERCLIP_GIT_CLONE_MAX_BLOB_SIZE", "off");
    const { root, repoUrl, bigBlob } = await remoteWithBigDeletedFile();
    const target = path.join(root, "checkout");
    await materializeManagedProjectWorkspace(target, { repoUrl });
    expect(await hasObject(target, bigBlob)).toBe(true);
  });

  it("copies from a trimmed local checkout without contacting the remote", async () => {
    const { root, repoUrl, bigBlob } = await remoteWithBigDeletedFile();
    const first = path.join(root, "first");
    await materializeManagedProjectWorkspace(first, { repoUrl });
    const head = (await git(first, ["rev-parse", "HEAD"])).stdout.trim();
    const previous = (await git(first, ["rev-parse", "HEAD~2"])).stdout.trim();
    // Make the real remote unreachable: everything must come from the local copy.
    const unreachable = `file://${path.join(root, "gone")}`;
    const second = path.join(root, "second");
    await materializeManagedProjectWorkspace(second, { repoUrl: unreachable, gitObjectSource: { cwd: first, commits: [head, previous] } });
    await git(second, ["checkout", "-q", "--detach", previous], offline);
    await git(second, ["checkout", "-q", "--detach", head], offline);
    expect(await readFile(path.join(second, "app.toml"), "utf8")).toContain("app");
    expect((await git(second, ["rev-list", "--count", "HEAD"], offline)).stdout.trim()).toBe("3");
    expect(await hasObject(second, bigBlob)).toBe(false);
    expect((await git(second, ["remote", "get-url", "origin"])).stdout.trim()).toBe(unreachable);
    expect((await git(second, ["config", "--get", "remote.origin.uploadpack"]).then(() => "set", () => "unset"))).toBe("unset");
  });
});

describe("updating a project checkout before each run", () => {
  async function pushed(origin: string, file: string, content: string) {
    await writeFile(path.join(origin, file), content);
    await git(origin, ["add", "."]);
    await git(origin, ["commit", "-qm", `update ${file}`]);
  }
  async function setup() {
    const { root, repoUrl } = await remoteWithBigDeletedFile();
    const origin = repoUrl.slice("file://".length);
    const checkout = path.join(root, "checkout");
    await materializeManagedProjectWorkspace(checkout, { repoUrl });
    return { origin, checkout, repoUrl };
  }

  it("brings in code pushed after the first clone", async () => {
    const { origin, checkout, repoUrl } = await setup();
    await pushed(origin, "app.toml", "name = \"new\"\n");
    const refresh = await refreshManagedCheckoutFromRemote(checkout, { repoUrl });
    expect(refresh).toMatchObject({ status: "updated", branch: "main", commits: 1 });
    expect(await readFile(path.join(checkout, "app.toml"), "utf8")).toContain("new");
    expect(describeManagedCheckoutRefresh(refresh)).toBeNull();
    expect(await refreshManagedCheckoutFromRemote(checkout, { repoUrl })).toMatchObject({ status: "up_to_date" });
  });

  it("never touches uncommitted changes", async () => {
    const { origin, checkout, repoUrl } = await setup();
    await pushed(origin, "app.toml", "name = \"new\"\n");
    await writeFile(path.join(checkout, "app.toml"), "name = \"my edit\"\n");
    const refresh = await refreshManagedCheckoutFromRemote(checkout, { repoUrl });
    expect(refresh).toMatchObject({ status: "kept_local_work", reason: "uncommitted_changes", behind: 1 });
    expect(await readFile(path.join(checkout, "app.toml"), "utf8")).toContain("my edit");
    expect(describeManagedCheckoutRefresh(refresh)).toContain("git pull");
  });

  it("never rewrites unpushed commits", async () => {
    const { origin, checkout, repoUrl } = await setup();
    await pushed(origin, "app.toml", "name = \"new\"\n");
    await writeFile(path.join(checkout, "local.txt"), "local work\n");
    await git(checkout, ["add", "."]);
    await git(checkout, ["commit", "-qm", "local work"]);
    const localHead = (await git(checkout, ["rev-parse", "HEAD"])).stdout.trim();
    const refresh = await refreshManagedCheckoutFromRemote(checkout, { repoUrl });
    expect(refresh).toMatchObject({ status: "kept_local_work", reason: "unpushed_commits" });
    expect((await git(checkout, ["rev-parse", "HEAD"])).stdout.trim()).toBe(localHead);
  });

  it("leaves an untracked file that the update would overwrite", async () => {
    const { origin, checkout, repoUrl } = await setup();
    await pushed(origin, "notes.md", "from the remote\n");
    await writeFile(path.join(checkout, "notes.md"), "my untracked notes\n");
    const refresh = await refreshManagedCheckoutFromRemote(checkout, { repoUrl });
    expect(refresh).toMatchObject({ status: "kept_local_work", reason: "fast_forward_refused" });
    expect(await readFile(path.join(checkout, "notes.md"), "utf8")).toBe("my untracked notes\n");
  });

  it("reports a remote it cannot reach without changing anything", async () => {
    const { checkout, repoUrl } = await setup();
    const head = (await git(checkout, ["rev-parse", "HEAD"])).stdout.trim();
    await git(checkout, ["remote", "set-url", "origin", `${repoUrl}-gone`]);
    const refresh = await refreshManagedCheckoutFromRemote(checkout, { repoUrl });
    expect(refresh.status).toBe("fetch_failed");
    expect(describeManagedCheckoutRefresh(refresh)).toContain("may be out of date");
    expect((await git(checkout, ["rev-parse", "HEAD"])).stdout.trim()).toBe(head);
  });
});
