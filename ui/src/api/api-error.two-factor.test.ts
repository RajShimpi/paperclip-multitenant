// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { apiErrorFromResponse, TWO_FACTOR_SETUP_PATH } from "./api-error";

function response(status: number) {
  return { status, headers: new Headers() } as Response;
}

describe("two-factor setup redirect", () => {
  const assign = vi.fn();
  const originalLocation = window.location;

  function stubLocation(pathname: string) {
    Object.defineProperty(window, "location", { configurable: true, value: { ...originalLocation, pathname, assign } });
  }

  afterEach(() => {
    assign.mockReset();
    Object.defineProperty(window, "location", { configurable: true, value: originalLocation });
  });

  it("sends owners and admins without 2FA to the setup page", () => {
    stubLocation("/PAP/dashboard");
    const error = apiErrorFromResponse(response(403), { error: "Two-factor authentication required", code: "two_factor_required" });
    expect(assign).toHaveBeenCalledWith(TWO_FACTOR_SETUP_PATH);
    expect(error.status).toBe(403);
  });

  it("does not loop when already on the setup page", () => {
    stubLocation(TWO_FACTOR_SETUP_PATH);
    apiErrorFromResponse(response(403), { code: "two_factor_required" });
    expect(assign).not.toHaveBeenCalled();
  });

  it("ignores other 403s", () => {
    stubLocation("/PAP/dashboard");
    apiErrorFromResponse(response(403), { error: "Forbidden" });
    apiErrorFromResponse(response(401), { code: "two_factor_required" });
    expect(assign).not.toHaveBeenCalled();
  });
});
