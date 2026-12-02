import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import postgres from "postgres";

/**
 * Reverses migrations that ship a hand-written down script in
 * `src/migrations-down/<tag>.down.sql`. Drizzle migrations are forward-only.
 * This exists for the multi-tenant migrations (0512+) so an operator can return
 * to the previous release's schema.
 *
 * Rules:
 * - Only the newest applied migrations can be rolled back, newest first: rolling
 *   back `<tag>` also rolls back every later applied migration, and each of those
 *   must have a down script.
 * - Each down script and its history-row removal run in one transaction, under
 *   the same advisory lock the migrator uses.
 *
 * The journal file still lists the migration, so starting the same release
 * again re-applies it. Roll back, then deploy the previous release.
 */

const MIGRATIONS_DIR = new URL("./migrations/", import.meta.url);
const DOWN_DIR = new URL("./migrations-down/", import.meta.url);
const JOURNAL = new URL("./migrations/meta/_journal.json", import.meta.url);

type JournalEntry = { idx: number; tag: string };

function splitStatements(content: string): string[] {
  return content.split("--> statement-breakpoint").map((statement) => statement.trim()).filter(Boolean);
}

export function downScriptPath(tag: string): string {
  return new URL(`${tag}.down.sql`, DOWN_DIR).pathname;
}

export function hasDownScript(tag: string): boolean {
  return existsSync(new URL(`${tag}.down.sql`, DOWN_DIR));
}

async function journalTags(): Promise<string[]> {
  const journal = JSON.parse(await readFile(JOURNAL, "utf8")) as { entries: JournalEntry[] };
  return [...journal.entries].sort((left, right) => left.idx - right.idx).map((entry) => entry.tag);
}

async function upHash(tag: string): Promise<string> {
  const content = await readFile(new URL(`${tag}.sql`, MIGRATIONS_DIR), "utf8");
  return createHash("sha256").update(content).digest("hex");
}

export type RollbackResult = { rolledBack: string[] };

export async function rollbackMigrations(url: string, targetTag: string): Promise<RollbackResult> {
  const tags = await journalTags();
  const targetIndex = tags.indexOf(targetTag);
  if (targetIndex < 0) throw new Error(`Unknown migration ${targetTag}`);

  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const schemaRows = await sql<{ schema: string }[]>`
      select n.nspname as schema from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relname = '__drizzle_migrations' and c.relkind = 'r'
      order by (n.nspname = 'drizzle') desc, (n.nspname = 'public') desc limit 1`;
    const schema = schemaRows[0]?.schema;
    if (!schema) throw new Error("No migration history table found");
    const table = `"${schema.replace(/"/g, '""')}"."__drizzle_migrations"`;
    const appliedHashes = new Set(
      (await sql.unsafe<{ hash: string }[]>(`select hash from ${table}`)).map((row) => row.hash),
    );

    const candidates = tags.slice(targetIndex).reverse();
    const toRollBack: Array<{ tag: string; hash: string }> = [];
    for (const tag of candidates) {
      const hash = await upHash(tag);
      if (!appliedHashes.has(hash)) continue;
      if (!hasDownScript(tag)) {
        throw new Error(`Migration ${tag} is applied and has no down script; it must be rolled back first by hand`);
      }
      toRollBack.push({ tag, hash });
    }

    await sql`select pg_advisory_lock(hashtextextended('paperclip:migrations', 0))`;
    try {
      for (const { tag, hash } of toRollBack) {
        const down = await readFile(new URL(`${tag}.down.sql`, DOWN_DIR), "utf8");
        await sql.begin(async (tx) => {
          for (const statement of splitStatements(down)) await tx.unsafe(statement);
          await tx.unsafe(`delete from ${table} where hash = $1`, [hash]);
        });
      }
    } finally {
      await sql`select pg_advisory_unlock(hashtextextended('paperclip:migrations', 0))`;
    }
    return { rolledBack: toRollBack.map((entry) => entry.tag) };
  } finally {
    await sql.end({ timeout: 5 });
  }
}
