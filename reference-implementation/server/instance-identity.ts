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
// One HKDF context per purpose. For a new purpose add a label and a method here, not a parameter.
const PEOPLE_INVITE_LINK_KEY_LABEL = "pdpp/people-invite-link/v1";
const CLIENT_EVENT_TOKEN_KEY_LABEL = "pdpp/client-event-token/v1";
const KNOWN_BROWSER_KEY_LABEL = "pdpp/known-browser/v1";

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
  /** The 32-byte key that encrypts the change token in an event sent to an app, derived the same way. */
  readonly clientEventTokenKey: () => Buffer;
  /** The 32-byte key that signs the mark a browser keeps after a sign-in (`known-browser.ts`), derived the same way. */
  readonly knownBrowserKey: () => Buffer;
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

export const THIS_COMPUTER_PROOF_DOMAIN = "dataconnect-this-computer-v1";

/** The console this server sees now: the loopback port it holds, and a name for that one run of it. */
export interface ObservedConsole {
  readonly id: string;
  readonly port: number;
}

/**
 * The exact bytes the server signs to say "my pages are at this port of this computer". The port is the one the server
 * saw its own console answer on, never one that a request names: a program that passes the question on from another port
 * gets back a signature for the real port. `id` lets the asker see that the same console held the port before and after
 * it opened its connection. The program in `apps/console/claude-extension` builds the same text.
 */
export function thisComputerProofMessage(console: ObservedConsole, question: string): string {
  return `${THIS_COMPUTER_PROOF_DOMAIN}\n127.0.0.1:${console.port}\n${console.id}\n${question}`;
}

function rawPublicKeyOf(publicKey: crypto.KeyObject): Buffer {
  const x = publicKey.export({ format: "jwk" }).x;
  if (typeof x !== "string") throw new Error("instance identity: public key has no raw form");
  return Buffer.from(x, "base64url");
}

function fromPrivateKey(privateKey: crypto.KeyObject): InstanceIdentity {
  const raw = rawPublicKeyOf(crypto.createPublicKey(privateKey));
  const derived = (label: string): Buffer => {
    const material = privateKey.export({ format: "der", type: "pkcs8" });
    return Buffer.from(crypto.hkdfSync("sha256", material, KEY_DERIVATION_SALT, label, 32));
  };
  return {
    publicKey: raw.toString("base64url"),
    fingerprint: instanceFingerprint(raw),
    sign: (message) => crypto.sign(null, Buffer.from(message, "utf8"), privateKey).toString("base64url"),
    peopleInviteKey: () => derived(PEOPLE_INVITE_LINK_KEY_LABEL),
    clientEventTokenKey: () => derived(CLIENT_EVENT_TOKEN_KEY_LABEL),
    knownBrowserKey: () => derived(KNOWN_BROWSER_KEY_LABEL),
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

/** Flush an existing file's contents. Windows flushes only a file that is open for writing; elsewhere it may be read-only. */
function syncFile(file: string, platform: NodeJS.Platform): void {
  const handle = fs.openSync(file, platform === "win32" ? "r+" : "r");
  try {
    fs.fsyncSync(handle);
  } finally {
    fs.closeSync(handle);
  }
}

export interface InstanceIdentityOptions {
  /** The platform the folder flushes are for; tests set it. Defaults to this process's. */
  readonly platform?: NodeJS.Platform;
}

/**
 * The one platform where a folder cannot be flushed: Windows has no directory fsync, and Node returns EPERM
 * for a directory handle there. Nothing else is skipped on an error code.
 */
function hasDirectoryFsync(platform: NodeJS.Platform): boolean {
  return platform !== "win32";
}

/**
 * True when this user could have made an entry in the folder (the kernel says it may write there: owner,
 * group, ACL or otherwise). Who owns the folder says nothing about that: a shared folder owned by another
 * user may still be writable, and not readable, by this one.
 */
function writableByThisUser(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Flush the folders above `dataDir`, up to the root, so each name on the path is durable: a folder is
 * only reachable after a crash if its entry in its parent was flushed too. This runs before a NEW identity
 * is given its name, whoever made the folders: an earlier start-up that made them and failed to flush
 * them leaves them in place, and a peer may have made them a moment ago.
 *
 * The data folder's parent, and every folder above it that this user can write to (an entry in it may be
 * this server's own), must flush, or the start fails and names the folder: carrying on would let the
 * database record an identity whose folder a power loss can lose. A folder above those that this user cannot
 * write to (the system's own, or a read-only mount) can hold no entry this user made; one that cannot be
 * opened is left. The test is the right to make an entry, not ownership. It reads this process's current
 * credentials, so it assumes the same user and permissions between a failed start and its retry.
 */
function syncAncestors(dataDir: string, platform: NodeJS.Platform): void {
  if (!hasDirectoryFsync(platform)) return;
  const home = path.dirname(path.resolve(dataDir));
  for (let dir = path.resolve(dataDir); ; ) {
    const parent = path.dirname(dir);
    if (parent === dir) return;
    try {
      syncDirectory(parent);
    } catch (error) {
      if (parent === home || writableByThisUser(parent)) {
        const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
        throw new Error(
          `cannot make the identity folder ${path.resolve(dataDir)} durable: flushing ${parent} failed (${code}), so a power ` +
            `loss could lose the folder and the instance identity inside it. Change the permissions of ${parent} so this ` +
            `user can open it, or choose a data folder (PDPP_DATA_DIR) whose parent folders it can. An identity file ` +
            `already in the data folder is read as it is.`,
          { cause: error },
        );
      }
    }
    dir = parent;
  }
}

/**
 * Read an identity that is already visible under its name, and make it durable before returning it.
 * Whoever named it flushed the folders above the data folder first, so only the file and its own folder
 * are flushed here: another start-up may have named it a moment ago and not yet flushed that folder, and
 * the database records the fingerprint of whatever this returns.
 */
function readDurable(dataDir: string, file: string, platform: NodeJS.Platform): crypto.KeyObject | null {
  const key = readExisting(file);
  if (!key) return null;
  syncFile(file, platform);
  if (hasDirectoryFsync(platform)) syncDirectory(dataDir);
  return key;
}

/**
 * Loads the identity from `<dataDir>/instance-identity.json`, creating it on
 * first use. A file that exists but does not parse is an error: replacing it
 * would silently change the server's identity for every attached desktop.
 * What it returns is on disk, name included: the caller records its fingerprint in the database.
 * Folders this call makes are flushed into their parents before the file gets its name, and a failure
 * to do that is an error, not a skip.
 */
export function loadOrCreateInstanceIdentity(dataDir: string, options: InstanceIdentityOptions = {}): InstanceIdentity {
  const platform = options.platform ?? process.platform;
  const file = path.join(dataDir, INSTANCE_IDENTITY_FILE);
  const existing = readDurable(dataDir, file, platform);
  if (existing) return fromPrivateKey(existing);

  fs.mkdirSync(dataDir, { recursive: true });
  // Before the file is visible: a peer that sees it returns, and its database pin must not outlive the folders.
  syncAncestors(dataDir, platform);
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
    const winner = readDurable(dataDir, file, platform);
    if (winner) return fromPrivateKey(winner);
    throw error;
  } finally {
    fs.rmSync(temp, { force: true });
  }
  if (hasDirectoryFsync(platform)) syncDirectory(dataDir);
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
