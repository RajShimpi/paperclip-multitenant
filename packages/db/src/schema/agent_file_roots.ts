import { foreignKey, jsonb, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";

export type DurableAgentFileEntry = { path: string } & (
  | { kind: "dir" }
  | { kind: "file"; mode: number; size: number; sha256: string; objectKey: string | null }
);

/**
 * Current managed files. The filesystem is a projection once this row exists.
 * `home_key` is "" for the agent's shared home, or a project ID for that project's own
 * home (docs/MULTITENANT_PLAN.md, Phase 9: per-project AGENT_HOME).
 */
export const agentFileRoots = pgTable("agent_file_roots", {
  companyId: uuid("company_id").notNull(),
  agentId: uuid("agent_id").notNull(),
  homeKey: text("home_key").notNull().default(""),
  generation: uuid("generation").notNull(),
  entries: jsonb("entries").$type<DurableAgentFileEntry[]>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, t => ({
  identity: primaryKey({ columns: [t.companyId, t.agentId, t.homeKey] }),
  owner: foreignKey({ columns: [t.companyId, t.agentId], foreignColumns: [agents.companyId, agents.id] }).onDelete("cascade"),
}));
