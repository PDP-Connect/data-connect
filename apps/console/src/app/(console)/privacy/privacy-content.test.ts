// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PrivacyContent } from "./privacy-content.tsx";

Object.assign(globalThis, { React });

function render(builtInDesktopServer = false) {
  return new JSDOM(renderToStaticMarkup(createElement(PrivacyContent, { builtInDesktopServer }))).window.document;
}

test("Privacy opens with the approved overview and two closed keyboard disclosures", () => {
  const document = render();
  const overview = document.querySelector('[data-testid="privacy-overview"]')?.textContent ?? "";
  assert.ok(overview.includes("Where that copy is stored depends on your setup"));
  const details = [...document.querySelectorAll("details")];
  assert.deepEqual(
    details.map((detail) => detail.querySelector("summary")?.textContent),
    ["Storage and deletion details", "Network requests and optional reports"]
  );
  for (const detail of details) {
    assert.equal(detail.open, false);
    assert.equal(detail.firstElementChild?.tagName, "SUMMARY");
  }
  assert.equal(document.querySelector('a[href="/grants"]')?.textContent, "Manage app access");
  assert.equal(document.querySelector('a[href="/settings/remote-access"]')?.textContent, "Remote access settings");
});

test("Privacy scopes encrypted storage to a confirmed built-in desktop server", () => {
  const document = render(true);
  const where = document.querySelector("#where")?.textContent ?? "";
  assert.ok(where.includes("The built-in desktop server stores your records in an encrypted database"));
  for (const words of ["If you use", "If your server"]) {
    assert.equal(where.includes(words), false);
  }
  for (const words of ["older desktop app", "logo.dev", "What we do not know yet"]) {
    assert.equal(document.body.textContent.includes(words), false);
  }
});

test("without a confirmed built-in server Privacy states both storage conditions", () => {
  const text = render().querySelector("#where")?.textContent ?? "";
  assert.ok(text.includes("If you use the built-in desktop server"));
  assert.ok(text.includes("If your server uses its own database"));
  assert.ok(text.includes("PostgreSQL disk and backup encryption are managed separately."));
});

test("Privacy distinguishes future access, copies already read, and retained history", () => {
  const text = render().body.textContent;
  assert.ok(text.includes("It does not delete copies an app already has"));
  assert.ok(text.includes("keeps activity and run history"));
  assert.ok(text.includes("The server downloads models only when the operator enables model downloads."));
  assert.ok(text.includes("A tool holding your owner access token can read records as you, without app-specific approvals. Keep it private."));
  assert.ok(text.includes("A successful delete removes collected records and the schedule for that data source"));
  assert.ok(text.includes("DataConnect won't delete a source while a sync is running."));
  assert.ok(text.includes("After deleting the records, DataConnect tries to clear the saved browser sign-in. If the app stops first, that sign-in can remain."));
  for (const words of ["Hugging Face", "[F", "records and sync history"]) {
    assert.equal(text.includes(words), false);
  }
});

test("Privacy page takes its install signal from the managed server, never the browser", async () => {
  const page = await readFile(new URL("./page.tsx", import.meta.url), "utf8");
  assert.ok(page.includes("builtInDesktopServer={isManagedDesktopHost(null)}"));
  for (const words of ["navigator", "userAgent", "__TAURI"]) {
    assert.equal(page.includes(words), false);
  }
  assert.ok(page.includes('export const dynamic = "force-dynamic"'));
});

test("Settings About links to Privacy once", async () => {
  const about = await readFile(new URL("../settings/about-section.tsx", import.meta.url), "utf8");
  assert.equal(about.split('href="/privacy"').length - 1, 1);
});

test("no Privacy paragraph is repeated", () => {
  const paragraphs = [...render().querySelectorAll("p")].map((paragraph) => paragraph.textContent);
  assert.equal(new Set(paragraphs).size, paragraphs.length);
});
