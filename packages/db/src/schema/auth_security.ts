import { sql } from "drizzle-orm";
import { boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { companies } from "./companies.js";

/**
 * Failed-login and invite-attempt throttle, shared by every server instance.
 * `key_hash` is an HMAC of `<kind>:<normalized email or IP>`, so neither the
 * address nor the IP is stored in clear and the table cannot be used to tell
 * which accounts exist. Instance-wide: these attempts happen before any company
 * is known.
 */
export const authLoginThrottle = pgTable(
  "auth_login_throttle",
  {
    keyHash: text("key_hash").primaryKey(),
    kind: text("kind").notNull(),
    failedCount: integer("failed_count").notNull().default(0),
    windowStartedAt: timestamp("window_started_at", { withTimezone: true }).notNull().defaultNow(),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    lockoutCount: integer("lockout_count").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    kindCheck: check("auth_login_throttle_kind_check", sql`${table.kind} in ('login_email', 'login_ip', 'invite_ip')`),
    updatedIdx: index("auth_login_throttle_updated_idx").on(table.updatedAt),
  }),
);

/** TOTP secrets and backup codes for better-auth's `twoFactor` plugin. Values are encrypted by better-auth. */
export const authTwoFactors = pgTable(
  "two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
    verified: boolean("verified").default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
  },
  (table) => ({
    userIdx: index("two_factor_user_idx").on(table.userId),
    secretIdx: index("two_factor_secret_idx").on(table.secret),
  }),
);

/**
 * OIDC identity providers per company. This is a schema stub for SSO: nothing
 * reads it yet. The client secret is held in `company_secrets` and referenced by ID.
 */
export const authIdentityProviders = pgTable(
  "auth_identity_providers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    kind: text("kind").notNull().default("oidc"),
    issuer: text("issuer").notNull(),
    clientId: text("client_id").notNull(),
    clientSecretId: uuid("client_secret_id"),
    enabled: boolean("enabled").notNull().default(false),
    createdByUserId: text("created_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    kindCheck: check("auth_identity_providers_kind_check", sql`${table.kind} in ('oidc')`),
    companyIssuerUq: uniqueIndex("auth_identity_providers_company_issuer_uq").on(table.companyId, table.issuer),
  }),
);
