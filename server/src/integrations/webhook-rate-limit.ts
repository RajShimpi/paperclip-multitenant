/**
 * In-process limits for the public integration webhook (no sign-in protects it).
 *
 * - Requests: at most `perMinute` per integration and client IP per minute. Over that, 429;
 *   providers retry later.
 * - Audit rows for rejected deliveries: at most `auditPerMinute` per integration and reason
 *   per minute, so forged traffic cannot flood the audit log.
 *
 * Both are fixed one-minute windows with a bounded number of keys. They are per process:
 * with several replicas the limit is per replica, and a reverse-proxy limit is the main defense.
 */
export function createWindowLimiter(options: { limit: number; windowMs?: number; maxKeys?: number; now?: () => number }) {
  const windowMs = options.windowMs ?? 60_000;
  const maxKeys = options.maxKeys ?? 10_000;
  const now = options.now ?? Date.now;
  const windows = new Map<string, { start: number; count: number }>();
  return function allow(key: string): boolean {
    const at = now();
    const current = windows.get(key);
    if (!current || at - current.start >= windowMs) {
      if (!current && windows.size >= maxKeys) {
        for (const [entryKey, entry] of windows) if (at - entry.start >= windowMs) windows.delete(entryKey);
        if (windows.size >= maxKeys) return false;
      }
      windows.set(key, { start: at, count: 1 });
      return true;
    }
    current.count += 1;
    return current.count <= options.limit;
  };
}
