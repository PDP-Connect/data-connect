// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { createECDH } from "node:crypto"
import { resolveCredentialEncryptionKey } from "./stores/credential-encryption.ts"
import type { ProviderAppConfigStore } from "./stores/provider-app-config-store.ts"
import {
  resolveWebPushConfig,
  type WebPushConfig,
} from "./web-push-notifications.ts"

function fixedWidthPrivateKey(key: Buffer): string {
  if (key.length < 1 || key.length > 32) throw new Error("Invalid Web Push private key width")
  return Buffer.concat([Buffer.alloc(32 - key.length), key]).toString("base64url")
}

/** One sealed value keeps the public/private pair indivisible across concurrent starts. */
export async function resolvePersistentWebPushConfig({
  env = process.env,
  store,
}: {
  env?: NodeJS.ProcessEnv
  store: Pick<ProviderAppConfigStore, "getOrCreate">
}): Promise<WebPushConfig> {
  const explicit = resolveWebPushConfig(env)
  // A partially configured environment is an operator error: never mix pairs.
  if (explicit.publicKey || explicit.privateKey) return explicit
  let saved: string
  try {
    if (!resolveCredentialEncryptionKey(env)) return explicit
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
    return explicit
  }
  const invalid: WebPushConfig = {
    enabled: false,
    privateKey: null,
    publicKey: null,
    subject: explicit.subject,
    unavailableReason: "Invalid stored web push key pair",
  }
  try {
    const pair: unknown = JSON.parse(saved)
    if (!pair || typeof pair !== "object" ||
      !("publicKey" in pair) || typeof pair.publicKey !== "string" || !pair.publicKey.trim() ||
      !("privateKey" in pair) || typeof pair.privateKey !== "string" || !pair.privateKey.trim()) return invalid
    const privateKey = Buffer.from(pair.privateKey, "base64url")
    const normalized = fixedWidthPrivateKey(privateKey)
    const verifier = createECDH("prime256v1")
    verifier.setPrivateKey(privateKey)
    if (!verifier.getPublicKey().equals(Buffer.from(pair.publicKey, "base64url"))) return invalid
    return resolveWebPushConfig({
      ...env,
      PDPP_WEB_PUSH_VAPID_PUBLIC_KEY: pair.publicKey,
      PDPP_WEB_PUSH_VAPID_PRIVATE_KEY: normalized,
    })
  } catch {
    return invalid
  }
}
