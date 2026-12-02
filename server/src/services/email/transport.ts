import { randomUUID } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Transporter } from "nodemailer";
import { resolvePaperclipInstanceRoot } from "../../home-paths.js";
import { logger } from "../../middleware/logger.js";

/**
 * Transactional email (account verification, password reset, invites).
 *
 * Transport selection (`PAPERCLIP_EMAIL_TRANSPORT`):
 * - `smtp`: nodemailer with `PAPERCLIP_SMTP_URL` (e.g. `smtps://user:pass@host:465`).
 * - `outbox`: writes each message as a JSON file (mode 0600) to
 *   `<instance>/email-outbox/`, so a local install can follow links without a mail server.
 * - `none`: no email. Flows that need email report that it is not configured.
 *
 * Default: `smtp` when `PAPERCLIP_SMTP_URL` is set, otherwise `none`.
 *
 * Messages carry single-use links. Logging records only the template kind and
 * the recipient's domain, never the address, link or token.
 */

export const EMAIL_TRANSPORT_KINDS = ["smtp", "outbox", "none"] as const;
export type EmailTransportKind = (typeof EMAIL_TRANSPORT_KINDS)[number];

export type EmailMessage = {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /** Template kind for logs and the outbox file name, e.g. "verify_email". */
  kind: string;
};

export interface EmailTransport {
  readonly kind: EmailTransportKind;
  readonly configured: boolean;
  send(message: EmailMessage): Promise<void>;
}

export class EmailNotConfiguredError extends Error {
  constructor() {
    super("Email delivery is not configured (set PAPERCLIP_SMTP_URL or PAPERCLIP_EMAIL_TRANSPORT=outbox)");
    this.name = "EmailNotConfiguredError";
  }
}

function recipientDomain(address: string): string {
  const at = address.lastIndexOf("@");
  return at >= 0 ? address.slice(at + 1).toLowerCase() : "unknown";
}

export function resolveEmailTransportKind(env: NodeJS.ProcessEnv = process.env): EmailTransportKind {
  const raw = env.PAPERCLIP_EMAIL_TRANSPORT?.trim().toLowerCase();
  if (raw) {
    if ((EMAIL_TRANSPORT_KINDS as readonly string[]).includes(raw)) return raw as EmailTransportKind;
    throw new Error(`PAPERCLIP_EMAIL_TRANSPORT must be one of ${EMAIL_TRANSPORT_KINDS.join(", ")}`);
  }
  return env.PAPERCLIP_SMTP_URL?.trim() ? "smtp" : "none";
}

function emailFrom(env: NodeJS.ProcessEnv): string {
  return env.PAPERCLIP_EMAIL_FROM?.trim() || "Paperclip <no-reply@localhost>";
}

class SmtpTransport implements EmailTransport {
  readonly kind = "smtp" as const;
  readonly configured = true;
  // nodemailer is loaded on first send, so importing this module (from auth
  // config and the route table) stays cheap.
  private transporter: Promise<Transporter> | null = null;
  constructor(private readonly url: string, private readonly from: string) {}
  private getTransporter(): Promise<Transporter> {
    this.transporter ??= import("nodemailer").then((module) => module.default.createTransport(this.url));
    return this.transporter;
  }
  async send(message: EmailMessage): Promise<void> {
    const transporter = await this.getTransporter();
    await transporter.sendMail({
      from: this.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      ...(message.html ? { html: message.html } : {}),
    });
    logger.info({ emailKind: message.kind, recipientDomain: recipientDomain(message.to) }, "email sent");
  }
}

export class OutboxTransport implements EmailTransport {
  readonly kind = "outbox" as const;
  readonly configured = true;
  constructor(private readonly dir: string, private readonly from: string) {}
  async send(message: EmailMessage): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const safeKind = message.kind.replace(/[^a-z0-9_-]/gi, "_");
    const file = path.join(this.dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${safeKind}-${randomUUID().slice(0, 8)}.json`);
    await writeFile(file, JSON.stringify({ from: this.from, ...message }, null, 2), { mode: 0o600 });
    await chmod(file, 0o600);
    logger.info({ emailKind: message.kind, recipientDomain: recipientDomain(message.to) }, "email written to local outbox");
  }
}

class DisabledTransport implements EmailTransport {
  readonly kind = "none" as const;
  readonly configured = false;
  async send(message: EmailMessage): Promise<void> {
    logger.warn({ emailKind: message.kind }, "email not sent: no email transport configured");
    throw new EmailNotConfiguredError();
  }
}

let cached: EmailTransport | null = null;

export function createEmailTransport(env: NodeJS.ProcessEnv = process.env): EmailTransport {
  const kind = resolveEmailTransportKind(env);
  const from = emailFrom(env);
  if (kind === "smtp") {
    const url = env.PAPERCLIP_SMTP_URL?.trim();
    if (!url) throw new Error("PAPERCLIP_EMAIL_TRANSPORT=smtp requires PAPERCLIP_SMTP_URL");
    return new SmtpTransport(url, from);
  }
  if (kind === "outbox") {
    const dir = env.PAPERCLIP_EMAIL_OUTBOX_DIR?.trim() || path.join(resolvePaperclipInstanceRoot(), "email-outbox");
    return new OutboxTransport(dir, from);
  }
  return new DisabledTransport();
}

/** Process-wide transport, created from the environment on first use. */
export function getEmailTransport(): EmailTransport {
  cached ??= createEmailTransport();
  return cached;
}

/** Test hook. */
export function setEmailTransportForTests(transport: EmailTransport | null): void {
  cached = transport;
}
