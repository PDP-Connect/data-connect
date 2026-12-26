// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { createEarlyFeatureStore, earlyFlags, parseEarlyFeatureChange } from "../server/early-feature-store.ts";

test("only Chat inherits an environment default; every other early feature starts off; a saved false wins", () => {
  assert.deepEqual(earlyFlags({}, false), {chat:false,developmentSources:false,claudeDesktop:false});
  assert.deepEqual(earlyFlags({}, true), {chat:true,developmentSources:false,claudeDesktop:false});
  assert.equal(earlyFlags({chat:false}, true).chat, false);
  assert.equal(parseEarlyFeatureChange({feature:"constructor",enabled:true}), null);
  assert.equal(parseEarlyFeatureChange({feature:"chat",enabled:true,extra:1}), null);
});
test("writes of different flags commute and survive a second store read", async () => {
  const folder = await mkdtemp(join(tmpdir(), "early-features-"));
  try {
    const path = join(folder, "settings.json");
    const store = createEarlyFeatureStore(path);
    await Promise.all([store.save({feature:"chat",enabled:false}),store.save({feature:"developmentSources",enabled:true})]);
    assert.deepEqual(await createEarlyFeatureStore(path).read(), {chat:false,developmentSources:true,claudeDesktop:false});
  } finally { await rm(folder, {force:true,recursive:true}); }
});

/** Runs with a data directory and a home folder of its own, holding the choices given for each. */
async function withFolders(saved: { data?: object; home?: object }, run: (files: { data: string; home: string }) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "early-features-data-"));
  const before = { HOME: process.env.HOME, PDPP_DATA_DIR: process.env.PDPP_DATA_DIR };
  const files = { data: join(folder, "data", "early-features.json"), home: join(folder, "home", ".dataconnect", "early-features.json") };
  Object.assign(process.env, { HOME: join(folder, "home"), PDPP_DATA_DIR: join(folder, "data") });
  try {
    for (const place of ["data", "home"] as const) {
      if (!saved[place]) continue;
      await mkdir(dirname(files[place]), { recursive: true });
      await writeFile(files[place], JSON.stringify(saved[place]));
    }
    await run(files);
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await rm(folder, {force:true,recursive:true});
  }
}

const savedIn = async (path: string) => JSON.parse(await readFile(path, "utf8")) as unknown;

test("a server keeps its choices in its data directory, so a replaced container still has them", () => withFolders({}, async (files) => {
  await createEarlyFeatureStore().save({feature:"claudeDesktop",enabled:true});
  assert.deepEqual(await savedIn(files.data), {claudeDesktop:true});
  await assert.rejects(access(files.home), {code:"ENOENT"});
}));
test("choices that an earlier version saved in the home folder still count", () => withFolders({ home: {claudeDesktop:true} }, async () => {
  assert.equal((await createEarlyFeatureStore().read()).claudeDesktop, true);
}));
test("choices in the data directory win over the ones an earlier version left in the home folder", () => withFolders({ data: {claudeDesktop:false}, home: {claudeDesktop:true,developmentSources:true} }, async () => {
  assert.deepEqual(await createEarlyFeatureStore().read(), {chat:false,developmentSources:false,claudeDesktop:false});
}));
test("the first save after an upgrade keeps the other earlier choices and leaves the old file alone", () => withFolders({ home: {claudeDesktop:true} }, async (files) => {
  await createEarlyFeatureStore().save({feature:"developmentSources",enabled:true});
  assert.deepEqual(await savedIn(files.data), {claudeDesktop:true,developmentSources:true});
  assert.deepEqual(await savedIn(files.home), {claudeDesktop:true});
}));
test("a choice from an older version is not reported, and a later save keeps it for that version", () => withFolders({ data: {deviceSources:true,chat:true} }, async (files) => {
  const store = createEarlyFeatureStore();
  assert.deepEqual(await store.read(), {chat:true,developmentSources:false,claudeDesktop:false});
  assert.deepEqual(await store.save({feature:"developmentSources",enabled:true}), {chat:true,developmentSources:true,claudeDesktop:false});
  assert.deepEqual(await savedIn(files.data), {deviceSources:true,chat:true,developmentSources:true});
  assert.equal(parseEarlyFeatureChange({feature:"deviceSources",enabled:true}), null);
}));
for (const damaged of ["null", "[]", "{", ""]) {
  test(`a damaged file in the data directory (${JSON.stringify(damaged)}) is an error, not a reason to use the old choices`, () => withFolders({ data: {}, home: {claudeDesktop:true} }, async (files) => {
    await writeFile(files.data, damaged);
    await assert.rejects(createEarlyFeatureStore().read());
    await assert.rejects(createEarlyFeatureStore().save({feature:"chat",enabled:true}));
    assert.equal(await readFile(files.data, "utf8"), damaged);
  }));
}
test("a choice that could not be written is not reported as saved", { skip: process.getuid?.() === 0 ? "root may write anywhere" : false }, () => withFolders({ data: {claudeDesktop:true} }, async (files) => {
  await chmod(dirname(files.data), 0o500);
  try {
    const store = createEarlyFeatureStore();
    await assert.rejects(store.save({feature:"claudeDesktop",enabled:false}), {code:"EACCES"});
    assert.equal((await store.read()).claudeDesktop, true);
    await chmod(dirname(files.data), 0o700);
    assert.equal((await store.save({feature:"claudeDesktop",enabled:false})).claudeDesktop, false, "the next save works");
  } finally {
    await chmod(dirname(files.data), 0o700);
  }
}));
