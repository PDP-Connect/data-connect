// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Core "Query model": a resource server validates request syntax, resolves the active grant, and authorizes the
 * stream, in that order. The token check answers a stream outside the grant with 403 before the route runs, so a
 * route that has syntax checks which need neither the grant nor the declaration leaves them here. The token check
 * calls it with the token's info when it is about to refuse the stream; the function throws the 400 to send instead.
 */
export const SYNTAX_BEFORE_GRANT_LOCAL = "pdpp.syntaxBeforeGrant";

export type SyntaxBeforeGrant = (tokenInfo: { pdpp_token_kind?: string | null }) => void;

/** The 400 that `check` throws, as the token check sends it; null when the request is well formed. */
export function syntaxRefusal(
  locals: Record<string, unknown> | undefined,
  tokenInfo: { pdpp_token_kind?: string | null }
): { code: string; message: string; param: string | null } | null {
  const check = locals?.[SYNTAX_BEFORE_GRANT_LOCAL];
  if (typeof check !== "function") {
    return null;
  }
  try {
    (check as SyntaxBeforeGrant)(tokenInfo);
    return null;
  } catch (error) {
    const { code, message, param } = error as { code?: string; message?: string; param?: string };
    if (code !== "invalid_request") {
      return null;
    }
    return { code, message: message ?? "Invalid request", param: param ?? null };
  }
}
