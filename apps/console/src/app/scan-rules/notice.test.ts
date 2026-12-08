// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./notice.rule.ts";

defineScanRule(rule);

const file = "apps/console/src/app/(console)/example.tsx";

test("source: an inset warning or danger and each sampled left-border notice are reported", () => {
  const source = [
    '<section className="mb-8 rounded-md border border-[color:var(--warning)]/35 bg-[color:var(--warning-wash)]/45 px-4 py-3 shadow-[inset_3px_0_0_0_var(--warning)]" />',
    '<section className="mb-8 rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 shadow-[inset_3px_0_0_0_color-mix(in_oklab,var(--destructive)_60%,transparent)]" />',
    '<div className="rounded-r-md border border-l-4 border-l-border px-4 py-3" role="status" />',
    '<div className="pdpp-caption mb-6 rounded-md border border-destructive/30 border-l-4 border-l-destructive/60 bg-destructive/5 px-4 py-2.5" />',
    '<div className="rounded-r-md border border-l-4 border-l-destructive/60 bg-destructive/5 px-4 py-3" />',
  ].join("\n");
  assert.deepEqual(rule.violations(source, file).map((match) => match.split(":")[0]), ["line 1", "line 2", "line 3", "line 4", "line 5"]);
});

test("source: comments, genuine live text, timeline rows, bevels and Callout usage stay clean", () => {
  const source = [
    '// <section className="shadow-[inset_3px_0_0_0_var(--warning)]" />',
    '/* <section className="shadow-[inset_3px_0_0_0_var(--warning)]" /> */',
    '{/* <div className="rounded-r-md border border-l-4 border-l-border px-4 py-3" /> */}',
    '<p role="status">Syncing</p>',
    '<li className="rounded-md border border-border/70 border-l-4 border-l-blue-500/70 bg-muted/15 px-3 py-2" />',
    '<button className="shadow-[inset_0_1px_0_rgba(255,255,255,0.18)]" />',
    '<Callout tone="warning">Rejected records</Callout>',
  ].join("\n");
  assert.deepEqual(rule.violations(source, file), []);
});

const lines = (source: string, name = file) => rule.violations(source, name).map((match) => match.split(":")[0]);

test("source: the destructive edge is found with its classes reordered or split apart", () => {
  assert.deepEqual(lines('<div className="rounded-md border-l-destructive/60 px-4 border-l-4" />'), ["line 1"]);
  assert.deepEqual(lines('<div className="border-l-destructive/60 px-4 py-3 border-l-4" />'), ["line 1"]);
  assert.deepEqual(lines('<div className={cn("px-4", tone && "border-l-4", "border-l-border")} />'), ["line 1"]);
  assert.deepEqual(lines("<div className={`border-l-4 ${extra} border-l-destructive/40`} />"), ["line 1"]);
});

test("source: an edge under a responsive or state prefix is found; a colour under another prefix is not a pair", () => {
  assert.deepEqual(lines('<div className="md:border-l-4 md:border-l-destructive/60" />'), ["line 1"]);
  assert.deepEqual(lines('<div className="md:shadow-[inset_3px_0_0_0_var(--warning)]" />'), ["line 1"]);
  assert.deepEqual(lines('<div className="border-l-4 md:border-l-border" />'), ["line 1"]);
  assert.deepEqual(lines('<div className="md:border-l-4 lg:border-l-border" />'), []);
});

test("source: a string in a call, a variable or an array is read as classes", () => {
  assert.deepEqual(lines('const base = cva("border-l-4 border-l-border");'), ["line 1"]);
  assert.deepEqual(lines('const box = "rounded-md border-l-4 border-l-destructive/60 px-4";'), ["line 1"]);
  assert.deepEqual(lines('const box = "shadow-[inset_3px_0_0_0_var(--warning)]";'), ["line 1"]);
});

test("source: a coloured event edge, plain prose and a lone width stay clean", () => {
  assert.deepEqual(lines('<li className="border-l-blue-500/70 px-3 border-l-4" />'), []);
  assert.deepEqual(lines('<p>Use border-l-4 border-l-border for a notice.</p>'), []);
  assert.deepEqual(lines('const help = "To make a notice use border-l-4 border-l-border here";'), []);
  assert.deepEqual(lines('<div className="border-l-4" />'), []);
  assert.deepEqual(lines('<div className="border-l-border" />'), []);
  assert.deepEqual(lines('<div title="x" className={cond ? "border-l-4 border-l-blue-500/70" : "px-2"} />'), []);
});

test("source: JSX inside a call is read on its own, not merged with its neighbours", () => {
  const source = 'items.map((item) => <li className="border-l-4 border-l-blue-500/70"><b className="border-l-border" /></li>);';
  assert.deepEqual(lines(source), []);
});

test("only the shared Callout file owns notice styling; a caller cannot recreate its edge", () => {
  assert.deepEqual(Object.keys(rule.exempt ?? {}), [
    "reference-implementation/vendor/operator-ui/src/components/primitives.tsx",
  ]);
  assert.deepEqual(lines('<Callout tone="warning" className="mb-6" />'), []);
  assert.deepEqual(lines('<Callout tone="warning" className="mb-6 shadow-[inset_3px_0_0_0_var(--warning)]" />'), ["line 1"]);
});
