// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * The long-lived Ed25519 identity of this server instance. The DataConnect
 * desktop app pins the public half when it attaches, then asks the server to
 * sign a fresh nonce before it sends a stored session. The private key never
 * leaves this process and the file that holds it.
 *
 * One identity belongs to one install: every server process on a database must
 * read the same file, so they share one `PDPP_DATA_DIR`. A process with another
 * file would sign as a different server and could not check links made by the
 * first. The Core image and the desktop keep the directory on a persistent
 * volume; a bare reference image with no volume gets a new identity on each
 * redeploy, and invitation links made before it stop working (they fail closed).
 */

export const INSTANCE_IDENTITY_FILE = "instance-identity.json";
export const INSTANCE_PROOF_DOMAIN = "dataconnect-instance-proof-v1";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const FINGERPRINT_BYTES = 10;
const KEY_DERIVATION_SALT = "pdpp-instance-key-derivation-v1";
/** HKDF context for the invitation-link key. The only label there is: add a method here, not a parameter, for a new purpose. */
const PEOPLE_INVITE_LINK_KEY_LABEL = "pdpp/people-invite-link/v1";

export interface InstanceIdentity {
  /** 32 raw bytes, base64url, no padding. */
  readonly publicKey: string;
  /** `XXXX-XXXX-XXXX-XXXX`. */
  readonly fingerprint: string;
  /** Ed25519 signature of `message`, base64url. */
  readonly sign: (message: string) => string;
  /**
   * The 32-byte key the server makes and checks invitation links with, derived from the private key
   * with HKDF-SHA256 so it reveals neither the identity key nor any future purpose's key. It is a
   * fixed capability, not "derive a key for this label", so no other caller can reuse the label.
   * The identity file lives in the data directory, outside the database.
   */
  readonly peopleInviteKey: () => Buffer;
}

/** RFC 4648 base32 without padding. */
function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** First 10 bytes of SHA-256 of the raw public key, base32, grouped by four. */
export function instanceFingerprint(rawPublicKey: Uint8Array): string {
  const digest = crypto.createHash("sha256").update(rawPublicKey).digest().subarray(0, FINGERPRINT_BYTES);
  return base32(digest).match(/.{4}/gu)?.join("-") ?? "";
}

/** The exact bytes the server signs: domain, origin and the nonce as sent. */
export function instanceProofMessage(origin: string, nonce: string): string {
  return `${INSTANCE_PROOF_DOMAIN}\n${origin}\n${nonce}`;
}

function rawPublicKeyOf(publicKey: crypto.KeyObject): Buffer {
  const x = publicKey.export({ format: "jwk" }).x;
  if (typeof x !== "string") throw new Error("instance identity: public key has no raw form");
  return Buffer.from(x, "base64url");
}

function fromPrivateKey(privateKey: crypto.KeyObject): InstanceIdentity {
  const raw = rawPublicKeyOf(crypto.createPublicKey(privateKey));
  return {
    publicKey: raw.toString("base64url"),
    fingerprint: instanceFingerprint(raw),
    sign: (message) => crypto.sign(null, Buffer.from(message, "utf8"), privateKey).toString("base64url"),
    peopleInviteKey: () => {
      const material = privateKey.export({ format: "der", type: "pkcs8" });
      return Buffer.from(crypto.hkdfSync("sha256", material, KEY_DERIVATION_SALT, PEOPLE_INVITE_LINK_KEY_LABEL, 32));
    },
  };
}

function parseIdentityFile(text: string): crypto.KeyObject | null {
  try {
    const parsed = JSON.parse(text) as { private_key?: unknown };
    if (typeof parsed.private_key !== "string") return null;
    const key = crypto.createPrivateKey({
      key: Buffer.from(parsed.private_key, "base64url"),
      format: "der",
      type: "pkcs8",
    });
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

function readExisting(file: string): crypto.KeyObject | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const key = parseIdentityFile(text);
  if (!key) {
    throw new Error(`instance identity file ${file} exists but cannot be parsed; refusing to replace it`);
  }
  return key;
}

/** Flush a directory's entries, so a name given to a file survives a power loss. */
function syncDirectory(dir: string): void {
  const handle = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

/** Flush an existing file's contents. */
function syncFile(file: string): void {
  const handle = fs.openSync(file, "r");
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

/**
 * Flush every folder from `dataDir` up to the root, so each name on the path is durable: a folder that
 * a start-up made (or a peer did) is only reachable after a crash if the entry for it in its parent was
 * flushed too. Folders this process may not open for reading (a parent that allows only passing through)
 * were not made by it, and are skipped.
 */
function syncPath(dataDir: string): void {
  syncDirectory(dataDir);
  for (let dir = path.resolve(dataDir); ; ) {
    const parent = path.dirname(dir);
    if (parent === dir) return;
    try {
      syncDirectory(parent);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM" && code !== "EINVAL" && code !== "ENOTSUP") throw error;
    }
    dir = parent;
  }
}

/**
 * Read an identity that is already visible under its name, and make it durable before returning it.
 * Another start-up may have made the name, or the folders above it, a moment ago and not yet flushed
 * them; the database records the fingerprint of whatever this returns, so every process that hands out a
 * visible identity flushes the file, its folder and every folder above it itself first. A pin must never
 * outlive the identity it names, or the path that leads to it.
 */
function readDurable(dataDir: string, file: string): crypto.KeyObject | null {
  const key = readExisting(file);
  if (!key) return null;
  syncFile(file);
  syncPath(dataDir);
  return key;
}

/**
 * Loads the identity from `<dataDir>/instance-identity.json`, creating it on
 * first use. A file that exists but does not parse is an error: replacing it
 * would silently change the server's identity for every attached desktop.
 * What it returns is on disk, name included: the caller records its fingerprint in the database.
 */
export function loadOrCreateInstanceIdentity(dataDir: string): InstanceIdentity {
  const file = path.join(dataDir, INSTANCE_IDENTITY_FILE);
  const existing = readDurable(dataDir, file);
  if (existing) return fromPrivateKey(existing);

  fs.mkdirSync(dataDir, { recursive: true });
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const body = JSON.stringify({
    version: 1,
    created_at: new Date().toISOString(),
    private_key: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
  });
  const temp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  // The database records this identity's fingerprint right after, so the file must be on disk first:
  // flush the staged file before it gets its name, and the directory after, or a power loss could leave
  // an empty identity file next to a database that already names its fingerprint.
  const staged = fs.openSync(temp, "wx", 0o600);
  try {
    fs.writeSync(staged, `${body}\n`);
    fs.fsyncSync(staged);
  } finally {
    fs.closeSync(staged);
  }
  try {
    // link() fails with EEXIST instead of replacing, so a concurrent first start cannot overwrite.
    fs.linkSync(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // Another start-up won the name. It may not have flushed the directory yet, so this one does.
    const winner = readDurable(dataDir, file);
    if (winner) return fromPrivateKey(winner);
    throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }
  // The file's name, then every folder name on the path to it (some may be new, made here or by a peer).
  syncPath(dataDir);
  return fromPrivateKey(privateKey);
}

/** An identity that is never written to disk, for tests that need an identity but not its file. */
export function createEphemeralInstanceIdentity(): InstanceIdentity {
  return fromPrivateKey(crypto.generateKeyPairSync("ed25519").privateKey);
}

/** Loads the identity on first call and keeps it; a caller that wants a boot error calls it at boot. */
export function createInstanceIdentityProvider(dataDir: string): () => InstanceIdentity {
  let cached: InstanceIdentity | null = null;
  return () => {
    cached ??= loadOrCreateInstanceIdentity(dataDir);
    return cached;
  };
}
