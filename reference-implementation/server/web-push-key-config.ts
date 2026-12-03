// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { createECDH } from "node:crypto"
import { resolveCredentialEncryptionKey } from "./stores/credential-encryption.ts"
import type { ProviderAppConfigStore } from "./stores/provider-app-config-store.ts"
import {
  resolveWebPushConfig,
  unavailableWebPushConfig,
  type WebPushConfig,
} from "./web-push-notifications.ts"

function fixedWidthPrivateKey(key: Buffer): string {
  if (key.length < 1 || key.length > 32) throw new Error("Invalid Web Push private key width")
  return Buffer.concat([Buffer.alloc(32 - key.length), key]).toString("base64url")
}

/**
 * The one place that decides which Web Push key pair is active. A complete
 * operator-supplied pair in PDPP_WEB_PUSH_VAPID_* overrides the stored pair;
 * otherwise the server uses (or creates) its own pair sealed with the
 * credential encryption key. One sealed value keeps the pair indivisible
 * across concurrent starts.
 */
export async function resolvePersistentWebPushConfig({
  env = process.env,
  store,
}: {
  env?: NodeJS.ProcessEnv
  store: Pick<ProviderAppConfigStore, "getOrCreate">
}): Promise<WebPushConfig> {
  const explicit = resolveWebPushConfig(env)
  // If the operator set either override key, the override's result is the answer,
  // whatever it is: never mix it with the stored pair.
  if (explicit.enabled || explicit.unavailableCause !== "not_configured") return explicit
  const unreadable = unavailableWebPushConfig("stored_keys_unreadable", explicit.subject)
  let saved: string
  try {
    if (!resolveCredentialEncryptionKey(env)) return unavailableWebPushConfig("no_encryption_key", explicit.subject)
    saved = await store.getOrCreate({
      identityGroup: "dataconnect-notifications",
      logicalKey: "key-pair",
      create: () => {
        const key = createECDH("prime256v1")
        key.generateKeys()
        return JSON.stringify({
          publicKey: key.getPublicKey().toString("base64url"),
          privateKey: fixedWidthPrivateKey(key.getPrivateKey()),
        })
      },
    })
  } catch {
    // Losing the key provider must not rotate an existing pair or prevent startup.
    return unreadable
  }
  try {
    const pair: unknown = JSON.parse(saved)
    if (!pair || typeof pair !== "object" ||
      !("publicKey" in pair) || typeof pair.publicKey !== "string" || !pair.publicKey.trim() ||
      !("privateKey" in pair) || typeof pair.privateKey !== "string" || !pair.privateKey.trim()) return unreadable
    const privateKey = Buffer.from(pair.privateKey, "base64url")
    const normalized = fixedWidthPrivateKey(privateKey)
    const verifier = createECDH("prime256v1")
    verifier.setPrivateKey(privateKey)
    if (!verifier.getPublicKey().equals(Buffer.from(pair.publicKey, "base64url"))) return unreadable
    return resolveWebPushConfig({
      ...env,
      PDPP_WEB_PUSH_VAPID_PUBLIC_KEY: pair.publicKey,
      PDPP_WEB_PUSH_VAPID_PRIVATE_KEY: normalized,
    })
  } catch {
    return unreadable
  }
}
