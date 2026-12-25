// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An app gives back a credential it holds (RFC 7009), and what that ends here (Core section 7, Revocation).
 *
 * A refresh token, current or already replaced, ends every grant its family covers. An access token ends itself, and its
 * grants only when no refresh token still covers them. The endings and the owner's conveyed choice commit in one
 * transaction (`endAppAccess`), so an interrupted request either did all of it or none of it, and a retry is safe.
 */
import {
  type RevocationRequest,
  type RevocationResult,
  refuseRevocation,
} from "../../operations/as-token-revocation/index.ts";
import { referenceQueries } from "../../lib/db.ts";
import { endAppAccess } from "../auth.ts";
import { hashOAuthRefreshToken } from "../oauth-substrate/primitives.ts";
import { personScopeFromBearer } from "../person-scope.ts";
import {
  authenticatesWrite,
  type GrantLifecycleContext,
  identifyToken,
  inOneTransaction,
  one,
  run,
  storedTokenId,
  type TokenRow,
  type Work,
} from "./grant-lifecycle-operation.ts";

export interface TokenRevocationContext
  extends Pick<GrantLifecycleContext, "clientMustAuthenticate"> {
  /** Verifies the app's signed assertion. Resolves to its client id, or throws. */
  readonly authenticateConfidentialClient: (request: RevocationRequest) => Promise<string | null>;
  /** Runs after commit, once for each grant this request ended. */
  readonly onGrantEnded: (grantId: string) => Promise<void>;
  /** The access has ended; what failed after that is logged, never answered as a failed revocation. */
  readonly warn: (detail: unknown, message: string) => void;
}

interface Ending {
  /** The request proved who the app is now, so the choice it conveys may be recorded. */
  readonly currentlyAuthenticated: boolean;
  readonly grantIds: readonly string[];
  readonly packageIds: readonly string[];
  readonly subjectId: string;
}

const DONE = { status: 200 } as const;
const NOT_THIS_CLIENT = refuseRevocation("invalid_grant", "The token was not issued to this client");
const DELETE_NEEDS_REFRESH_TOKEN = refuseRevocation(
  "invalid_request",
  "The access token has ended, but its grants have not; send pdpp_disposition=delete with the refresh token"
);
const CLIENT_NOT_AUTHENTICATED = refuseRevocation("invalid_client", "Client authentication failed");

/** The app this request speaks for, or null when it did not identify or authenticate itself as registered. */
async function presentingClient(
  request: RevocationRequest,
  ctx: TokenRevocationContext
): Promise<{ readonly clientId: string; readonly confidential: boolean } | null> {
  if (request.clientAssertion !== undefined || request.clientAssertionType !== undefined) {
    const clientId = await ctx.authenticateConfidentialClient(request).catch(() => null);
    return clientId ? { clientId, confidential: true } : null;
  }
  const { clientId } = request;
  if (!clientId || (await ctx.clientMustAuthenticate(clientId))) return null;
  return { clientId, confidential: false };
}

/** What the token covers. An access token a refresh token still covers, or one that covers no grant, is ended here. */
function* plan(
  request: RevocationRequest,
  client: { readonly clientId: string; readonly confidential: boolean },
  now: number
): Work<Ending | RevocationResult> {
  const { token } = request;
  const coverage = yield* identifyToken(token);
  const issued = coverage[0];
  const tokenId = yield* storedTokenId(token);
  if (!issued) {
    const own = yield* one<{ client_id: string; subject_id: string }>(referenceQueries.authGrantLifecycleReadOwnerToken, [tokenId]);
    if (!own) return DONE;
    if (own.client_id !== client.clientId) return NOT_THIS_CLIENT;
    yield* run(referenceQueries.authGrantLifecycleEndAccessToken, [tokenId, own.subject_id, own.client_id]);
    return DONE;
  }
  if (issued.client_id !== client.clientId) return NOT_THIS_CLIENT;
  if (issued.token_kind === "recovery_token") {
    return refuseRevocation("unsupported_token_type", "A grant history token reads no data and is not revoked here");
  }
  const access = issued.token_kind === "access_token";
  const row = access
    ? yield* one<TokenRow>(referenceQueries.authGrantLifecycleReadAccessToken, [tokenId])
    : yield* one<TokenRow>(referenceQueries.authGrantLifecycleReadRefreshToken, [hashOAuthRefreshToken(token)]);
  if (!row) return DONE;
  if (access) {
    const family = yield* one(referenceQueries.authGrantLifecycleFindCoveringRefreshFamily, [
      row.subject_id, row.client_id, new Date(now).toISOString(), row.grant_id, row.package_id, row.grant_id,
    ]);
    if (family) {
      yield* run(referenceQueries.authGrantLifecycleEndAccessToken, [tokenId, row.subject_id, row.client_id]);
      // Returning commits, so the token has ended when the app reads this. A repeat finds the same family and answers the same.
      return request.disposition?.kind === "delete" ? DELETE_NEEDS_REFRESH_TOKEN : DONE;
    }
  }
  return {
    currentlyAuthenticated: client.confidential || (yield* authenticatesWrite(token, coverage, now)),
    // Every grant the credential covers, also one that already ended: the owner's choice is about all of them.
    grantIds: coverage.filter((grant) => grant.current_status !== null).map((grant) => grant.grant_id),
    packageIds: row.package_id === null ? [] : [row.package_id],
    subjectId: row.subject_id,
  };
}

/** Throws when the ending could not be made durable; nothing has ended then, and the caller answers 503. */
export async function revokePresentedToken(
  request: RevocationRequest,
  requestTimeMs: number,
  ctx: TokenRevocationContext
): Promise<RevocationResult> {
  const client = await presentingClient(request, ctx);
  if (!client) return CLIENT_NOT_AUTHENTICATED;
  const planned = await inOneTransaction(() => plan(request, client, requestTimeMs));
  if ("status" in planned) return planned;
  const { currentlyAuthenticated, grantIds, packageIds, subjectId } = planned;
  const { disposition } = request;
  const ended = await endAppAccess(
    personScopeFromBearer({ subject_id: subjectId }),
    { grantIds, packageIds },
    {
      endedBy: "client",
      ...(currentlyAuthenticated && disposition?.kind === "delete" && {
        ownerErasureReportedAt: disposition.reportedAt ?? null,
        ownerErasureSubjectId: subjectId,
      }),
      ...(currentlyAuthenticated && disposition?.kind === "keep" && { ownerKeepGrantIds: "all" as const }),
    }
  );
  for (const failure of ended.event_failures) {
    ctx.warn({ error_class: failure instanceof Error ? failure.name : typeof failure }, "a token revocation ended access but an audit event was not written");
  }
  for (const grantId of ended.ended_grant_ids) {
    try {
      // biome-ignore lint/performance/noAwaitInLoops: the hooks run one grant at a time, as in the other endings.
      await ctx.onGrantEnded(grantId);
    } catch (error) {
      ctx.warn({ error_class: error instanceof Error ? error.name : typeof error, grant_id: grantId }, "a token revocation ended a grant but its hook failed");
    }
  }
  return DONE;
}
