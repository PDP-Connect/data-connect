// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The stored name of an access token.
 *
 * `tokens.token_id` is `tki_` + the SHA-256 of the token first handed to the client. The token itself is never stored:
 * a presented token is hashed to find its row, and presenting the stored name finds nothing.
 *
 * Tokens issued before this rule were stored as they are, so hashing each once gives the name the server would have used.
 * The audit id, the owner's public id and the lifecycle digest are all this same SHA-256, so none of them changed.
 */
import { createHash } from "node:crypto";

const PREFIX = "tki_";
const TOKEN_ID = /^tki_[0-9a-f]{64}$/;

const sha256 = (value: string): Buffer => createHash("sha256").update(value).digest();

/** The stored name of the token a client presents. */
export function accessTokenIdOf(token: string): string {
  return `${PREFIX}${sha256(token).toString("hex")}`;
}

/** The digest a stored name carries: the lifecycle digest (hex) of the token it names. */
export function digestOfAccessTokenId(tokenId: string): string {
  if (!TOKEN_ID.test(tokenId)) {
    throw new Error("Not an access token id");
  }
  return tokenId.slice(PREFIX.length);
}

/** SHA-256 (base64url) of the token, from the token or from its stored name. */
export function accessTokenFingerprint(tokenOrId: string): string {
  const digest = TOKEN_ID.test(tokenOrId) ? Buffer.from(digestOfAccessTokenId(tokenOrId), "hex") : sha256(tokenOrId);
  return digest.toString("base64url");
}

/**
 * Shared by both spine append backends and auth event builders. Keep full
 * SHA-256 entropy, and never hash an already-normalized audit id again. A token and its stored id give the same audit id.
 */
export function deriveTokenAuditId(tokenId: string): string {
  return /^tokfp_[A-Za-z0-9_-]{43}$/.test(tokenId) ? tokenId : `tokfp_${accessTokenFingerprint(tokenId)}`;
}
