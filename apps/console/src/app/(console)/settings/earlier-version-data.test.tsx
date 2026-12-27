// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test, { type TestContext } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { earlierVersionPlaces, findEarlierVersionData, loadEarlierVersionData } from "./earlier-version-data.ts";
import { EarlierVersionNotice } from "./earlier-version-notice.tsx";

Object.assign(globalThis, { React });

function computer(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "earlier-version-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const appData = join(root, "app-data");
  const home = join(root, "home");
  mkdirSync(join(appData, "unified"), { recursive: true });
  mkdirSync(home);
  return { appData, home, root };
}

function fill(folder: string) {
  mkdirSync(join(folder, "inner"), { recursive: true });
  writeFileSync(join(folder, "inner", "kept.json"), "kept");
}

/** Every path under `root` with its size, change time and, for a file, its text. */
function contents(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const { mtimeMs, size } = statSync(path);
      return `${relative(root, path)} ${size} ${mtimeMs} ${entry.isFile() ? readFileSync(path, "utf8") : ""}`;
    })
    .sort();
}

test("no folder or file, or only empty ones, gives no notice", async (t) => {
  const { appData, home } = computer(t);
  assert.deepEqual(await findEarlierVersionData(appData, home), []);
  const { files, folders } = earlierVersionPlaces(appData, home);
  for (const folder of folders) mkdirSync(folder, { recursive: true });
  for (const file of files) writeFileSync(file, "");
  // ~/.dataconnect holds folders and files now, and they are all empty.
  assert.deepEqual(await findEarlierVersionData(appData, home), []);
  assert.equal(renderToStaticMarkup(<EarlierVersionNotice places={[]} />), "");
});

test("each folder is found alone, and nothing in it changes", async (t) => {
  const count = earlierVersionPlaces("a", "h").folders.length;
  assert.equal(count, 12);
  for (let index = 0; index < count; index += 1) {
    const { appData, home, root } = computer(t);
    const folder = earlierVersionPlaces(appData, home).folders[index] as string;
    fill(folder);
    const before = contents(root);
    assert.deepEqual(await findEarlierVersionData(appData, home), [folder]);
    assert.deepEqual(contents(root), before, folder);
  }
});

test("each file is found alone, and it does not change", async (t) => {
  const count = earlierVersionPlaces("a", "h").files.length;
  assert.equal(count, 2);
  for (let index = 0; index < count; index += 1) {
    const { appData, home, root } = computer(t);
    const file = earlierVersionPlaces(appData, home).files[index] as string;
    mkdirSync(join(home, ".dataconnect"));
    writeFileSync(file, '{"kept":true}');
    const before = contents(root);
    assert.deepEqual(await findEarlierVersionData(appData, home), [file]);
    assert.deepEqual(contents(root), before, file);
  }
});

test("a folder in a file's place counts as not found", async (t) => {
  const { appData, home } = computer(t);
  fill(join(home, ".dataconnect", "pdpp-collection-state.json"));
  assert.deepEqual(await findEarlierVersionData(appData, home), []);
});

test("what ~/.dataconnect holds today gives no notice", async (t) => {
  const { appData, home } = computer(t);
  fill(join(home, ".dataconnect", "browsers"));
  fill(join(home, ".dataconnect", "remote-access"));
  writeFileSync(join(home, ".dataconnect", "config.json"), "{}");
  assert.deepEqual(await findEarlierVersionData(appData, home), []);
});

test("nothing behind a linked ~/.dataconnect is named, because another tool may use it", async (t) => {
  const { appData, home, root } = computer(t);
  const otherTool = join(root, "other-tool");
  const exported = join(appData, "exported_data");
  fill(join(otherTool, "browser-profiles"));
  writeFileSync(join(otherTool, "pdpp-connections.json"), "{}");
  fill(exported);
  symlinkSync(otherTool, join(home, ".dataconnect"), "junction");
  assert.deepEqual(await findEarlierVersionData(appData, home), [exported]);
});

test("a folder that cannot be read counts as not found", async (t) => {
  const { appData, home } = computer(t);
  // A file in the folder's place fails to open as a folder on every system.
  writeFileSync(join(home, "dev.dataconnect"), "a file");
  assert.deepEqual(await findEarlierVersionData(appData, home), []);
});

test("a folder without read permission counts as not found", {
  skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs a user that file permissions bind" : false,
}, async (t) => {
  const { appData, home } = computer(t);
  const locked = join(appData, "exported_data");
  const readable = join(home, ".dataconnect", "raw-exports");
  fill(locked);
  fill(readable);
  chmodSync(locked, 0o000);
  try {
    assert.deepEqual(await findEarlierVersionData(appData, home), [readable]);
  } finally {
    // Before the folders are removed: hooks run in the order in which they were set.
    chmodSync(locked, 0o700);
  }
});

test("only the desktop app looks, beside the folder it gives the server", async (t) => {
  const { appData, home } = computer(t);
  const exported = join(appData, "exported_data");
  fill(exported);
  const PDPP_DATA_DIR = join(appData, "unified");
  assert.deepEqual(await loadEarlierVersionData({ PDPP_DATA_DIR, PDPP_MANAGED_DESKTOP_HOST: "1" }, home), [exported]);
  assert.deepEqual(await loadEarlierVersionData({ PDPP_DATA_DIR }, home), []);
  assert.deepEqual(await loadEarlierVersionData({ PDPP_MANAGED_DESKTOP_HOST: "1" }, home), []);
});

test("the notice names each folder and file found and has no button", () => {
  const html = renderToStaticMarkup(<EarlierVersionNotice places={["/home/a/.dataconnect/raw-exports", "/home/a/.dataconnect/pdpp-collection-state.json"]} />);
  assert.equal(
    html.replaceAll(/<[^>]+>/gu, ""),
    "An earlier version of DataConnect left data on this computer. This version does not use it. It may include data you collected and saved sign-ins. It is still here: /home/a/.dataconnect/raw-exports, /home/a/.dataconnect/pdpp-collection-state.json. Keep it, or delete those folders and files yourself.",
  );
  assert.doesNotMatch(html, /<button|<a /u);
});
