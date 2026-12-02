import { createHmac } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

/**
 * Failed sign-in throttle and lockout, stored in `auth_login_throttle` so every
 * server instance shares it (the in-memory limiter is per process).
 *
 * Two counters per attempt:
 * - `login_email`: 5 failures within 15 minutes lock that email for 15 minutes,
 *   doubling on each repeat lockout, up to 24 hours.
 * - `login_ip`: 50 failures within 15 minutes lock that IP for 15 minutes.
 *
 * Keys are HMACs of the email or IP, so the table holds neither, and a locked
 * address looks the same whether or not an account exists.
 */

export type ThrottleKind = "login_email" | "login_ip" | "invite_ip";

export type ThrottlePolicy = {
  maxFailures: number;
  windowMs: number;
  baseLockMs: number;
  maxLockMs: number;
};

export const LOGIN_THROTTLE_POLICIES: Record<ThrottleKind, ThrottlePolicy> = {
  login_email: { maxFailures: 5, windowMs: 15 * 60_000, baseLockMs: 15 * 60_000, maxLockMs: 24 * 60 * 60_000 },
  login_ip: { maxFailures: 50, windowMs: 15 * 60_000, baseLockMs: 15 * 60_000, maxLockMs: 60 * 60_000 },
  invite_ip: { maxFailures: 20, windowMs: 60_000, baseLockMs: 5 * 60_000, maxLockMs: 60 * 60_000 },
};

export type ThrottleSubject = { kind: ThrottleKind; value: string };

function rows<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows?: T[] }).rows ?? []) as T[];
}

export function normalizeThrottleValue(kind: ThrottleKind, value: string): string {
  return kind === "login_email" ? value.trim().toLowerCase() : value.trim();
}

export function throttleKeyHash(secret: string, subject: ThrottleSubject): string {
  return createHmac("sha256", secret)
    .update(`${subject.kind}:${normalizeThrottleValue(subject.kind, subject.value)}`)
    .digest("hex");
}

export function lockDurationMs(policy: ThrottlePolicy, lockoutCount: number): number {
  const factor = 2 ** Math.max(0, lockoutCount - 1);
  return Math.min(policy.maxLockMs, policy.baseLockMs * factor);
}

export function loginThrottle(db: Db, secret: string) {
  const subjects = (list: ThrottleSubject[]) =>
    list.filter((subject) => subject.value && subject.value.trim().length > 0);

  /** The latest `locked_until` among the subjects, or null when none is locked. */
  async function lockedUntil(list: ThrottleSubject[]): Promise<Date | null> {
    const keys = subjects(list).map((subject) => throttleKeyHash(secret, subject));
    if (keys.length === 0) return null;
    const result = rows<{ locked_until: Date | string | null }>(await db.execute(sql`
      select max(locked_until) as locked_until from auth_login_throttle
      where key_hash in (${sql.join(keys.map((key) => sql`${key}`), sql`, `)}) and locked_until > now()`));
    const value = result[0]?.locked_until;
    return value ? new Date(value) : null;
  }

  /** Count one failure per subject. Returns the subjects that just became locked. */
  async function recordFailure(list: ThrottleSubject[]): Promise<ThrottleSubject[]> {
    const newlyLocked: ThrottleSubject[] = [];
    for (const subject of subjects(list)) {
      const policy = LOGIN_THROTTLE_POLICIES[subject.kind];
      const keyHash = throttleKeyHash(secret, subject);
      const windowSeconds = Math.ceil(policy.windowMs / 1000);
      const [row] = rows<{ failed_count: number; lockout_count: number }>(await db.execute(sql`
        insert into auth_login_throttle (key_hash, kind, failed_count, window_started_at, updated_at)
        values (${keyHash}, ${subject.kind}, 1, now(), now())
        on conflict (key_hash) do update set
          failed_count = case
            when auth_login_throttle.window_started_at < now() - make_interval(secs => ${windowSeconds}) then 1
            else auth_login_throttle.failed_count + 1 end,
          window_started_at = case
            when auth_login_throttle.window_started_at < now() - make_interval(secs => ${windowSeconds}) then now()
            else auth_login_throttle.window_started_at end,
          updated_at = now()
        returning failed_count, lockout_count`));
      if (row && row.failed_count >= policy.maxFailures) {
        const nextLockouts = row.lockout_count + 1;
        const lockSeconds = Math.ceil(lockDurationMs(policy, nextLockouts) / 1000);
        await db.execute(sql`
          update auth_login_throttle set
            locked_until = now() + make_interval(secs => ${lockSeconds}),
            lockout_count = ${nextLockouts},
            failed_count = 0,
            window_started_at = now(),
            updated_at = now()
          where key_hash = ${keyHash}`);
        newlyLocked.push(subject);
      }
    }
    if (Math.random() < 0.02) void pruneStale().catch(() => {});
    return newlyLocked;
  }

  /** A successful sign-in clears that email's counter. The IP counter keeps its window. */
  async function recordSuccess(email: string): Promise<void> {
    if (!email) return;
    const keyHash = throttleKeyHash(secret, { kind: "login_email", value: email });
    await db.execute(sql`delete from auth_login_throttle where key_hash = ${keyHash} and (locked_until is null or locked_until <= now())`);
  }

  /** Bounded cleanup of idle rows, run opportunistically from recordFailure (no timer). */
  async function pruneStale(): Promise<void> {
    await db.execute(sql`
      delete from auth_login_throttle where key_hash in (
        select key_hash from auth_login_throttle
        where updated_at < now() - interval '2 days' and (locked_until is null or locked_until < now())
        limit 500)`);
  }

  return { lockedUntil, recordFailure, recordSuccess, pruneStale };
}

export type LoginThrottle = ReturnType<typeof loginThrottle>;
