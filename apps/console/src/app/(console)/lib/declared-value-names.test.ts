// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// Every value the dependency declares for a way (where it can be reached from, what kind of connection it is,
// whether it can run, what it needs) has a name in enum-labels.ts. A page prints a name where there is one and
// the code alone where there is not; this test fails first, so a declared value is never left to the code.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { enumLabel } from "./enum-labels.ts";

const gozar = new URL("../../../../../../node_modules/@tnunamak/gozar/", import.meta.url);
const contract = readFileSync(new URL("packages/gozar-node/route-contract.d.ts", gozar), "utf8");

/** The members of a string-literal union, from the text of the declaration. */
const members = (union: string) => [...union.matchAll(/'([^']+)'/g)].map((match) => match[1]!);
const declared = (pattern: RegExp, what: string) => {
  const found = contract.match(pattern);
  assert.ok(found?.[1], `${what} is no longer declared where this test reads it`);
  return members(found[1]);
};

test("every declared reach, connection kind, availability and prerequisite state has a name", () => {
  const values = new Map<string, string[]>([
    ["reach", declared(/export type Reach = ([^;]+);/, "Reach")],
    ["transport", declared(/reach: Reach;\s*transport: ([^;]+);/, "the way's transport")],
    ["availability", declared(/export type Availability = Record<Usage\['kind'\], \{ state: ([^;]+?); reason/, "Availability")],
    ["prerequisite state", declared(/export type Prerequisite = \{[^}]*?state: ([^;]+?);/, "Prerequisite")],
    ["setup state", declared(/setup: \{ state: ([^;]+?); actions/, "setup state")],
  ]);
  for (const [what, list] of values) {
    assert.ok(list.length >= 3, `${what}: read ${list.join(", ")}`);
    const unnamed = list.filter((value) => enumLabel(value) === null);
    assert.deepEqual(unnamed, [], `${what} values with no name in lib/enum-labels.ts`);
  }
});

test("the reach and connection kind each way declares in its definition has a name", () => {
  const dir = new URL("adapters/providers/", gozar);
  const ids = readdirSync(dir).filter((name) => !name.startsWith("_") && statSync(new URL(`${name}/`, dir)).isDirectory());
  assert.ok(ids.length >= 10);
  const unnamed = new Set<string>();
  for (const id of ids) {
    const definition = readFileSync(join(dir.pathname, id, "definition.json"), "utf8");
    for (const match of definition.matchAll(/"(?:reach|transport)": "([a-z-]+)"/g)) {
      if (enumLabel(match[1]) === null) unnamed.add(`${id}: ${match[1]}`);
    }
  }
  assert.deepEqual([...unnamed], []);
});

test("the sentence about a missing name is written nowhere", () => {
  const roots = [
    new URL("../../../", import.meta.url).pathname,
    new URL("../../../../../../reference-implementation/vendor/operator-ui/src/", import.meta.url).pathname,
  ];
  const holders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(full);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        if (/have a name for this value/.test(readFileSync(full, "utf8"))) holders.push(full);
      }
    }
  };
  for (const root of roots) walk(root);
  assert.deepEqual(holders, []);
});
