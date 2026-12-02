/**
 * Per-project agent homes (docs/MULTITENANT_PLAN.md, Phase 9 decision 2, option A).
 * An agent's memory written in one project's home is never visible in another project or in
 * the shared home; instructions stay shared and are refreshed into project homes.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { agentFileRoots, agents, authUsers, closeFileStorageDb, companies, companyMemberships, createDb, principalPermissionGrants, projectAccessMembers, projects } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { agentFileStore, fileHash } from "../services/agent-file-store.js";
import { resolveManagedInstructionsRoot } from "../services/agent-instructions.js";
import { withAgentHomeScope } from "../services/agent-home-scope.js";
import { resolveAgentHomeProjectId } from "../services/agent-home-projects.js";

const objects = vi.hoisted(() => ({ bytes: new Map<string, Buffer>() }));
vi.mock("../storage/index.js", () => ({ getStorageService: () => ({
  provider: "s3",
  async putFile(input: { companyId: string; namespace: string; body: Readable }) {
    const chunks: Buffer[] = [];
    for await (const chunk of input.body) chunks.push(Buffer.from(chunk));
    const objectKey = `${input.companyId}/${input.namespace}/${randomUUID()}`;
    objects.bytes.set(objectKey, Buffer.concat(chunks));
    return { objectKey };
  },
  async getObject(_companyId: string, objectKey: string) {
    const body = objects.bytes.get(objectKey);
    if (!body) throw new Error("fixture object missing");
    return { stream: Readable.from([body]) };
  },
}) }));

describe("per-project agent homes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let home: string, companyId: string, agentId: string, userId: string, root: string;
  const p1 = randomUUID();
  const p2 = randomUUID();
  const entryFile = "AGENTS.md";
  const board = () => ({ type: "board" as const, userId, source: "session" as const });
  const text = (bytes: Buffer | null) => bytes?.toString("utf8") ?? null;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("agent-project-homes-");
    db = createDb(database.connectionString);
  }, 90_000);
  afterAll(async () => {
    if (db) { await closeFileStorageDb(db, 1); await db.$client.end({ timeout: 1 }); }
    await database?.cleanup();
  });
  beforeEach(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "agent-project-homes-")));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "true");
    objects.bytes.clear();
    companyId = randomUUID(); agentId = randomUUID(); userId = randomUUID();
    root = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "Agent", adapterConfig: {} });
    await db.insert(companies).values({ id: companyId, name: "Homes", issuePrefix: randomUUID().slice(0, 8) });
    await db.insert(authUsers).values({ id: userId, name: "Editor", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent",
      adapterConfig: { instructionsBundleMode: "managed", instructionsRootPath: root, instructionsEntryFile: entryFile } });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: userId, membershipRole: "operator" },
      { companyId, principalType: "agent", principalId: agentId, membershipRole: "member" },
    ]);
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: userId,
      permissionKey: "agents:configure", scope: { agentIds: [agentId] } });
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(path.join(root, entryFile), "# Policy\n");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await fs.rm(home, { recursive: true, force: true });
  });

  async function write(relative: string, content: string, base: string | null) {
    await agentFileStore(db).write({ companyId, agentId, path: relative, bytes: Buffer.from(content), baseHash: base }, board());
  }
  const read = (relative: string) => agentFileStore(db).read(companyId, agentId, relative, board()).then(text);

  it("keeps each project's memory in its own home, seeded with the shared instructions only", async () => {
    await write("MEMORY.md", "shared secret\n", null);

    await withAgentHomeScope(p1, async () => {
      expect(await read(entryFile)).toBe("# Policy\n");
      expect(await read("MEMORY.md")).toBeNull();
      await write("MEMORY.md", "p1 note\n", null);
    });
    await withAgentHomeScope(p2, async () => {
      expect(await read(entryFile)).toBe("# Policy\n");
      expect(await read("MEMORY.md")).toBeNull();
    });
    expect(await read("MEMORY.md")).toBe("shared secret\n");
    expect(await withAgentHomeScope(p1, () => read("MEMORY.md"))).toBe("p1 note\n");

    const heads = await db.select({ homeKey: agentFileRoots.homeKey }).from(agentFileRoots)
      .where(and(eq(agentFileRoots.companyId, companyId), eq(agentFileRoots.agentId, agentId)));
    expect(heads.map((head) => head.homeKey).sort()).toEqual(["", p1, p2].sort());
    const p1Root = resolveManagedInstructionsRoot({ id: agentId, companyId, name: "Agent", adapterConfig: {} }, p1);
    expect(p1Root).not.toBe(root);
    expect(p1Root).toContain(path.join("projects", p1));
  });

  it("refreshes a project home's instructions from the shared home and keeps its memory", async () => {
    await withAgentHomeScope(p1, () => write("MEMORY.md", "p1 note\n", null));
    await write(entryFile, "# Policy v2\n", fileHash(Buffer.from("# Policy\n")));
    await withAgentHomeScope(p1, async () => {
      expect(await read(entryFile)).toBe("# Policy\n");
      await agentFileStore(db).refreshProjectHomeInstructions(companyId, agentId, board());
      expect(await read(entryFile)).toBe("# Policy v2\n");
      expect(await read("MEMORY.md")).toBe("p1 note\n");
    });
    // Refreshing the shared home itself does nothing.
    await agentFileStore(db).refreshProjectHomeInstructions(companyId, agentId, board());
    expect(await read(entryFile)).toBe("# Policy v2\n");
  });

  it("chooses a project home only when the agent works in more than its own project", async () => {
    const [a, b, c] = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(projects).values([a, b, c].map((id, index) => ({ id, companyId, name: `P${index}`, status: "planned" })) as Array<typeof projects.$inferInsert>);
    const resolve = (projectId: string | null) => resolveAgentHomeProjectId(db, { companyId, agentId, projectId });
    // Company-wide tool (no project assignment), or no project on the task: shared home.
    expect(await resolve(a)).toBeNull();
    expect(await resolve(null)).toBeNull();
    // One assigned project: its own tasks keep the shared home; other projects get their own.
    await db.insert(projectAccessMembers).values({ companyId, projectId: a, subjectType: "agent", subjectId: agentId });
    expect(await resolve(a)).toBeNull();
    expect(await resolve(c)).toBe(c);
    // Several projects: every project gets its own home.
    await db.insert(projectAccessMembers).values({ companyId, projectId: b, subjectType: "agent", subjectId: agentId });
    expect(await resolve(a)).toBe(a);
    expect(await resolve(b)).toBe(b);
  });

  it("isolates project homes with durable agent files turned off as well", async () => {
    vi.stubEnv("PAPERCLIP_DURABLE_AGENT_FILES", "false");
    await write("MEMORY.md", "shared secret\n", null);
    await withAgentHomeScope(p1, async () => {
      expect(await read(entryFile)).toBe("# Policy\n");
      expect(await read("MEMORY.md")).toBeNull();
      await write("MEMORY.md", "p1 note\n", null);
    });
    expect(await read("MEMORY.md")).toBe("shared secret\n");
    expect(await withAgentHomeScope(p2, () => read("MEMORY.md"))).toBeNull();
  });

  it("rejects a home scope that is not a project UUID", () => {
    expect(() => withAgentHomeScope("../../etc", () => 1)).toThrow(/UUID/);
  });
});
