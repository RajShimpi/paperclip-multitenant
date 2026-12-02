import { rollbackMigrations } from "./migration-rollback.js";
import { resolveMigrationConnection } from "./migration-runtime.js";

// Usage: pnpm --filter @paperclipai/db rollback <migration tag> --confirm
// Rolls back <tag> and every later applied migration (each needs a down script).
async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const tag = args.find((arg) => !arg.startsWith("--"));
  if (!tag) throw new Error("Usage: rollback <migration tag> --confirm");
  if (!args.includes("--confirm")) {
    throw new Error(`Refusing to roll back ${tag} without --confirm. Back up the database first.`);
  }
  const resolved = await resolveMigrationConnection();
  try {
    console.log(`Rolling back to before ${tag} via ${resolved.source}`);
    const result = await rollbackMigrations(resolved.connectionString, tag);
    console.log(result.rolledBack.length ? `Rolled back: ${result.rolledBack.join(", ")}` : "Nothing to roll back");
  } finally {
    await resolved.stop();
  }
}

await main();
