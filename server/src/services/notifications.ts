import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { notifications } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

/**
 * Personal notices (table `notifications`). Writers call `notifyUser`, which never
 * throws: a failed notice must not fail the action that caused it. A `dedupeKey`
 * keeps a repeating condition to one unread notice per person.
 */

export const NOTIFICATION_KINDS = [
  "gitlab_reconnect",
  "agent_paused",
  "spend_limit_reached",
  "invite_accepted",
  "integration_failed",
] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export type NotifyInput = {
  companyId: string;
  userId: string;
  kind: NotificationKind;
  title: string;
  body?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  actionUrl?: string | null;
  dedupeKey?: string | null;
};

export async function notifyUser(db: Db, input: NotifyInput): Promise<void> {
  try {
    await db.insert(notifications).values({
      companyId: input.companyId,
      userId: input.userId,
      kind: input.kind,
      title: input.title.slice(0, 300),
      body: input.body?.slice(0, 2000) ?? null,
      resourceType: input.resourceType ?? null,
      resourceId: input.resourceId ?? null,
      actionUrl: input.actionUrl ?? null,
      dedupeKey: input.dedupeKey ?? null,
    }).onConflictDoNothing();
  } catch (error) {
    logger.warn({ err: error instanceof Error ? error.message : String(error), kind: input.kind }, "notification not recorded");
  }
}

export async function listUserNotifications(db: Pick<Db, "select">, input: { companyId: string; userId: string; limit?: number }) {
  const rows = await db.select().from(notifications)
    .where(and(eq(notifications.companyId, input.companyId), eq(notifications.userId, input.userId)))
    .orderBy(sql`${notifications.readAt} is not null`, desc(notifications.createdAt))
    .limit(Math.min(Math.max(input.limit ?? 50, 1), 200));
  const [unread] = await db.select({ count: sql<number>`count(*)::int` }).from(notifications)
    .where(and(eq(notifications.companyId, input.companyId), eq(notifications.userId, input.userId), isNull(notifications.readAt)));
  return {
    notifications: rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      title: row.title,
      body: row.body,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      actionUrl: row.actionUrl,
      readAt: row.readAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    })),
    unreadCount: unread?.count ?? 0,
  };
}

export async function markNotificationsRead(db: Db, input: { companyId: string; userId: string; id?: string }): Promise<number> {
  const updated = await db.update(notifications).set({ readAt: new Date() }).where(and(
    eq(notifications.companyId, input.companyId),
    eq(notifications.userId, input.userId),
    isNull(notifications.readAt),
    ...(input.id ? [eq(notifications.id, input.id)] : []),
  )).returning({ id: notifications.id });
  return updated.length;
}
