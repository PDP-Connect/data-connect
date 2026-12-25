// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { productPageNames } from "@pdpp/display/product-words";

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
 * Pages for someone who runs the server (Tokens, Collectors, Webhooks, Troubleshooting, sign-in apps)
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
      { label: productPageNames.home, href: "/", icon: "home" },
      {
        label: productPageNames.dataSources,
        href: "/data-sources",
        icon: "database",
        section: "data-sources",
        children: [
          { label: productPageNames.syncHistory, href: "/sync-history" },
          { label: productPageNames.schedules, href: "/schedules" },
        ],
      },
      { label: productPageNames.explore, href: "/explore", icon: "compass" },
      {
        label: productPageNames.apps,
        href: "/apps",
        icon: "apps",
        section: "apps",
        children: [
          { label: productPageNames.connectAnApp, href: "/connect-an-app" },
          { label: productPageNames.activity, href: "/activity" },
        ],
      },
      {
        label: productPageNames.settings,
        href: "/settings",
        icon: "settings",
        section: "settings",
        children: [
          { label: productPageNames.notifications, href: "/notifications" },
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
export const SEARCH_DESTINATION = { href: "/search", label: productPageNames.search };

/**
 * Pages that are not in the menu but still have a place in a trail: Settings > For developers, the
 * pages it lists, and Troubleshooting. Trails and the command palette find them here.
 */
export const DEVELOPER_DESTINATIONS: NavItem[] = [
  { label: "For developers", href: "/settings/for-developers" },
  { label: "Troubleshooting", href: "/settings/troubleshooting" },
  { label: "Collectors on your devices", href: "/device-exporters" },
  { label: "Webhooks", href: "/webhooks" },
];

export const NAV_DESTINATIONS = [...NAV_ITEMS, ...DEVELOPER_DESTINATIONS, SEARCH_DESTINATION];
