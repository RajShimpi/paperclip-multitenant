import type { EmailMessage } from "./transport.js";

/** Plain-text account emails. Links are single-use and expire; the body says so. */

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);
}

function linkEmail(input: { to: string; kind: string; subject: string; intro: string; url: string; expiry: string; ignore: string }): EmailMessage {
  const text = `${input.intro}\n\n${input.url}\n\nThis link expires ${input.expiry} and works once.\n${input.ignore}\n`;
  const html = `<p>${escapeHtml(input.intro)}</p><p><a href="${escapeHtml(input.url)}">${escapeHtml(input.url)}</a></p>`
    + `<p>This link expires ${escapeHtml(input.expiry)} and works once.<br/>${escapeHtml(input.ignore)}</p>`;
  return { to: input.to, kind: input.kind, subject: input.subject, text, html };
}

export function verifyEmailMessage(to: string, url: string): EmailMessage {
  return linkEmail({
    to,
    kind: "verify_email",
    subject: "Verify your Paperclip email address",
    intro: "Confirm your email address to finish setting up your Paperclip account:",
    url,
    expiry: "in 1 hour",
    ignore: "If you did not create this account, you can ignore this email.",
  });
}

export function resetPasswordMessage(to: string, url: string): EmailMessage {
  return linkEmail({
    to,
    kind: "reset_password",
    subject: "Reset your Paperclip password",
    intro: "Someone asked to reset the password for your Paperclip account. Use this link to choose a new one:",
    url,
    expiry: "in 30 minutes",
    ignore: "If you did not ask for this, ignore this email; your password stays the same.",
  });
}

export function inviteMessage(input: { to: string; url: string; companyName: string | null; inviterName: string | null; expiresAt: Date }): EmailMessage {
  const company = input.companyName ?? "a Paperclip workspace";
  const who = input.inviterName ? `${input.inviterName} invited you` : "You have been invited";
  return linkEmail({
    to: input.to,
    kind: "invite",
    subject: `You're invited to ${company} on Paperclip`,
    intro: `${who} to join ${company} on Paperclip. Accept with this address (${input.to}):`,
    url: input.url,
    expiry: `on ${input.expiresAt.toUTCString()}`,
    ignore: "If you were not expecting this, you can ignore this email.",
  });
}
