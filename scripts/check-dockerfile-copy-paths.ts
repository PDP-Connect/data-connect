#!/usr/bin/env node
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Fails closed if a Dockerfile `COPY <src> <dest>` instruction references a
// source path that does not exist on disk. Root/deploy Dockerfiles COPY
// individual files from apps/**, packages/**, and reference-implementation/**
// by literal path (for Docker layer caching) — a rename in those trees
// without a matching Dockerfile update silently breaks the image build only
// at `docker build` time, not at `pnpm install`/`tsc`/lint time. This is the
// class of drift a cross-branch rename integration can introduce.
//
// Ported from PDP-Connect/pdpp's own scripts/check-dockerfile-copy-paths.ts
// (pre-Move-B commit 206abe0b57^). Only DOCKERFILES below is repo-specific:
// this repo's root Dockerfile and deploy/railway/reference.Dockerfile use the
// same literal-COPY layering pattern pdpp's did (see either file's own `deps`
// stage), so the check logic itself needed no path/package-manager changes.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "./is-main-module.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const DOCKERFILES = ["Dockerfile", "deploy/railway/reference.Dockerfile"];

// Matches `COPY <src...> <dest>` for the literal (non `--from=`) form this
// repo uses to COPY individual manifest/script files for cache-friendly
// layering. Multi-source COPY (`COPY a b c dest/`) is handled by treating
// every space-separated token except the last as a source.
const COPY_INSTRUCTION_PATTERN = /^COPY\s+(?!--from=)(.+)$/;
const WHITESPACE_PATTERN = /\s+/;

export interface Violation {
  dockerfile: string;
  line: number;
  path: string;
}

export function checkDockerfile(relativePath: string, repoRoot = REPO_ROOT): Violation[] {
  const fullPath = join(repoRoot, relativePath);
  if (!existsSync(fullPath)) {
    return [];
  }
  const violations: Violation[] = [];
  const lines = readFileSync(fullPath, "utf8").split("\n");
  for (const [index, rawLine] of lines.entries()) {
    const match = COPY_INSTRUCTION_PATTERN.exec(rawLine.trim());
    if (!match) {
      continue;
    }
    const tokens = (match[1] ?? "").trim().split(WHITESPACE_PATTERN);
    if (tokens.length < 2) {
      continue;
    }
    // Last token is the destination; every earlier token is a source path.
    const sources = tokens.slice(0, -1);
    for (const source of sources) {
      // Skip wildcard/dynamic sources — this check only guards literal,
      // renameable file paths, not glob patterns or build-context roots.
      if (source.includes("*") || source === "." || source.startsWith("$")) {
        continue;
      }
      const sourcePath = join(repoRoot, source);
      if (!existsSync(sourcePath)) {
        violations.push({ dockerfile: relativePath, line: index + 1, path: source });
      }
    }
  }
  return violations;
}

const ROOT_INSTALL_PATTERN = /^RUN\s+(?:--\S+\s+)*pnpm\s+install\b/;
const PRODUCTION_ONLY_PATTERN = /\s(?:--prod|--production|-P)(?:\s|$)/;
const FROM_INSTRUCTION_PATTERN = /^FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i;

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*");
  return new RegExp(`^${escaped}$`);
}

/**
 * The first root `pnpm install` in a Dockerfile resolves the root
 * package.json's `file:` dependencies (dev ones too, unless it passes
 * `--prod`), so each must be COPY'd into that install's stage before it.
 * Copies are tracked per build stage: a stage starts with what its base stage
 * had (`FROM deps AS source`) and nothing from unrelated stages.
 */
export function checkLocalFileDependencies(relativePath: string, repoRoot = REPO_ROOT): Violation[] {
  const fullPath = join(repoRoot, relativePath);
  const manifestPath = join(repoRoot, "package.json");
  if (!(existsSync(fullPath) && existsSync(manifestPath))) {
    return [];
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  const lines = readFileSync(fullPath, "utf8").split("\n");
  const stages = new Map<string, RegExp[]>();
  let copied: RegExp[] = [];
  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    const from = FROM_INSTRUCTION_PATTERN.exec(line);
    if (from) {
      copied = [...(stages.get((from[1] ?? "").toLowerCase()) ?? [])];
      if (from[2]) {
        stages.set(from[2].toLowerCase(), copied);
      }
      continue;
    }
    const copy = COPY_INSTRUCTION_PATTERN.exec(line);
    if (copy) {
      const tokens = (copy[1] ?? "").trim().split(WHITESPACE_PATTERN);
      for (const source of tokens.slice(0, -1).filter((token) => !token.startsWith("--"))) {
        copied.push(source === "." ? /.*/ : globToRegExp(source.replace(/^\.\//, "")));
      }
      continue;
    }
    const install = ROOT_INSTALL_PATTERN.exec(line);
    if (!install) {
      continue;
    }
    const devIncluded = !PRODUCTION_ONLY_PATTERN.test(line);
    const specs = { ...manifest.dependencies, ...(devIncluded ? manifest.devDependencies : {}) };
    return Object.values(specs)
      .filter((spec) => spec.startsWith("file:"))
      .map((spec) => spec.slice("file:".length).replace(/^\.\//, ""))
      .filter((localPath) => !copied.some((pattern) => pattern.test(localPath)))
      .map((localPath) => ({ dockerfile: relativePath, line: index + 1, path: localPath }));
  }
  return [];
}

function main(): void {
  const missing = DOCKERFILES.filter((dockerfile) => !existsSync(join(REPO_ROOT, dockerfile)));
  if (missing.length > 0) {
    console.error(`check-dockerfile-copy-paths: ${missing.length} missing Dockerfile(s)`);
    for (const dockerfile of missing) {
      console.error(`  missing ${dockerfile}`);
    }
    process.exit(1);
  }
  const violations = DOCKERFILES.flatMap((dockerfile) => [
    ...checkDockerfile(dockerfile),
    ...checkLocalFileDependencies(dockerfile),
  ]);
  if (violations.length > 0) {
    console.error(`check-dockerfile-copy-paths: ${violations.length} stale COPY source path(s)`);
    for (const violation of violations) {
      console.error(`  ${violation.dockerfile}:${violation.line}: missing ${violation.path}`);
    }
    process.exit(1);
  }
  console.log(
    `check-dockerfile-copy-paths: all COPY source paths resolved across ${DOCKERFILES.length} Dockerfile(s).`
  );
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main();
}
