// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PDPP_REFERENCE_REVISION_HEADER = "PDPP-Reference-Revision";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_JSON_PATH = resolve(SERVER_DIR, "..", "package.json");
const REPO_ROOT = resolve(SERVER_DIR, "..", "..");

function readPackageVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "unknown";
  } catch {
    return "unknown";
  }
}

// Git describes the source already loaded into this process. Keep that
// snapshot for later servers; explicit per-server revisions remain dynamic.
let cachedGitRevision: string | undefined;

function gitOutput(args: string[]): string | null {
  try {
    return execFileSync("git", args, {
      cwd: REPO_ROOT,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 500,
    }).trim();
  } catch {
    return null;
  }
}

function readGitRevision(): string {
  if (cachedGitRevision !== undefined) {
    return cachedGitRevision;
  }

  const sha = gitOutput(["rev-parse", "--short=12", "HEAD"]);
  if (!sha) {
    return "unknown";
  }

  const status = gitOutput(["status", "--porcelain"]);
  if (status === null) {
    // Preserve the best available value without caching a failed status read.
    return sha;
  }

  cachedGitRevision = `${sha}${status ? ".dirty" : ""}`;
  return cachedGitRevision;
}

function normalizeHeaderValue(value: unknown): string {
  return String(value)
    .trim()
    .replace(/[^\t\x20-\x7e]/g, "")
    .replace(/\s+/g, "-");
}

export function resolveReferenceRevision(opts: { referenceRevision?: string } = {}): string {
  const explicit = opts.referenceRevision || process.env.PDPP_REFERENCE_REVISION;
  if (typeof explicit === "string" && explicit.trim()) {
    const normalized = normalizeHeaderValue(explicit);
    if (normalized) {
      return normalized;
    }
  }

  // The suite runner computes this once per shard and passes it to isolated
  // test-file processes. Production ignores this test-only snapshot.
  if (process.env.NODE_TEST_CONTEXT !== undefined) {
    const testRevision = process.env.PDPP_TEST_REFERENCE_REVISION;
    if (typeof testRevision === "string" && testRevision.trim()) {
      const normalized = normalizeHeaderValue(testRevision);
      if (normalized) {
        return normalized;
      }
    }
  }

  const packageVersion = readPackageVersion();
  const gitRevision = readGitRevision();
  return `pdpp-reference@${packageVersion}+${gitRevision}`;
}

export function setReferenceRevisionHeader(
  res: { setHeader: (name: string, value: string) => void },
  referenceRevision: string
): void {
  res.setHeader(PDPP_REFERENCE_REVISION_HEADER, referenceRevision);
}
