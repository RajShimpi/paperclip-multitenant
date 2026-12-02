// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { ScopedMemberNav } from "./ScopedMemberNav";

function NavItem({ to, label, badge }: { to: string; label: string; badge?: number }) {
  return <a href={to} data-badge={badge ?? 0}>{label}</a>;
}

describe("ScopedMemberNav", () => {
  let root: Root | null = null;
  let container: HTMLDivElement;

  afterEach(() => {
    flushSync(() => root?.unmount());
    container?.remove();
    root = null;
  });

  function render(hasUnreadNotifications: boolean) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root!.render(<ScopedMemberNav NavItem={NavItem} hasUnreadNotifications={hasUnreadNotifications} />));
  }

  it("shows only the person's own work, not company administration", () => {
    render(false);
    const labels = [...container.querySelectorAll("a")].map((link) => link.textContent);
    expect(labels).toEqual(["My projects", "My agents", "My tasks", "My GitLab", "Notifications", "Account security"]);
    expect(container.textContent).not.toMatch(/Members|Invites|Audit|Costs|Settings/);
  });

  it("flags unread notifications", () => {
    render(true);
    const notifications = [...container.querySelectorAll("a")].find((link) => link.textContent === "Notifications");
    expect(notifications?.getAttribute("data-badge")).toBe("1");
  });
});
