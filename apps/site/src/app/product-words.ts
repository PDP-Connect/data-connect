// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The words the site may use for things a person meets in the app. Page names come from the app's own menu
// (@pdpp/brand-react/navigation, the module the console's menu, trails and command palette read), so a page the
// app renames is renamed here too. This file is replaced by the app's shared word list, @pdpp/display/product-words,
// which exports the same two names; product-words.test.ts reads only these two, so the swap is one import line.

import { NAV_DESTINATIONS } from "@pdpp/brand-react/navigation";

const menu = new Map(NAV_DESTINATIONS.map((item) => [item.href, item.label]));

/** The app's menu label for a page, by its address; a page the app drops fails here, not silently. */
function label(href: string): string {
  const found = menu.get(href);
  if (!found) throw new Error(`the app's menu has no page at ${href}`);
  return found;
}

/** The nouns for the things themselves, in the shape the shared list has. */
export const productNouns = {
  app: { one: "app", other: "apps" },
  assistant: { one: "assistant", other: "assistants" },
  dataSource: { one: "data source", other: "data sources" },
} as const;

/**
 * The app's page names the site uses. The menu's first item reads "Home", but the page it opens is titled "Today"
 * (apps/console/src/app/(console)/page.tsx), and the site shows that page by its title; the shared list has no
 * entry for that title yet.
 */
export const productPageNames = {
  dataSources: label("/data-sources"),
  explore: label("/explore"),
  today: "Today",
} as const;
