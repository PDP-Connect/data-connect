// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface NavItem {
  /** Real route href (pinned by redirects/tests). */
  href: string;
  /** Display label (design vocabulary where it maps). */
  label: string;
  icon?: "home" | "database" | "compass" | "apps" | "settings" | "chat";
  section?: NavSection;
  children?: NavItem[];
  labelBefore?: string;
}

export type NavSection = "data-sources" | "apps" | "settings";

export interface NavGroup {
  /** Group heading; null for the ungrouped orientation items. */
  heading: string | null;
  items: NavItem[];
}

/**
 * Pages for someone who runs the server (Tokens, Collectors, Webhooks, Server checks, sign-in apps)
 * are not in the menu: Settings > For developers lists them. They belong to the Settings section.
 */
export const DEVELOPER_PAGE_PREFIXES = ["/server-checks", "/device-exporters", "/webhooks"] as const;

export function isDeveloperPagePath(path: string): boolean {
  // Already-issued links may still be visible briefly before their redirect settles.
  return [...DEVELOPER_PAGE_PREFIXES, "/deployment", "/event-subscriptions"].some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

/**
 * Edit this array to change the menu. The flat list and rendered links derive
 * from it.
 */
export const NAV_GROUPS: NavGroup[] = [
  {
    heading: null,
    items: [
      { label: "Home", href: "/", icon: "home" },
      {
        label: "Data sources",
        href: "/data-sources",
        icon: "database",
        section: "data-sources",
        children: [
          { label: "Sync history", href: "/sync-history" },
          { label: "Schedules", href: "/schedules" },
        ],
      },
      { label: "Explore", href: "/explore", icon: "compass" },
      {
        label: "Apps",
        href: "/apps",
        icon: "apps",
        section: "apps",
        children: [
          { label: "Connect an app", href: "/connect-an-app" },
          { label: "Activity", href: "/activity" },
        ],
      },
      {
        label: "Settings",
        href: "/settings",
        icon: "settings",
        section: "settings",
        children: [
          { label: "Notifications", href: "/notifications" },
        ],
      },
    ],
  },
];

function flattenNavItems(items: NavItem[]): NavItem[] {
  return items.flatMap((item) => [item, ...flattenNavItems(item.children ?? [])]);
}

/** Flat list of every menu item, including section children. */
export const NAV_ITEMS: NavItem[] = NAV_GROUPS.flatMap((group) => flattenNavItems(group.items));

/** Search is reached through the menu's search control. */
export const SEARCH_DESTINATION = { href: "/search", label: "Search" };

/**
 * Pages that are not in the menu but still have a place in a trail: Settings > For developers and
 * the pages it lists. Trails and the command palette find them here.
 */
export const DEVELOPER_DESTINATIONS: NavItem[] = [
  { label: "For developers", href: "/settings/for-developers" },
  { label: "Server checks", href: "/server-checks" },
  { label: "Collectors on your devices", href: "/device-exporters" },
  { label: "Webhooks", href: "/webhooks" },
];

export const NAV_DESTINATIONS = [...NAV_ITEMS, ...DEVELOPER_DESTINATIONS, SEARCH_DESTINATION];
