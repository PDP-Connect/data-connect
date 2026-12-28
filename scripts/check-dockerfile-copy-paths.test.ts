// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";

import { checkDockerfile, checkLocalFileDependencies } from "./check-dockerfile-copy-paths.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "pdpp-dockerfile-copy-"));
  cleanupDirs.push(dir);
  return dir;
}

test("reports literal COPY sources that are missing from the build context", () => {
  const repoRoot = makeRepo();
  writeFileSync(
    path.join(repoRoot, "Dockerfile"),
    ["FROM scratch", "COPY package.json pnpm-lock.yaml ./", "COPY missing.ts /app/missing.ts"].join("\n")
  );
  writeFileSync(path.join(repoRoot, "package.json"), "{}\n");

  assert.deepEqual(checkDockerfile("Dockerfile", repoRoot), [
    { dockerfile: "Dockerfile", line: 2, path: "pnpm-lock.yaml" },
    { dockerfile: "Dockerfile", line: 3, path: "missing.ts" },
  ]);
});

test("ignores dynamic, wildcard, and build-context COPY sources", () => {
  const repoRoot = makeRepo();
  writeFileSync(
    path.join(repoRoot, "Dockerfile"),
    ["FROM scratch", "COPY . ./", "COPY apps/*/package.json ./", "COPY $RUNTIME_FILE ./"].join("\n")
  );

  assert.deepEqual(checkDockerfile("Dockerfile", repoRoot), []);
});

test("missing Dockerfiles are skipped so optional paths do not fail the checker", () => {
  assert.deepEqual(checkDockerfile("missing.Dockerfile", makeRepo()), []);
});

test("reports a root file: dependency the first install needs but no earlier COPY provides", () => {
  const repoRoot = makeRepo();
  writeFileSync(
    path.join(repoRoot, "package.json"),
    JSON.stringify({
      dependencies: { runtime: "file:vendor/runtime-1.tgz" },
      devDependencies: { tool: "file:vendor/tool-abc.tgz" },
    })
  );
  writeFileSync(
    path.join(repoRoot, "Dockerfile"),
    [
      "FROM scratch",
      "COPY package.json ./",
      "COPY vendor/runtime-*.tgz vendor/",
      "RUN pnpm install --frozen-lockfile --ignore-scripts",
    ].join("\n")
  );
  writeFileSync(
    path.join(repoRoot, "prod.Dockerfile"),
    ["FROM scratch", "COPY vendor/runtime-*.tgz vendor/", "RUN pnpm install --frozen-lockfile --prod"].join("\n")
  );

  assert.deepEqual(checkLocalFileDependencies("Dockerfile", repoRoot), [
    { dockerfile: "Dockerfile", line: 4, path: "vendor/tool-abc.tgz" },
  ]);
  // A production install skips dev-only file: dependencies.
  assert.deepEqual(checkLocalFileDependencies("prod.Dockerfile", repoRoot), []);
});

test("a COPY in an unrelated stage does not satisfy another stage's install", () => {
  const repoRoot = makeRepo();
  writeFileSync(
    path.join(repoRoot, "package.json"),
    JSON.stringify({ devDependencies: { tool: "file:vendor/tool-abc.tgz" } })
  );
  writeFileSync(
    path.join(repoRoot, "Dockerfile"),
    [
      "FROM node:24 AS tools",
      "COPY vendor/tool-*.tgz vendor/",
      "FROM node:24 AS deps",
      "RUN --mount=type=cache,target=/root/.npm pnpm install --frozen-lockfile",
    ].join("\n")
  );
  writeFileSync(
    path.join(repoRoot, "inherited.Dockerfile"),
    ["FROM node:24 AS base", "COPY vendor/tool-*.tgz vendor/", "FROM base AS deps", "RUN pnpm install --frozen-lockfile"].join("\n")
  );

  assert.deepEqual(checkLocalFileDependencies("Dockerfile", repoRoot), [
    { dockerfile: "Dockerfile", line: 4, path: "vendor/tool-abc.tgz" },
  ]);
  // A stage built FROM an earlier stage keeps that stage's files.
  assert.deepEqual(checkLocalFileDependencies("inherited.Dockerfile", repoRoot), []);
});

test("this repo's Dockerfiles COPY every root file: dependency they install", () => {
  // Reads only the root package.json and the Dockerfiles, so it also holds in
  // a partial checkout such as the mutation-testing sandbox. Literal COPY
  // sources elsewhere in the tree are not checked here for that reason.
  for (const dockerfile of ["Dockerfile", "deploy/railway/reference.Dockerfile", "deploy/docker/Dockerfile"]) {
    assert.deepEqual(checkLocalFileDependencies(dockerfile), [], dockerfile);
  }
});

function runChecker(present: string[]) {
  const repoRoot = makeRepo();
  const scripts = path.join(repoRoot, "scripts");
  mkdirSync(scripts);
  for (const name of ["check-dockerfile-copy-paths.ts", "is-main-module.js"]) {
    copyFileSync(new URL(name, import.meta.url), path.join(scripts, name));
  }
  writeFileSync(path.join(repoRoot, "package.json"), '{"type":"module"}');
  for (const name of present) {
    const filename = path.join(repoRoot, name);
    mkdirSync(path.dirname(filename), { recursive: true });
    writeFileSync(filename, "FROM scratch\n");
  }
  return spawnSync(process.execPath, ["--experimental-strip-types", path.join(scripts, "check-dockerfile-copy-paths.ts")], {
    encoding: "utf8",
  });
}

test("fixed list reports a missing Dockerfile, whichever one is missing", () => {
  for (const [present, missing] of [
    ["Dockerfile", "deploy/railway/reference.Dockerfile"],
    ["deploy/railway/reference.Dockerfile", "Dockerfile"],
  ]) {
    const run = runChecker([present]);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.ok(run.stderr.includes("missing " + missing), run.stderr);
  }
});

test("fixed list reports both missing Dockerfiles", () => {
  const run = runChecker([]);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.ok(run.stderr.includes("missing Dockerfile"), run.stderr);
  assert.ok(run.stderr.includes("missing deploy/railway/reference.Dockerfile"), run.stderr);
});

test("fixed list succeeds when both invented Dockerfiles exist", () => {
  const run = runChecker(["Dockerfile", "deploy/railway/reference.Dockerfile"]);
  assert.equal(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes("resolved across 2 Dockerfile(s)"), run.stdout);
});
