// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type AppAccess, type AppAccessSourceIdentity, appAccessConnectorKey, connectorDisplayNamesFromManifests, jsonObject } from "../../lib/app-access.ts";
import {
  AppAccessRemovalError,
  ENDING_DISPOSITION_REQUIRED,
  removeAppAccess,
  type RemoveAppAccessInput,
} from "../../lib/remove-app-access.ts";
import { listConnectQuestionSources } from "../connect-question-sources.ts";
import type { PersonScope } from "../person-scope.ts";
import { readOwnerGrantLifecycles } from "../stores/grant-lifecycle-storage.ts";
import type { MiddlewareHandler, PdppErrorFn } from "./_route-contract.ts";

interface Request {
  body?: unknown;
  query?: Readonly<Record<string, unknown>>;
  headers: Readonly<Record<string, string | string[] | undefined>>;
  tokenInfo?: { subject_id?: string | null };
}
interface Response {
  json: (body: unknown) => unknown;
}
type Handler = (req: Request, res: Response) => Promise<unknown>;
interface App {
  get: (path: string, ...handlers: (MiddlewareHandler | Handler)[]) => unknown;
  post: (path: string, ...handlers: (MiddlewareHandler | Handler)[]) => unknown;
}
export interface AppAccessRouteContext {
  requireOwnerSession: MiddlewareHandler;
  requireReadAuthority: MiddlewareHandler;
  ownerSubjectId: (req: Request) => string;
  ownerScope: (req: Request) => PersonScope;
  list: (subjectId: string) => AppAccess[] | Promise<AppAccess[]>;
  listRegisteredConnectorManifests: () => Promise<{ data: readonly { connector_id: string; display_name?: string | null }[] }>;
  warn: (error: unknown, message: string) => void;
  endAccess: (
    scope: PersonScope,
    ids: { grantIds: string[]; packageIds: string[] },
    context: { endedBy: "owner"; request_id?: string; ownerErasureSubjectId?: string },
  ) => Promise<{ ended_grant_ids: string[]; event_failures?: unknown[] }>;
  getPackage: (id: string, scope: PersonScope) => Promise<Record<string, unknown> | null>;
  applyRevokeSideEffects: (id: string) => Promise<void>;
  pdppError: PdppErrorFn;
  handleError: (res: unknown, error: unknown) => void;
}

function parseInput(raw: unknown): RemoveAppAccessInput {
  const body = jsonObject(raw);
  if (body.pdpp_disposition !== "keep" && body.pdpp_disposition !== "delete") {
    throw new AppAccessRemovalError(ENDING_DISPOSITION_REQUIRED);
  }
  if (
    !Array.isArray(body.client_ids) ||
    !body.client_ids.length ||
    body.client_ids.some((id) => typeof id !== "string" || !id.trim())
  ) {
    throw new AppAccessRemovalError("client_ids must be a nonempty list of registration ids");
  }
  const input: RemoveAppAccessInput = {
    client_ids: body.client_ids as string[],
    pdpp_disposition: body.pdpp_disposition,
  };
  if (body.source !== undefined) {
    const source = jsonObject(body.source);
    if (
      !(source.kind === "connector" || source.kind === "provider_native") ||
      typeof source.id !== "string" ||
      !source.id ||
      !(source.connector_id === null || typeof source.connector_id === "string") ||
      !(source.connection_id === null || typeof source.connection_id === "string")
    ) {
      throw new AppAccessRemovalError("source must be a complete app access source identity");
    }
    input.source = source as unknown as AppAccessSourceIdentity;
  }
  return input;
}

export function mountRefAppAccess(app: App, ctx: AppAccessRouteContext): void {
  app.get("/_ref/app-access/connect-questions", ctx.requireOwnerSession, ctx.requireReadAuthority, async (req: Request, res: Response) => {
    try {
      const clientId = req.query?.client_id;
      if (typeof clientId !== "string" || !clientId) {
        return ctx.pdppError(res, 400, "invalid_request", "A client id is required.");
      }
      return res.json({ data: await listConnectQuestionSources(ctx.ownerScope(req), clientId, req.query ?? {}) });
    } catch (error) {
      return ctx.handleError(res, error);
    }
  });
  app.get("/_ref/app-access", ctx.requireOwnerSession, async (req: Request, res: Response) => {
    try {
      const apps = await ctx.list(ctx.ownerSubjectId(req));
      if (apps.some((registration) => registration.sources.length)) {
        const manifests = await ctx.listRegisteredConnectorManifests().catch((error: unknown) => {
          ctx.warn(error, "Could not read installed connector names for app access");
          return null;
        });
        const names = connectorDisplayNamesFromManifests(manifests?.data ?? []);
        for (const registration of apps) {
          for (const row of registration.sources) {
            const key = appAccessConnectorKey(row.source);
            const name = key && names.get(key);
            if (name) {
              row.connector_display_name = name;
            }
          }
        }
      }
      // Opt-in owner-only evidence for exactly the registrations named.
      const rawClients = req.query?.client_id;
      const clients = new Set((Array.isArray(rawClients) ? rawClients : [rawClients]).filter((value): value is string => typeof value === "string" && value.length > 0));
      if (req.query?.include === "endings" && clients.size > 0) {
        const selected = apps.filter(entry => clients.has(entry.client_id));
        const grantIds = [...new Set(selected.flatMap(entry => entry.sources.flatMap(source => source.grant_ids)))];
        const lifecycles = await readOwnerGrantLifecycles(grantIds, ctx.ownerScope(req));
        return res.json({
          object: "list",
          data: apps.map(entry => clients.has(entry.client_id) ? {
            ...entry,
            lifecycle_by_grant: Object.fromEntries([...new Set(entry.sources.flatMap(source => source.grant_ids))].flatMap(id => {
              const lifecycle = lifecycles.get(id);
              return lifecycle === undefined ? [] : [[id, lifecycle] as const];
            })),
          } : entry),
          has_more: false,
        });
      }
      return res.json({
        object: "list",
        data: apps,
        has_more: false,
      });
    } catch (err) {
      return ctx.handleError(res, err);
    }
  });
  app.post("/_ref/app-access/remove", ctx.requireOwnerSession, async (req: Request, res: Response) => {
    try {
      const input = parseInput(req.body);
      const requestId = req.headers["x-request-id"];
      const context = typeof requestId === "string" ? { request_id: requestId } : {};
      const subjectId = ctx.ownerSubjectId(req);
      const personScope = ctx.ownerScope(req);
      return res.json(
        await removeAppAccess(input, {
          list: async () => ctx.list(subjectId),
          authorizePackage: async (id) => {
            const pkg = await ctx.getPackage(id, personScope);
            const ownedGrants = new Set(
              (await ctx.list(subjectId)).flatMap((entry) =>
                entry.sources.flatMap((source) => source.grant_ids),
              ),
            );
            if (
              !pkg ||
              pkg.subject_id !== subjectId ||
              !input.client_ids.includes(String(pkg.client_id)) ||
              !Array.isArray(pkg.children) ||
              pkg.children.some((child) => !ownedGrants.has(String(jsonObject(child).grant_id)))
            ) {
              throw new AppAccessRemovalError("Package contains permissions outside this owner", 403);
            }
          },
          endAccess: async (ids) => {
            const ended = await ctx.endAccess(personScope, ids, {
              ...context,
              endedBy: "owner",
              ...(input.pdpp_disposition === "delete" ? { ownerErasureSubjectId: subjectId } : { ownerKeepGrantIds: "all" as const }),
            });
            // The access has ended; a failed audit write or hook is logged, never reported as a failed removal.
            for (const failure of ended.event_failures ?? []) {
              ctx.warn(failure, "app removal ended access but an audit event was not written");
            }
            for (const id of ended.ended_grant_ids) {
              try {
                await ctx.applyRevokeSideEffects(id);
              } catch (error) {
                // Best-effort, as in the single-grant route. Log which grant and what kind of failure, never the
                // error's message or body, which can carry token or provider detail.
                ctx.warn(
                  { error_class: error instanceof Error ? error.name : typeof error, grant_id: id },
                  "app removal ended a grant but its revoke hook failed",
                );
              }
            }
            return ended;
          },
        }),
      );
    } catch (err) {
      if (err instanceof AppAccessRemovalError) {
        return ctx.pdppError(
          res,
          err.status,
          err.status === 403 ? "permission_error" : "invalid_request",
          err.message,
        );
      }
      return ctx.handleError(res, err);
    }
  });
}
