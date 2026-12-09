// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { compilePatterns, parsePatterns } from "./ci/changed-paths.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workflowPath = path.join(repoRoot, ".github/workflows/rust-unit-tests.yml");
const rustRoot = path.join(repoRoot, "src-tauri/src");

// The path list of the workflow's changed-paths step: the `paths: |` block
// lines indented deeper than the key. The test runs before `npm ci`, so it
// reads the text rather than parsing YAML.
function pathFilterPatterns(workflow) {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => /^\s+uses: \.\/\.github\/actions\/changed-paths$/.test(line));
  assert.ok(start !== -1, "Rust workflow must decide its jobs with the changed-paths action");
  const key = lines.findIndex((line, index) => index > start && /^\s+paths: \|$/.test(line));
  assert.ok(key !== -1, "The changed-paths step must list its paths");
  const indent = lines[key].search(/\S/);
  const block = [];
  for (const line of lines.slice(key + 1)) {
    if (line.trim() !== "" && line.search(/\S/) <= indent) break;
    block.push(line);
  }
  return parsePatterns(block.join("\n"));
}

function rustRepositoryInputs() {
  const sourceFiles = [];

  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) visit(entryPath);
      else if (entry.name.endsWith(".rs")) sourceFiles.push(entryPath);
    }
  }

  visit(rustRoot);

  return sourceFiles.flatMap((sourcePath) => {
    const source = readFileSync(sourcePath, "utf8");
    const compileTimeInputs = [...source.matchAll(/include_(?:str|bytes)!\(\s*"([^"]+)"\s*\)/g)].map(
      ([, includePath]) =>
        path.relative(repoRoot, path.resolve(path.dirname(sourcePath), includePath)),
    );

    const testModuleStart = source.indexOf("#[cfg(test)]");
    if (testModuleStart === -1) return compileTimeInputs;

    const testSource = source.slice(testModuleStart);
    const manifestRoots = [...testSource.matchAll(
      /PathBuf::from\(env!\("CARGO_MANIFEST_DIR"\)\)([^;]*);/g,
    )].flatMap(([, chain]) => {
      let candidate = path.join(repoRoot, "src-tauri");
      for (const [, joinedPath] of chain.matchAll(/\.parent\(\)|\.join\("([^"]+)"\)/g)) {
        candidate = joinedPath === undefined
          ? path.dirname(candidate)
          : path.resolve(candidate, joinedPath);
      }
      if (!existsSync(candidate)) return [];
      const repoPath = path.relative(repoRoot, candidate);
      return [statSync(candidate).isDirectory() ? `${repoPath}/__rust_test_input__` : repoPath];
    });

    return [...compileTimeInputs, ...manifestRoots];
  });
}

function assertRustInputsAreFiltered(patterns, inputs) {
  const included = compilePatterns(patterns);
  const uncovered = inputs.filter((input) => !included(input));
  assert.deepEqual(uncovered, [], "Rust test repository inputs missing from workflow paths");
}

test("Rust test source inputs are covered by the workflow path filter", () => {
  const patterns = pathFilterPatterns(readFileSync(workflowPath, "utf8"));
  assertRustInputsAreFiltered(patterns, rustRepositoryInputs());
});

test("the coverage check rejects a Rust input outside the workflow paths", () => {
  assert.throws(
    () => assertRustInputsAreFiltered(["src-tauri/**"], ["reference-implementation/server/new-contract.ts"]),
    /Rust test repository inputs missing from workflow paths/,
  );
});
