import { index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { companies } from "./companies.js";

/**
 * Personal notices for one person in one company (docs/MULTITENANT_PLAN.md §9):
 * "reconnect your GitLab account", "your agent was paused", "you reached your spend
 * limit", "your invite was accepted". Task activity keeps using the inbox. `dedupe_key`
 * keeps a repeating condition (every refused run start) to one unread notice.
 */
export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    body: text("body"),
    resourceType: text("resource_type"),
    resourceId: text("resource_id"),
    actionUrl: text("action_url"),
    dedupeKey: text("dedupe_key"),
    readAt: timestamp("read_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userUnreadIdx: index("notifications_company_user_created_idx").on(table.companyId, table.userId, table.createdAt.desc()),
    unreadDedupeUq: uniqueIndex("notifications_unread_dedupe_uq")
      .on(table.companyId, table.userId, table.dedupeKey)
      .where(sql`${table.readAt} is null and ${table.dedupeKey} is not null`),
  }),
);
