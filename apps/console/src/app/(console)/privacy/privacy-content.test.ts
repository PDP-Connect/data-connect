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

function render(builtInDesktopServer = false, durabilityStatements?: readonly string[], durabilityUnavailable = false) {
  return new JSDOM(renderToStaticMarkup(createElement(PrivacyContent, { builtInDesktopServer, durabilityStatements, durabilityUnavailable }))).window.document;
}

test("Privacy distinguishes unavailable backup information from an empty successful answer", () => {
  assert.equal(render().querySelector("#restore-backup"), null);
  const alert = render(false, undefined, true).querySelector('#restore-backup [role="alert"]');
  assert.match(alert?.textContent ?? "", /Couldn’t read what a restored backup does to ended access/);
  assert.equal(alert?.querySelector("button")?.textContent, "Try again");
});

test("Privacy opens with the approved overview and one closed keyboard disclosure", () => {
  const document = render();
  const overview = document.querySelector('[data-testid="privacy-overview"]')?.textContent ?? "";
  assert.equal(overview.includes("Where that copy is stored"), false);
  const details = [...document.querySelectorAll("details")];
  // One fold: the technical part of "Who can see your data". The storage and network notes are plain sections.
  assert.deepEqual(
    details.map((detail) => detail.querySelector("summary")?.textContent),
    ["What that means"]
  );
  assert.deepEqual(
    ["storage", "network"].map((id) => document.querySelector(`section#${id} > h2`)?.textContent),
    ["Storage and deletion", "Other services DataConnect contacts"]
  );
  for (const detail of details) {
    assert.equal(detail.open, false);
    assert.equal(detail.firstElementChild?.tagName, "SUMMARY");
  }
  assert.equal(document.querySelector('a[href="/apps"]')?.textContent, "Manage app access");
  assert.equal(document.querySelector('a[href="/settings/remote-access"]')?.textContent, "Remote access settings");
});

test("Privacy scopes encrypted storage to a confirmed built-in desktop server", () => {
  const document = render(true);
  const where = document.querySelector("#where")?.textContent ?? "";
  assert.ok(where.includes("DataConnect stores your records in an encrypted database on the computer it runs on."));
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
  assert.ok(text.includes("If you use a separate server"));
  assert.ok(text.includes("The person running it manages disk and backup encryption for a database service."));
  assert.doesNotMatch(render().querySelector("#storage")!.textContent, /database file or a database service/);
});

test("Privacy distinguishes future access, copies already read, and retained history", () => {
  const document = render();
  const text = document.body.textContent;
  assert.ok(document.querySelector("#storage")?.textContent?.includes("Deleting the data source removes its records and schedule"));
  assert.ok(document.querySelector("#collecting-records")?.textContent?.includes("can also contact other services"));
  assert.ok(text.includes("It does not delete copies an app already has"));
  assert.ok(text.includes("keeps its activity and sync history"));
  assert.ok(text.includes("DataConnect downloads a search model only if the person who runs this server allows it."));
  assert.ok(text.includes("An app with full access can read your records without asking for separate approval. Keep its sign-in details private."));
  assert.ok(text.includes("Wait for an active sync to finish before deleting."));
  assert.ok(text.includes("After deleting the records, DataConnect tries to clear the saved browser sign-in. If the app stops first, that sign-in can remain."));
  assert.ok(text.includes("DataConnect keeps a list of the data sources you connected and the apps you approved, and a history of sign-ins and of what apps read."));
  for (const words of ["Hugging Face", "[F", "records and sync history", "source connections", "access history", "the operator", "model downloads"]) {
    assert.equal(text.includes(words), false);
  }
});

test("Privacy explains the limits of a server admin’s access in a shared household", () => {
  const document = render();
  const heading = [...document.querySelectorAll("h2")].find((item) => item.textContent === "Who can see your data");
  const section = heading?.closest("section");
  assert.ok(section, "the Privacy page shows the household disclosure");
  const copy = section.textContent ?? "";
  assert.ok(copy.includes("your name, how you sign in and how much space you use"));
  assert.ok(copy.includes("your role and access status"));
  // One name for the role: the page does not know a name, so it says "an admin", as the badge does (sweep row 8).
  assert.ok(copy.includes("An admin can see your name"));
  assert.doesNotMatch(document.body.textContent ?? "", /people who manage this server|the operator/i);
  const details = section.querySelector("details");
  assert.equal(details?.querySelector("summary")?.textContent, "What that means");
  assert.equal(details?.open, false);
  // The promise and its exception are both in the open text; the fold holds only detail.
  const exception = [...section.querySelectorAll("p")].find((item) =>
    item.textContent?.replace(/\s+/gu, " ").includes("DataConnect doesn’t show the person who runs this server your data, your apps or your activity. The person who runs this server could still get at what is stored on it, outside DataConnect.")
  );
  assert.ok(exception, "the exception sits beside the promise");
  assert.equal(exception.closest("details"), null, "the exception is not inside the closed fold");
  const detailCopy = details?.textContent ?? "";
  assert.ok(detailCopy.includes("On encrypted SQLite, the recovery code can also restore the database key."));
});

test("Privacy tells people what signing out does on a shared device", () => {
  const document = render();
  const heading = [...document.querySelectorAll("h2")].find((item) => item.textContent === "Shared devices");
  const section = heading?.closest("section");
  assert.ok(section, "the Privacy page shows shared-device guidance");
  const copy = section.textContent ?? "";
  assert.ok(copy.includes("sign out when you’re done"));
  assert.ok(copy.includes("ends your session in this browser"));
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

test("Privacy displays the backup warning only when statements are available", () => {
  assert.equal(render().querySelector("#restore-backup"), null);
  const statements = ["An app you removed can get access again.", "Check your list of apps after a restore."];
  const section = render(false, statements).querySelector("#restore-backup");
  assert.ok(section);
  assert.equal(section.querySelector("h2")?.textContent, "If you restore a backup");
  assert.deepEqual([...section.querySelectorAll("p")].map(p => p.textContent), statements);
});
