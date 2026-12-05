// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ERROR_FILE = `${HERE}../data-sources/error.tsx`;
const POLLER_FILE = `${HERE}records-page-poller.tsx`;
const REFRESH_FILE = `${HERE}../components/use-visible-route-refresh.ts`;
const MARKER_FILE = `${HERE}last-known-read.ts`;

const READS_MARKER_HELPER_RE = /readLastRecordsReadAt/;
const IMPORTS_MARKER_RE = /from "\.\.\/sources\/last-known-read\.ts"/;
const QUIET_UPDATED_CAPTION_RE = /Updated (just now|\$\{|\d)/;
const SERVER_ONLY_IMPORT_RE = /^import[\s\S]*?from\s+["'][^"']*(owner-token|server-only|data-source|ref-client)/m;
const POLLER_STAMPS_FRESH_RE = /useEffect\(\(\) => \{\s*markRecordsReadFresh\(\);\s*\}, \[readAt\]\);/;
const GUARDED_REFRESH_RE = /try\s*\{\s*await Promise\.resolve\(router\.refresh\(\)\);\s*\}\s*catch/;
const MARKER_GUARDS_WINDOW_RE = /typeof window/;
const ANY_IMPORT_RE = /^import\s/m;

test("the boundary surfaces only a quiet relative-time caption from a client-cached marker, never a server read", async () => {
  const src = await readFile(ERROR_FILE, "utf8");
  // Reads the client-side marker…
  assert.match(src, READS_MARKER_HELPER_RE);
  assert.match(src, IMPORTS_MARKER_RE);
  // …and, when present, renders it as a quiet "Updated …" caption, never
  // failure-framed copy.
  assert.match(src, QUIET_UPDATED_CAPTION_RE);
  // Self-contained: no server-only module is *imported* into the boundary.
  // (The doc comment may name `server-only` to explain why it is avoided; we
  // scan import statements, not prose.)
  assert.doesNotMatch(src, SERVER_ONLY_IMPORT_RE);
});

test("the poller stamps the last-good read time and guards the soft revalidation", async () => {
  const src = await readFile(POLLER_FILE, "utf8");
  assert.match(src, POLLER_STAMPS_FRESH_RE);
  // Both pollers delegate to the same guarded refresh.
  const refresh = await readFile(REFRESH_FILE, "utf8");
  assert.match(refresh, GUARDED_REFRESH_RE);
});

test("the last-known marker module stays pure and SSR-safe", async () => {
  const src = await readFile(MARKER_FILE, "utf8");
  // Guards `window`/`sessionStorage` so it can be called from SSR/node without
  // throwing, and pulls in no React or server-only dependency.
  assert.match(src, MARKER_GUARDS_WINDOW_RE);
  // No imports at all — the marker is dependency-free. (Prose may mention
  // `server-only`; we scan import statements only.)
  assert.doesNotMatch(src, ANY_IMPORT_RE);
});
