// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { type AppAccess, appAccessConnectorKey, connectorDisplayNamesFromManifests } from "../../lib/app-access.ts";
import { listConnectQuestionSources } from "../connect-question-sources.ts";
import type { PersonScope } from "../person-scope.ts";
import { readOwnerGrantLifecycles } from "../stores/grant-lifecycle-storage.ts";
import type { MiddlewareHandler, PdppErrorFn } from "./_route-contract.ts";

interface Request {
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
}
export interface AppAccessRouteContext {
  requireOwnerSession: MiddlewareHandler;
  requireReadAuthority: MiddlewareHandler;
  ownerSubjectId: (req: Request) => string;
  ownerScope: (req: Request) => PersonScope;
  list: (subjectId: string) => AppAccess[] | Promise<AppAccess[]>;
  listRegisteredConnectorManifests: () => Promise<{ data: readonly { connector_id: string; display_name?: string | null }[] }>;
  warn: (error: unknown, message: string) => void;
  pdppError: PdppErrorFn;
  handleError: (res: unknown, error: unknown) => void;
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

}
