// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Catalogs the tests make up, to ask what the opening shows when a catalog offers this and not that. Not read by the page.

import { type Catalog, readCatalog } from "./catalog.ts";

/** A catalog in which exactly these connectors are offered (supported) and nothing else is listed. */
export const catalogOffering = (keys: readonly string[], generatedAt = "2026-01-01T00:00:00.000Z"): Catalog =>
  readCatalog({ connectors: keys.map((key) => ({ key, name: key, tier: "supported" })), generated_at: generatedAt, source_commit: "made-up" });

/** The nine services the practice person's account has: the coming catalog offers exactly these. */
export const NINE: readonly string[] = ["amazon", "apple_contacts", "chatgpt", "gmail", "groupme", "jellyfin", "reddit", "steam", "ynab"];
