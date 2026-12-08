// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { defineScanRule, REPO_ROOT } from "../../lib/source-scan.ts";
import { rule } from "./breakpoints.rule.ts";

defineScanRule(rule);

const found = (source: string, file = "x.css") => rule.violations(source, file);

test("source: breakpoints: a raw width in a media or container query is reported", () => {
  assert.equal(found("@media (max-width: 860px) { .a { color: red; } }").length, 1);
  assert.equal(found("@media (min-width: 40rem) { .a { color: red; } }").length, 1);
  assert.equal(found("@media (min-width: 981px) and (max-width: 1200px) { }").length, 2);
  assert.equal(found("@container rr-s-list (max-width: 880px) { }").length, 1);
  assert.equal(found("@media (width >= 600px) { }").length, 1);
  assert.equal(found("@media (min-width:860px) { }").length, 1);
});

test("source: breakpoints: a range query with the width on the right, chained, or an equality is reported", () => {
  assert.equal(found("@media (600px <= width) { }").length, 1);
  assert.equal(found("@media (400px < width < 800px) { }").length, 1);
  assert.equal(found("@media (width = 600px) { }").length, 1);
  assert.equal(found("@media (width: 600px) { }").length, 1);
  assert.equal(found("@container (inline-size > 30rem) { }").length, 1);
  assert.equal(found("@custom-media --narrow (max-width: 700px);").length, 1);
  assert.equal(found('@import url("a.css") (min-width: 700px);').length, 1);
});

test("source: breakpoints: a raw width in a matchMedia string or query constant is reported", () => {
  assert.equal(found('const mql = window.matchMedia("(min-width: 768px)");', "x.ts").length, 1);
  assert.equal(found('const PHONE_FILTERS_QUERY = "(max-width: 860px)";', "x.ts").length, 1);
  assert.equal(found("const q = `(width <= 600px)`;", "x.ts").length, 1);
  assert.equal(found('const q = window.matchMedia("(600px <= width)");', "x.ts").length, 1);
  assert.equal(found('<div className="[@media(min-width:860px)]:flex" />', "x.tsx").length, 1);
});

test("source: breakpoints: an arbitrary width variant is reported", () => {
  assert.equal(found('<h1 className="text-title min-[860px]:text-title" />', "x.tsx").length, 1);
  assert.equal(found('<div className="max-[600px]:hidden @min-[20rem]:flex" />', "x.tsx").length, 2);
  assert.equal(found('<div className="@min-[20rem]/main:flex" />', "x.tsx").length, 1);
  assert.equal(found(".a { @apply min-[860px]:flex; }").length, 1);
});

test("source: breakpoints: a named container variant is reported", () => {
  assert.equal(found('<div className="@container grid @sm:grid-cols-2 @max-md:hidden @min-xl/main:flex" />', "x.tsx").length, 3);
  assert.equal(found(".a { @apply @lg:flex; }").length, 1);
});

test("source: breakpoints: the named variants, the named theme width and non-width queries are clean", () => {
  assert.deepEqual(found('<div className="grid sm:grid-cols-2 md:flex lg:hidden xl:block max-sm:p-2" />', "x.tsx"), []);
  assert.deepEqual(found("@media (min-width: theme(--breakpoint-sm)) { }"), []);
  assert.deepEqual(found("@media (hover: hover) and (pointer: fine) { } @media (prefers-reduced-motion: reduce) { }"), []);
  assert.deepEqual(found(".a { min-width: 0; max-width: 100%; min-width: 240px; }"), []);
  assert.deepEqual(found('<div className="min-w-[240px] max-w-[40rem]" />', "x.tsx"), []);
  assert.deepEqual(found("// was @media (max-width: 860px)\n/* (min-width: 600px) */", "x.ts"), []);
  assert.deepEqual(found("/* @media (min-width: 600px) { } */ .a { color: red; }"), []);
});

test("source: breakpoints: prose that mentions a width, in JSX text or a selector's content, is clean", () => {
  assert.deepEqual(found("export const A = () => <p>Below (max-width: 860px) the list stacks, and @md: is a Tailwind variant.</p>;", "x.tsx"), []);
  assert.deepEqual(found('.a::after { content: "(max-width: 860px)"; }'), []);
  assert.deepEqual(found('const mail = "ask me@md: later"; const w = { minWidth: 240 };', "x.ts"), []);
});

test("breakpoints: Tailwind's sm md lg xl are named widths, and nothing here overrides them", () => {
  const named = (JSON.parse(readFileSync(`${REPO_ROOT}/reference-implementation/vendor/brand/styles/tokens/breakpoints.json`, "utf8")) as { viewport: Record<string, number> }).viewport;
  assert.deepEqual([named.sm, named.md, named.lg, named.xl], [40 * 16, 48 * 16, 64 * 16, 80 * 16]);
  const overrides = readFileSync(`${REPO_ROOT}/reference-implementation/vendor/brand/styles/tokens/semantic.css`, "utf8") + readFileSync(`${REPO_ROOT}/reference-implementation/vendor/brand/styles/tokens/tailwind-aliases.css`, "utf8");
  assert.doesNotMatch(overrides, /--breakpoint-(sm|md|lg|xl|2xl)\s*:/);
});
