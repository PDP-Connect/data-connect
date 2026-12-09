// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { humanizeFieldLabel } from "../record/field-label.ts";

/** The product's names for things, shared by the app and its site. */
export const productNouns = {
  app: { one: "app", other: "apps" },
  assistant: { one: "assistant", other: "assistants" },
  dataSource: { one: "data source", other: "data sources" },
} as const;

/** The labels a person sees in the app's menu and page headings. */
export const productPageNames = {
  activity: "Activity",
  addDataSource: `Add a ${productNouns.dataSource.one}`,
  apps: humanizeFieldLabel(productNouns.app.other),
  connectAnApp: `Connect an ${productNouns.app.one}`,
  dataSources: humanizeFieldLabel(productNouns.dataSource.other),
  explore: "Explore",
  home: "Home",
  notifications: "Notifications",
  schedules: "Schedules",
  search: "Search",
  settings: "Settings",
  setup: "Set up DataConnect",
  syncHistory: "Sync history",
  today: "Today",
} as const;
