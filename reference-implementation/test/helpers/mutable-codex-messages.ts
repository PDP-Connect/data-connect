// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { __setLocalCollectorProfilesDirectoryForTest } from "../../server/local-collector-profiles.ts";

/**
 * Serve the pinned collector profiles with codex `messages` declared `mutable_state`. The device write-order tests
 * overwrite one message again and again; the released profile declares messages append-only, so the server would keep
 * the first copy.
 */
export function serveMutableCodexMessages(): void {
  const directory = mkdtempSync(join(tmpdir(), "pdpp-collector-profiles-"));
  process.once("exit", () => rmSync(directory, { force: true, recursive: true }));
  cpSync(fileURLToPath(new URL("../../server/local-collector-profiles", import.meta.url)), directory, {
    recursive: true,
  });
  const profilePath = join(directory, "codex.json");
  const pinPath = join(directory, "codex.pin.json");
  const profile = JSON.parse(readFileSync(profilePath, "utf8")) as { streams: { name: string; semantics: string }[] };
  for (const stream of profile.streams) {
    if (stream.name === "messages") {
      stream.semantics = "mutable_state";
    }
  }
  const text = JSON.stringify(profile);
  writeFileSync(profilePath, text);
  const pin = JSON.parse(readFileSync(pinPath, "utf8")) as Record<string, unknown>;
  pin.profile_sha256 = `sha256:${createHash("sha256").update(text).digest("hex")}`;
  writeFileSync(pinPath, JSON.stringify(pin));
  __setLocalCollectorProfilesDirectoryForTest(directory);
}
