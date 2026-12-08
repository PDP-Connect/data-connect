// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const RULE_DIR = "apps/console/src/app/scan-rules";
const GRAMMAR = readFileSync(join(ROOT, "apps/console/GRAMMAR.md"), "utf8");
const SKIP_DIRECTORIES = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "__fixtures__",
  "fixtures",
  "test-results",
  "playwright-report",
  "target",
  "generated",
]);
const TEXT = /\.(?:mdx?|txt|[cm]?[jt]sx?|css|scss|html?)$/iu;
const SENSITIVE_NAME =
  /(?:^|[./_-])(?:auth|authorization|oauth|credential[s]?|key[s]?|login|passwd|password[s]?|pem|pkcs|secret[s]?|session[s]?|signing|token[s]?)(?=$|[./_-])/iu;

function* sourcePaths(directory: string): Generator<string> {
  for (const entry of readdirSync(join(ROOT, directory), { withFileTypes: true })) {
    if (entry.name.startsWith(".") || SENSITIVE_NAME.test(entry.name)) {
      continue;
    }
    const path = join(directory, entry.name);
    if (entry.isDirectory() && !SKIP_DIRECTORIES.has(entry.name)) {
      yield* sourcePaths(path);
    } else if (entry.isFile() && TEXT.test(entry.name) && !/(?:^|[.-])config(?:[.-]|$)/iu.test(entry.name)) {
      yield path;
    }
  }
}

function rules() {
  const block = GRAMMAR.split(/^##\s+Rules\s*$/mu)[1]?.split(/^##\s+/mu)[0];
  assert.ok(block, "GRAMMAR.md needs a Rules section");
  const rows = new Map<string, { home: string; scan: string; status: string }>();
  for (const line of block.split(/\r?\n/u)) {
    if (!line.startsWith("|") || /^\|\s*(?:Rule ID|---)/u.test(line)) {
      continue;
    }
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim().replace(/^\x60|\x60$/gu, ""));
    assert.equal(cells.length, 5, "Each Rules row needs five cells");
    const [id, description, home, scan, status] = cells;
    assert.ok(id && /^[a-z0-9-]+$/u.test(id), "A Rules row needs a valid id");
    assert.ok(description && home && scan && status, "Incomplete Rules row: " + id);
    assert.ok(!rows.has(id), "Duplicate Rules row: " + id);
    rows.set(id, { home, scan, status });
  }
  assert.ok(rows.size > 0, "The Rules table must contain at least one row");
  return rows;
}

function repoPath(path: string): string {
  const absolute = resolve(ROOT, path);
  const resolved = relative(ROOT, absolute);
  assert.ok(
    path && resolved && resolved !== ".." && !resolved.startsWith(".." + sep) && resolved === path.split("/").join(sep),
    "Expected a canonical repo-relative path"
  );
  return absolute;
}

test("source: numbered GRAMMAR.md citations resolve to headings", () => {
  const sections = new Set([...GRAMMAR.matchAll(/^#{1,6}\s+(?:§\s*)?(\d+)(?=[.)\s]|$)/gmu)].map((match) => match[1]));
  const missing = new Set<string>();
  for (const directory of ["apps", "reference-implementation", "docs"]) {
    for (const path of sourcePaths(directory)) {
      for (const match of readFileSync(join(ROOT, path), "utf8").matchAll(/\bGRAMMAR\.md[ \t]+(?:§[ \t]*)?(\d+)\b/gu)) {
        const section = match[1];
        if (section !== undefined && !sections.has(section)) {
          missing.add(path + " §" + section);
        }
      }
    }
  }
  assert.deepEqual([...missing].sort(), [], "Each numbered citation must point to a grammar heading");
});

test("source: every scan-rule file has its own matching Rules row", () => {
  const rows = rules();
  const missing: string[] = [];
  for (const file of readdirSync(join(ROOT, RULE_DIR), { withFileTypes: true })) {
    if (!(file.isFile() && file.name.endsWith(".rule.ts"))) {
      continue;
    }
    const id = file.name.slice(0, -".rule.ts".length);
    if (rows.get(id)?.scan !== RULE_DIR + "/" + file.name) {
      missing.push(id);
    }
  }
  assert.deepEqual(missing.sort(), [], "Add or update the matching grammar row for each scan rule");
});

test("source: each non-pending grammar rule points to an existing scan rule and home", () => {
  for (const [id, { home, scan, status }] of rules()) {
    if (status === "pending") {
      continue;
    }
    assert.equal(scan, RULE_DIR + "/" + id + ".rule.ts", "Wrong scan rule path: " + id);
    const rule = repoPath(scan);
    assert.ok(existsSync(rule) && statSync(rule).isFile(), "Missing rule file: " + id);
    assert.ok(existsSync(repoPath(home)), "Missing home: " + id);
  }
});
