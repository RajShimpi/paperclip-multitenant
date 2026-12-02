import { hash as argon2Hash, verify as argon2Verify } from "@node-rs/argon2";
import { verifyPassword as verifyLegacyScrypt } from "better-auth/crypto";

/**
 * Password hashing for email/password accounts: argon2id with the OWASP
 * baseline parameters (19 MiB memory, 2 passes, 1 lane).
 *
 * Accounts created before this change hold better-auth's default scrypt hash
 * (`<salt>:<key>` hex). `verifyPasswordHash` still accepts those, and the
 * sign-in hook in `better-auth.ts` re-hashes them with argon2id after the next
 * successful sign-in (`needsPasswordRehash`).
 */

// `Algorithm` is a const enum in @node-rs/argon2's typings; 2 = Argon2id.
const ARGON2ID = 2;
export const ARGON2ID_OPTIONS = {
  algorithm: ARGON2ID,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
} as const;

const ARGON2ID_PREFIX = "$argon2id$";

export async function hashPasswordArgon2id(password: string): Promise<string> {
  return argon2Hash(password, ARGON2ID_OPTIONS as Parameters<typeof argon2Hash>[1]);
}

export async function verifyPasswordHash(input: { hash: string; password: string }): Promise<boolean> {
  const stored = input.hash;
  if (!stored) return false;
  if (stored.startsWith("$argon2")) {
    try {
      return await argon2Verify(stored, input.password);
    } catch {
      return false;
    }
  }
  try {
    return await verifyLegacyScrypt({ hash: stored, password: input.password });
  } catch {
    return false;
  }
}

/** True when a stored hash is not argon2id, or uses weaker parameters than ARGON2ID_OPTIONS. */
export function needsPasswordRehash(stored: string | null | undefined): boolean {
  if (!stored) return false;
  if (!stored.startsWith(ARGON2ID_PREFIX)) return true;
  const match = /\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(stored);
  if (!match) return true;
  const [memory, time] = [Number(match[1]), Number(match[2])];
  return memory < ARGON2ID_OPTIONS.memoryCost || time < ARGON2ID_OPTIONS.timeCost;
}
