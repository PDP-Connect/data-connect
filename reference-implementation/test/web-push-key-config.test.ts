// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { createECDH } from "node:crypto"
import test from "node:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { closeDb, initDb } from "../server/db.ts"
import { createSqliteProviderAppConfigStore } from "../server/stores/provider-app-config-store.ts"
import { resolvePersistentWebPushConfig } from "../server/web-push-key-config.ts"

test("notification key pair persists across store recreation and environment wins", async () => {
  const tempRoot = join(homedir(), ".tmp")
  mkdirSync(tempRoot, { recursive: true })
  const directory = mkdtempSync(join(tempRoot, "notification-key-test-"))
  const path = join(directory, "test.db")
  initDb(path)
  const env = { PDPP_CREDENTIAL_ENCRYPTION_KEY: "practice-encryption-key" }
  try {
    const first = await resolvePersistentWebPushConfig({
      env,
      store: createSqliteProviderAppConfigStore({ env }),
    })
    assert.equal(first.enabled, true)
    closeDb()
    initDb(path)
    const again = await resolvePersistentWebPushConfig({
      env,
      store: createSqliteProviderAppConfigStore({ env }),
    })
    assert.equal(again.publicKey, first.publicKey)
    assert.equal(again.privateKey, first.privateKey)
    const explicit = {
      ...env,
      PDPP_WEB_PUSH_VAPID_PUBLIC_KEY: "explicit-public",
      PDPP_WEB_PUSH_VAPID_PRIVATE_KEY: "explicit-private",
    }
    assert.equal(
      (
        await resolvePersistentWebPushConfig({
          env: explicit,
          store: createSqliteProviderAppConfigStore({ env }),
        })
      ).publicKey,
      "explicit-public"
    )
    const concurrent = await Promise.all(
      Array.from({ length: 3 }, () =>
        resolvePersistentWebPushConfig({
          env,
          store: createSqliteProviderAppConfigStore({ env }),
        })
      )
    )
    assert.ok(concurrent.every(config => config.publicKey === first.publicKey))
  } finally {
    closeDb()
    rmSync(directory, { recursive: true, force: true })
  }
})
for (const [name, env, cause] of [
  ["no encryption key", {}, "no_encryption_key"],
  ["half an override pair", { PDPP_CREDENTIAL_ENCRYPTION_KEY: "practice-encryption-key", PDPP_WEB_PUSH_VAPID_PUBLIC_KEY: "explicit-public" }, "incomplete_override"],
] as const) {
  test(`${name} leaves notifications unavailable, names that cause, and stores nothing`, async () => {
    let storeCalls = 0
    const config = await resolvePersistentWebPushConfig({
      env,
      store: { getOrCreate: async () => { storeCalls++; return "" } },
    })
    assert.equal(config.enabled, false)
    assert.equal(config.enabled ? null : config.unavailableCause, cause)
    assert.equal(storeCalls, 0)
  })
}

test("lock screen words contain no protocol or private interaction content", async () => {
  const { buildTestPushPayload, buildPendingInteractionPushPayload, buildEscalationPushPayload } = await import("../server/web-push-notifications.ts");
  const pending = buildPendingInteractionPushPayload({ connectorDisplayName: "Reading list", interaction: { kind: "credentials", message: "private value" }, runId: "practice" });
  assert.equal(pending.title, "Reading list needs you");
  assert.equal(pending.body, "Open DataConnect to finish signing in.");
  const waiting = buildEscalationPushPayload({ connectorDisplayName: "Reading list", reason: "blocked" });
  assert.equal(waiting.title, "Reading list needs you");
  assert.equal(waiting.body, "Open DataConnect to continue this sync.");
  const trial = buildTestPushPayload();
  assert.equal(trial.title, "DataConnect");
  assert.equal(trial.body, "This is a test. Notifications work on this device.");
  for (const payload of [pending, waiting, trial]) assert.doesNotMatch(`${payload.title} ${payload.body}`, /PDPP|owner|connector|private value/);
});


for (const [name, saved] of [
  ["corrupt JSON", "{synthetic-private-value"],
  ["missing private key", JSON.stringify({ publicKey: "synthetic-public-value" })],
  ["non-string key", JSON.stringify({ publicKey: 42, privateKey: "synthetic-private-value" })],
] as const) {
  test(`a stored pair with ${name} is invalid without rotation`, async () => {
    let generateCalls = 0
    let stored = saved
    const config = await resolvePersistentWebPushConfig({
      env: { PDPP_CREDENTIAL_ENCRYPTION_KEY: "practice-encryption-key" },
      store: {
        getOrCreate: async ({ create }) => {
          if (!stored) { generateCalls++; stored = await create() }
          return stored
        },
      },
    })
    assert.equal(config.enabled, false)
    assert.equal(config.enabled ? null : config.unavailableCause, "stored_keys_unreadable")
    assert.equal(config.publicKey, null)
    assert.equal(config.privateKey, null)
    assert.equal(stored, saved)
    assert.equal(generateCalls, 0)
  })
}

test("an unavailable key store reports unreadable keys without failing startup", async () => {
  const config = await resolvePersistentWebPushConfig({
    env: { PDPP_CREDENTIAL_ENCRYPTION_KEY: "practice-encryption-key" },
    store: { getOrCreate: async () => { throw new Error("store unavailable") } },
  })
  assert.equal(config.enabled, false)
  assert.equal(config.enabled ? null : config.unavailableCause, "stored_keys_unreadable")
})


test("stored short private scalars load at fixed width without rotating the public key", async () => {
  const privateKey = Buffer.alloc(31, 7)
  const verifier = createECDH("prime256v1")
  verifier.setPrivateKey(privateKey)
  const publicKey = verifier.getPublicKey().toString("base64url")
  assert.equal(verifier.getPrivateKey().length, 31)
  const saved = JSON.stringify({ publicKey, privateKey: privateKey.toString("base64url") })
  for (let boot = 0; boot < 2; boot++) {
    const config = await resolvePersistentWebPushConfig({
      env: { PDPP_CREDENTIAL_ENCRYPTION_KEY: "practice-encryption-key" },
      store: { getOrCreate: async () => saved },
    })
    assert.equal(config.enabled, true)
    assert.equal(config.publicKey, publicKey)
    assert.deepEqual(Buffer.from(config.privateKey!, "base64url"), Buffer.concat([Buffer.alloc(1), privateKey]))
  }
})


for (const invalidKey of ["zero", "mismatched"] as const) {
  test(`a stored pair with a ${invalidKey} private scalar is invalid without rotation`, async () => {
    const key = createECDH("prime256v1")
    key.setPrivateKey(Buffer.alloc(31, 7))
    const privateKey = invalidKey === "zero" ? Buffer.alloc(32) : Buffer.alloc(31, 8)
    const saved = JSON.stringify({ publicKey: key.getPublicKey().toString("base64url"), privateKey: privateKey.toString("base64url") })
    let calls = 0
    const config = await resolvePersistentWebPushConfig({
      env: { PDPP_CREDENTIAL_ENCRYPTION_KEY: "practice-encryption-key" },
      store: { getOrCreate: async () => { calls++; return saved } },
    })
    assert.equal(config.enabled, false)
    assert.equal(config.enabled ? null : config.unavailableCause, "stored_keys_unreadable")
    assert.equal(config.privateKey, null)
    assert.equal(config.publicKey, null)
    assert.equal(calls, 1)
  })
}

test("an operator's override owns the answer, however malformed, and never falls back to the stored pair", async () => {
  const stored = createECDH("prime256v1")
  stored.generateKeys()
  let storeCalls = 0
  const config = await resolvePersistentWebPushConfig({
    env: {
      PDPP_CREDENTIAL_ENCRYPTION_KEY: "practice-encryption-key",
      PDPP_WEB_PUSH_VAPID_PUBLIC_KEY: "not-a-key",
      PDPP_WEB_PUSH_VAPID_PRIVATE_KEY: "also-not-a-key",
    },
    store: {
      getOrCreate: async () => {
        storeCalls++
        return JSON.stringify({
          publicKey: stored.getPublicKey().toString("base64url"),
          privateKey: stored.getPrivateKey().toString("base64url"),
        })
      },
    },
  })
  assert.equal(storeCalls, 0)
  assert.notEqual(config.publicKey, stored.getPublicKey().toString("base64url"))
  assert.equal(config.publicKey, "not-a-key")
})
