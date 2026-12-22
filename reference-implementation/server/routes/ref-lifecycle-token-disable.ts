// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type PersonScope, ownPersonScope } from "../person-scope.ts";
import type { ReadAuthority } from "../read-authority.ts";
import type { PdppErrorFn } from "./_route-contract.ts";

interface DisableRequest {
  body?: unknown;
  readAuthority?: ReadAuthority;
}
interface DisableResponse {
  send: (body?: unknown) => unknown;
  status: (code: number) => DisableResponse;
}
type DisableMiddleware = (...args: never[]) => unknown;
interface DisableRouteApp {
  post: (
    path: string,
    ...handlers: [DisableMiddleware, DisableMiddleware, (req: DisableRequest, res: DisableResponse) => Promise<unknown>]
  ) => unknown;
}

const isText = (value: unknown): value is string => typeof value === "string" && value !== "";

/**
 * The owner reports a leaked app token, or every token an app holds for one grant: it stops working for grant history
 * and erasure reports, and nothing else changes. The answer is the same for a token or grant this server never issued
 * and for another person's.
 */
export function mountRefLifecycleTokenDisable(
  app: DisableRouteApp,
  ctx: {
    disableLifecycleToken: (token: string, owner: PersonScope) => Promise<void>;
    disableLifecycleTokensOfGrant: (grantId: string, clientId: string, owner: PersonScope) => Promise<void>;
    handleError: (res: unknown, err: unknown) => void;
    pdppError: PdppErrorFn;
    requireOwnerSession: DisableMiddleware;
    requireReadAuthority: DisableMiddleware;
  }
): void {
  app.post(
    "/_ref/grants/lifecycle-token/disable",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: DisableRequest, res: DisableResponse) => {
      try {
        const owner = ownPersonScope(req);
        const { client_id: clientId, grant_id: grantId, token } = (req.body ?? {}) as Record<string, unknown>;
        if (isText(token) && clientId === undefined && grantId === undefined) {
          await ctx.disableLifecycleToken(token, owner);
        } else if (isText(grantId) && isText(clientId) && token === undefined) {
          await ctx.disableLifecycleTokensOfGrant(grantId, clientId, owner);
        } else {
          return ctx.pdppError(res, 400, "invalid_request", "Send either token, or grant_id and client_id");
        }
        return res.status(204).send();
      } catch (err) {
        return ctx.handleError(res, err);
      }
    }
  );
}
