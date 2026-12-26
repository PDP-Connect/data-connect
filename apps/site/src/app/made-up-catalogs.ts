// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Catalogs the tests make up, to ask what the opening shows when a catalog offers this and not that. Not read by the page.

import { type Catalog, readCatalog } from "./catalog.ts";

/** A catalog in which exactly these connectors are offered (supported) and nothing else is listed. */
export const catalogOffering = (keys: readonly string[], generatedAt = "2026-01-01T00:00:00.000Z"): Catalog =>
  readCatalog({ connectors: keys.map((key) => ({ key, name: key, setup: "account", tier: "supported" })), generated_at: generatedAt, source_commit: "made-up" });

/** The nine services the practice person's account has, which the six opening cards draw on. The coming catalog offers these and more (the pinned one offers fifteen); tests use this list as a made-up catalog of exactly nine. */
export const NINE: readonly string[] = ["amazon", "apple_contacts", "chatgpt", "gmail", "groupme", "jellyfin", "reddit", "steam", "ynab"];

/** A catalog that offers `offered` and lists `development` as in development (a tier the app does not offer yet): every one of them is on the wall, one tier or the other. */
export const catalogShowing = (offered: readonly string[], development: readonly string[], generatedAt = "2026-01-01T00:00:00.000Z"): Catalog =>
  readCatalog({
    connectors: [...offered.map((key) => ({ key, name: key, setup: "account", tier: "supported" })), ...development.map((key) => ({ key, name: key, setup: "account", tier: "development" }))],
    generated_at: generatedAt,
    source_commit: "made-up",
  });
