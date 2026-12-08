// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

// L1: a long source name is read in full. It wraps; it is never cut with an ellipsis.
test("a source row's name and kind lines wrap instead of ending in an ellipsis", async () => {
  const css = await readFile(fileURLToPath(new URL("./sources-view.css", import.meta.url)), "utf8");
  for (const selector of [".rr-s-row__name", ".rr-s-row__kind"]) {
    const rule = css.match(new RegExp(`${selector.replace(".", "\\.")}\\s*\\{([^}]*)\\}`));
    const body = rule?.[1];
    assert.ok(body, selector);
    assert.doesNotMatch(body, /text-overflow:\s*ellipsis/);
    assert.doesNotMatch(body, /white-space:\s*nowrap/);
  }
});

// The "…" menu stays at the top right when a row wraps, on desktop as on phone.
test("the row menu is top-aligned on desktop and the phone layout adds no offset", async () => {
  const css = await readFile(fileURLToPath(new URL("./sources-view.css", import.meta.url)), "utf8");
  const desktop = css.match(/\n\.rr-s-menu-trigger \{([^}]*)\}/)?.[1];
  assert.ok(desktop, "desktop menu rule");
  assert.match(desktop, /align-self:\s*start/);
  const phone = css.match(/\n  \.rr-s-menu-trigger \{([^}]*)\}/)?.[1];
  assert.ok(phone, "phone menu rule");
  assert.match(phone, /margin-top:\s*0/);
});

test("the filter field sets no height of its own, so the shared 44 px touch rule applies", async () => {
  const css = await readFile(fileURLToPath(new URL("../../../styles/grammar.css", import.meta.url)), "utf8");
  const rule = /\.rr-s-filter__input \{([^}]*)\}/.exec(css)?.[1];
  assert.ok(rule);
  assert.doesNotMatch(rule, /(?:min-)?height/);
});

test("phone source rows keep words whole and record titles use two lines", async () => {
  const css = await readFile(fileURLToPath(new URL("./sources-view.css", import.meta.url)), "utf8");
  for (const selector of ["name", "kind"]) {
    const body = css.match(new RegExp(`^\\.rr-s-row__${selector}\\s*\\{([^}]*)\\}`, "m"))?.[1];
    assert.match(body ?? "", /overflow-wrap:\s*break-word/);
  }
  const grammar = await readFile(fileURLToPath(new URL("../../../styles/grammar.css", import.meta.url)), "utf8");
  const phoneTitle = grammar.match(/@media \(max-width: 600px\)\s*\{\s*\.rr-g-record-name\s*\{([^}]*)\}/)?.[1];
  assert.match(phoneTitle ?? "", /-webkit-line-clamp:\s*2/);
  assert.match(phoneTitle ?? "", /white-space:\s*normal/);
});


test("source: the 600px layout puts the one count in the status flow without a second grid column", async () => {
  const css = await readFile(new URL("./sources-view.css", import.meta.url), "utf8");
  const phone = css.split("/* R6: Data sources only */")[1] ?? "";
  assert.match(phone, /@media \(max-width: 600px\)/);
  assert.match(phone, /\.rr-s-count-row\[data-time-flow\]\s*\{[^}]*grid-template-columns:\s*var\(--row-mark\) minmax\(0,\s*1fr\)/);
  assert.match(phone, /\.rr-s-count-row\[data-time-flow\] \.rr-g-row__details\s*\{[^}]*display:\s*flex;[^}]*flex-wrap:\s*wrap/);
  assert.match(phone, /\.rr-s-count-row\[data-time-flow\] \.rr-g-row__trail\s*\{[^}]*justify-content:\s*flex-start/);
});

test("source: update and source notices put words across the full phone width before their actions", async () => {
  const css = await readFile(new URL("./sources-view.css", import.meta.url), "utf8");
  const phone = css.split("/* R6: Data sources only */")[1] ?? "";
  assert.match(phone, /\.rr-s-update-notice\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(phone, /\.rr-s-update-notice > \.rr-g-row__trail\s*\{[^}]*justify-content:\s*flex-start/);
  for (const selector of [".rr-s-banner > .rr-s-notice__link", ".rr-s-row__toast > a", ".rr-s-update-read-failed > a", ".rr-s-sync-started > a"]) {
    assert.ok(phone.includes(selector), selector);
  }
  assert.match(phone, /\.rr-s-sync-started > a\s*\{[^}]*display:\s*block/);
});

test("source: desktop keeps the one count in the regular trailing column", async () => {
  const css = await readFile(new URL("./sources-view.css", import.meta.url), "utf8");
  const desktop = css.split("/* Keep the desktop count")[1]?.split("/* R6: Data sources only */")[0] ?? "";
  assert.match(desktop, /@media\s*\(min-width:\s*601px\)/);
  assert.match(desktop, /\.rr-s-count-row\[data-time-flow\] > \.rr-g-row__text,\s*\.rr-s-count-row\[data-time-flow\] \.rr-g-row__details\s*\{[^}]*display:\s*contents/);
  assert.match(desktop, /\.rr-s-count-row\[data-time-flow\] \.rr-g-row__trail\s*\{[^}]*grid-area:\s*1\s*\/\s*3\s*\/\s*span 2\s*\/\s*4/);
});
