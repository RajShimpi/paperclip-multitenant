import type { ComponentType } from "react";
import { Bell, CircleCheck, FolderOpen, GitBranch, LockKeyhole, Users, type LucideIcon } from "lucide-react";

type NavItemProps = {
  to: string;
  label: string;
  icon: LucideIcon;
  badge?: number;
  badgeLabel?: string;
};

/**
 * Navigation for people with a project-scoped role (manager, member, viewer): their
 * projects, agents, tasks, GitLab token and notifications, nothing else
 * (docs/MULTITENANT_PLAN.md §9). The lists behind these links are already limited
 * to their projects by the server. Hiding the other links keeps the app uncluttered;
 * it is not the access control.
 */
export function ScopedMemberNav({
  NavItem,
  className,
  groupClassName,
  hasUnreadNotifications,
}: {
  NavItem: ComponentType<NavItemProps>;
  className?: string;
  groupClassName?: string;
  hasUnreadNotifications: boolean;
}) {
  return (
    <nav aria-label="Your work" className={className}>
      <div className={groupClassName}>
        <NavItem to="/projects" label="My projects" icon={FolderOpen} />
        <NavItem to="/agents" label="My agents" icon={Users} />
        <NavItem to="/issues" label="My tasks" icon={CircleCheck} />
        <NavItem to="/company/settings/security/gitlab" label="My GitLab" icon={GitBranch} />
        <NavItem
          to="/notifications"
          label="Notifications"
          icon={Bell}
          badge={hasUnreadNotifications ? 1 : 0}
          badgeLabel="unread notifications"
        />
        <NavItem to="/company/settings/security/account" label="Account security" icon={LockKeyhole} />
      </div>
    </nav>
  );
}
