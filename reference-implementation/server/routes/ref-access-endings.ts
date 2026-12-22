// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { jsonObject } from "../../lib/app-access.ts";
import {
  endOwnerAccess,
  OwnerEndingError,
  type OwnerEndingInput,
  type OwnerGrantRecord,
  reviewOwnerEnding,
} from "../../operations/as-owner-endings/index.ts";
import type { PersonScope } from "../person-scope.ts";
import { readOwnerGrantLifecycles } from "../stores/grant-lifecycle-storage.ts";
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
export interface AccessEndingsRouteContext {
  requireOwnerSession: MiddlewareHandler;
  requireReadAuthority: MiddlewareHandler;
  ownerScope: (req: Request) => PersonScope;
  listOwnerGrants: (scope: PersonScope) => Promise<readonly OwnerGrantRecord[]>;
  readSavedAnswers?: typeof readOwnerGrantLifecycles;
  endAccess: (
    scope: PersonScope,
    ids: { grantIds: readonly string[]; packageIds: readonly string[] },
    context: { endedBy: "owner"; request_id?: string; ownerErasureSubjectId?: string; ownerErasureGrantIds?: readonly string[]; ownerKeepGrantIds?: readonly string[] }
  ) => Promise<{ ended_grant_ids: string[]; event_failures?: unknown[] }>;
  applyRevokeSideEffects: (id: string) => Promise<void>;
  warn: (error: unknown, message: string) => void;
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
          return ctx.pdppError(res, error.code === "not_found" ? 404 : 400, error.code, error.message);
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
      const input = parseInput(query, query.grant_id);
      const scope = ctx.ownerScope(req);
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
        {
          listOwnerGrants: () => ctx.listOwnerGrants(scope),
          readCommittedAnswers: grantIds => (ctx.readSavedAnswers ?? readOwnerGrantLifecycles)(grantIds, scope),
          onReceiptReadFailed: error => ctx.warn(
            { error_class: error instanceof Error ? error.name : typeof error },
            "access ended but the deletion receipt could not be read"
          ),
          onRecheckFailed: (error) =>
            ctx.warn(
              { error_class: error instanceof Error ? error.name : typeof error },
              "access ended but the check for later approvals failed"
            ),
          endAccess: async ({ grantIds, packageIds, eraseGrantIds, keepGrantIds }) => {
            const ended = await ctx.endAccess(
              scope,
              { grantIds, packageIds },
              {
                endedBy: "owner",
                ...(keepGrantIds?.length && { ownerKeepGrantIds: keepGrantIds }),
                ...(typeof requestId === "string" && { request_id: requestId }),
                ...(eraseGrantIds.length > 0 && {
                  ownerErasureSubjectId: scope.personId,
                  ownerErasureGrantIds: eraseGrantIds,
                }),
              }
            );
            // The access has ended. A failed audit write or hook is logged and never reported as a failed ending.
            for (const failure of ended.event_failures ?? []) {
              ctx.warn(failure, "access ended but an audit event was not written");
            }
            for (const id of ended.ended_grant_ids) {
              try {
                await ctx.applyRevokeSideEffects(id);
              } catch (error) {
                // Only the kind of failure: its message or body can carry token or provider detail.
                ctx.warn(
                  { error_class: error instanceof Error ? error.name : typeof error, grant_id: id },
                  "access ended but a grant's revoke hook failed"
                );
              }
            }
          },
        }
      );
    })
  );
}
