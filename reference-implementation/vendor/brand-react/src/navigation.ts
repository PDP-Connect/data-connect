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
        href: "/sources",
        icon: "database",
        section: "data-sources",
        children: [
          { label: "Sync history", href: "/syncs" },
          { label: "Schedules", href: "/schedules" },
          { label: "Collectors on your devices", href: "/device-exporters" },
        ],
      },
      { label: "Explore", href: "/explore", icon: "compass" },
      {
        label: "Apps",
        href: "/grants",
        icon: "apps",
        section: "apps",
        children: [
          { label: "Connect an app", href: "/connect" },
          { label: "Activity", href: "/audit" },
          { label: "Webhooks", href: "/event-subscriptions" },
        ],
      },
      {
        label: "Settings",
        href: "/settings",
        icon: "settings",
        section: "settings",
        children: [
          { label: "Notifications", href: "/notifications" },
          { label: "Server checks", href: "/deployment" },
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

export const NAV_DESTINATIONS = [...NAV_ITEMS, SEARCH_DESTINATION];
