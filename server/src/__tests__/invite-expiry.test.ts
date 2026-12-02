import { afterEach, describe, expect, it } from "vitest";
import { companyInviteExpiresAt } from "../routes/access.js";

describe("companyInviteExpiresAt", () => {
  const saved = process.env.PAPERCLIP_INVITE_TTL_HOURS;
  afterEach(() => {
    if (saved === undefined) delete process.env.PAPERCLIP_INVITE_TTL_HOURS;
    else process.env.PAPERCLIP_INVITE_TTL_HOURS = saved;
  });

  it("sets invite expiration to 7 days after invite creation time by default", () => {
    delete process.env.PAPERCLIP_INVITE_TTL_HOURS;
    const createdAtMs = Date.parse("2026-03-06T00:00:00.000Z");
    expect(companyInviteExpiresAt(createdAtMs).toISOString()).toBe("2026-03-13T00:00:00.000Z");
  });

  it("honours PAPERCLIP_INVITE_TTL_HOURS and rejects nonsense", () => {
    const createdAtMs = Date.parse("2026-03-06T00:00:00.000Z");
    process.env.PAPERCLIP_INVITE_TTL_HOURS = "72";
    expect(companyInviteExpiresAt(createdAtMs).toISOString()).toBe("2026-03-09T00:00:00.000Z");
    process.env.PAPERCLIP_INVITE_TTL_HOURS = "-1";
    expect(() => companyInviteExpiresAt(createdAtMs)).toThrow();
  });
});
