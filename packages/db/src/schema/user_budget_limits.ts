import { sql } from "drizzle-orm";
import { boolean, check, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Per-person monthly spend limits (docs/MULTITENANT_PLAN.md §6), layered on top of the
 * company, agent and project budget policies. Spend is the person's recorded
 * `cost_events` (by `responsible_user_id`) in the current UTC calendar month. A hard stop
 * refuses new runs that act for that person, and is re-checked at every run start. This is
 * deliberately separate from `budget_policies`: it neither pauses scopes nor opens
 * incidents, so the existing budget hard-stop machinery is unchanged.
 */
export const userBudgetLimits = pgTable(
  "user_budget_limits",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    monthlyCents: integer("monthly_cents").notNull(),
    hardStopEnabled: boolean("hard_stop_enabled").notNull().default(true),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    amountCheck: check("user_budget_limits_amount_check", sql`${table.monthlyCents} >= 0`),
    companyUserUq: uniqueIndex("user_budget_limits_company_user_uq").on(table.companyId, table.userId),
  }),
);
