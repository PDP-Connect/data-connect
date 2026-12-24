// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The `changes_since` value a "records changed" event carries. The app gives it back to the records list to read the
// change it was told about.
//
// A list answers with tokens this server keeps a row for (rs-opaque-cursors.ts). An event is different: one sync can
// send thousands, most are never read, and each must stay usable while its delivery is retried. So this token carries
// its own state, encrypted, and nothing is stored. The app learns no position from it, and it opens only for the same
// person or grant, stream and connection.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const PREFIX = "pde_";
const CIPHER = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const VERSION_BYTES = 8;

/** Whom an event token serves, and which records. */
export interface ClientEventTokenBinding {
  connectorInstanceId: string;
  /** The app's grant; null for an owner agent, which reads as the person named by `subjectId`. */
  grantId: string | null;
  stream: string;
  subjectId: string | null;
}

function boundTo(binding: ClientEventTokenBinding): Buffer {
  const { connectorInstanceId, grantId, stream, subjectId } = binding;
  const authority = grantId === null ? ["owner", subjectId] : ["grant", grantId];
  return Buffer.from(JSON.stringify([...authority, stream, connectorInstanceId]), "utf8");
}

export function isClientEventToken(token: string): boolean {
  return token.startsWith(PREFIX);
}

/** A token for the changes after `version`. */
export function sealClientEventToken(key: Buffer, binding: ClientEventTokenBinding, version: number): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(CIPHER, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(boundTo(binding));
  const plain = Buffer.alloc(VERSION_BYTES);
  plain.writeBigUInt64BE(BigInt(version));
  const sealed = Buffer.concat([cipher.update(plain), cipher.final()]);
  return `${PREFIX}${Buffer.concat([nonce, sealed, cipher.getAuthTag()]).toString("base64url")}`;
}

/** The version in a token this server made for exactly this reader, stream and connection; null for any other. */
export function openClientEventToken(key: Buffer, binding: ClientEventTokenBinding, token: string): number | null {
  const bytes = Buffer.from(token.slice(PREFIX.length), "base64url");
  if (!isClientEventToken(token) || bytes.length !== NONCE_BYTES + VERSION_BYTES + TAG_BYTES) {
    return null;
  }
  const decipher = createDecipheriv(CIPHER, key, bytes.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
  decipher.setAAD(boundTo(binding));
  decipher.setAuthTag(bytes.subarray(NONCE_BYTES + VERSION_BYTES));
  try {
    const plain = Buffer.concat([
      decipher.update(bytes.subarray(NONCE_BYTES, NONCE_BYTES + VERSION_BYTES)),
      decipher.final(),
    ]);
    return Number(plain.readBigUInt64BE());
  } catch {
    return null;
  }
}
