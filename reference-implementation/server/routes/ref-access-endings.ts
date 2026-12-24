// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { jsonObject } from "../../lib/app-access.ts";
import {
  endOwnerAccess,
  OwnerEndingError,
  type OwnerEndingInput,
  reviewOwnerEnding,
} from "../../operations/as-owner-endings/index.ts";
import { ownerEndingDependencies, type OwnerEndingHost } from "../owner-ending-host.ts";
import type { PersonScope } from "../person-scope.ts";
import type { MiddlewareHandler, PdppErrorFn } from "./_route-contract.ts";

interface Request {
  body?: unknown;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  query?: Readonly<Record<string, unknown>>;
}
interface Response {
  json: (body: unknown) => unknown;
  setHeader: (name: string, value: string) => unknown;
}
type Handler = (req: Request, res: Response) => Promise<unknown>;
interface App {
  get: (path: string, ...handlers: (MiddlewareHandler | Handler)[]) => unknown;
  post: (path: string, ...handlers: (MiddlewareHandler | Handler)[]) => unknown;
}
export interface AccessEndingsRouteContext extends OwnerEndingHost {
  requireOwnerSession: MiddlewareHandler;
  requireReadAuthority: MiddlewareHandler;
  ownerScope: (req: Request) => PersonScope;
  /** Every client id of one of the person's hosted app documents; `not_found` for a document that is not theirs. */
  documentClientIds: (documentId: string, scope: PersonScope) => Promise<readonly string[]>;
  pdppError: PdppErrorFn;
  handleError: (res: unknown, error: unknown) => void;
}

const ACTIONS = ["revoke", "disconnect_client", "decommission"] as const;

function parseInput(raw: Readonly<Record<string, unknown>>, grantIds: unknown): OwnerEndingInput {
  const action = ACTIONS.find((name) => name === raw.action);
  if (!action) throw new OwnerEndingError("invalid_request", `action must be one of ${ACTIONS.join(", ")}`);
  const ids = grantIds === undefined ? [] : Array.isArray(grantIds) ? grantIds : [grantIds];
  if (!ids.every((id): id is string => typeof id === "string" && id !== "")) {
    throw new OwnerEndingError("invalid_request", "Each grant id must be a nonempty string");
  }
  return {
    action,
    ...(ids.length > 0 && { grant_ids: ids }),
    ...(typeof raw.client_id === "string" && { client_id: raw.client_id }),
  };
}

/**
 * The owner's one way to end any part of the access they gave: named grants, one app, or everything before this server
 * is shut down. The review lists what the action covers; the commit needs a choice for each grant in it.
 */
export function mountRefAccessEndings(app: App, ctx: AccessEndingsRouteContext): void {
  const answer =
    (run: (req: Request) => Promise<unknown>): Handler =>
    async (req, res) => {
      try {
        return res.json(await run(req));
      } catch (error) {
        if (error instanceof OwnerEndingError) {
          return ctx.pdppError(res, error.code === "not_found" ? 404 : 400, error.code, error.message, error.param);
        }
        if (jsonObject(error).code === "not_found" && error instanceof Error) {
          return ctx.pdppError(res, 404, "not_found", error.message);
        }
        if (jsonObject(error).code === "grant_lifecycle_history_unavailable") {
          res.setHeader("Retry-After", "60");
          return ctx.pdppError(res, 503, "temporarily_unavailable", "Grant lifecycle history is unavailable");
        }
        return ctx.handleError(res, error);
      }
    };

  app.get(
    "/_ref/access-endings/review",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    answer(async (req) => {
      const query = req.query ?? {};
      const parsed = parseInput(query, query.grant_id);
      const scope = ctx.ownerScope(req);
      const input =
        parsed.action === "disconnect_client" && typeof query.document_id === "string"
          ? { ...parsed, client_ids: await ctx.documentClientIds(query.document_id, scope) }
          : parsed;
      const grants = await reviewOwnerEnding(input, { listOwnerGrants: () => ctx.listOwnerGrants(scope) });
      return { object: "access_ending_review", action: input.action, grants };
    })
  );

  app.post(
    "/_ref/access-endings",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    answer(async (req) => {
      const body = jsonObject(req.body);
      const input = parseInput(body, body.grant_ids);
      const scope = ctx.ownerScope(req);
      const requestId = req.headers["x-request-id"];
      return await endOwnerAccess(
        { ...input, dispositions: jsonObject(body.dispositions) },
        ownerEndingDependencies(ctx, scope, typeof requestId === "string" ? requestId : null)
      );
    })
  );
}
