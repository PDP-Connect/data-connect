// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { RemovedConnectionRecordsService } from "../removed-connection-records.ts";
import type { PdppErrorFn, RouteArg } from "./_route-contract.ts";

interface Req {
  body?: unknown;
  tokenInfo?: { subject_id?: string | null };
}
interface Res {
  json(body: unknown): unknown;
  status(code: number): Res;
}
type Handler<Request extends Req, Response extends Res> = (req: Request, res: Response) => unknown | Promise<unknown>;
type Middleware<Request, Response> = (req: Request, res: Response, next: () => void) => unknown;
interface App<Request extends Req, Response extends Res> {
  get(
    path: string,
    ...args: (RouteArg<Handler<Request, Response>> | Middleware<Request, Response>)[]
  ): App<Request, Response>;
  post(
    path: string,
    ...args: (RouteArg<Handler<Request, Response>> | Middleware<Request, Response>)[]
  ): App<Request, Response>;
}

export interface MountOwnerRemovedConnectionRecordsContext<Request extends Req, Response extends Res> {
  handleError: (res: Response, err: Error) => void;
  ownerSubjectId: (req: Request) => string;
  pdppError: PdppErrorFn;
  requireOwner: Middleware<Request, Response>;
  requireToken: Middleware<Request, Response>;
  service: RemovedConnectionRecordsService;
}

/**
 * Records that outlived a removed connection, for the signed-in person only.
 * Every call is scoped to the owner subject of the token: the list, the Keep
 * choice and the delete never reach another person's removed connections.
 */
export function mountOwnerRemovedConnectionRecords<Request extends Req, Response extends Res>(
  app: App<Request, Response>,
  ctx: MountOwnerRemovedConnectionRecordsContext<Request, Response>
): void {
  const guarded = [ctx.requireToken, ctx.requireOwner] as const;
  const failure = (res: Response, err: unknown) =>
    ctx.handleError(res, err instanceof Error ? err : new Error(String(err)));
  const serviceFromBody = (req: Request): string | null => {
    const body = req.body as { connectorId?: unknown } | undefined;
    return body && typeof body.connectorId === "string" && body.connectorId ? body.connectorId : null;
  };

  app.get("/v1/owner/removed-connection-records", ...guarded, async (req: Request, res: Response) => {
    try {
      const listed = await ctx.service.list(ctx.ownerSubjectId(req));
      res.json({
        data: {
          connection_count: listed.connectionCount,
          record_count: listed.recordCount,
          services: listed.services.map((service) => ({
            connection_count: service.connectionCount,
            connection_ids: service.connectionIds,
            connector_id: service.connectorId,
            display_name: service.displayName,
            kept: service.kept,
            record_count: service.recordCount,
          })),
        },
        object: "removed_connection_records",
      });
    } catch (err) {
      failure(res, err);
    }
  });

  app.post("/v1/owner/removed-connection-records/keep", ...guarded, async (req: Request, res: Response) => {
    const connectorId = serviceFromBody(req);
    if (!connectorId) {
      ctx.pdppError(res, 400, "invalid_request", "body must be { connectorId }", null);
      return;
    }
    try {
      const kept = await ctx.service.keep(ctx.ownerSubjectId(req), connectorId);
      res.json({
        data: { connection_count: kept.keptConnectionCount, connector_id: connectorId },
        object: "removed_connection_records_kept",
      });
    } catch (err) {
      failure(res, err);
    }
  });

  app.post("/v1/owner/removed-connection-records/delete", ...guarded, async (req: Request, res: Response) => {
    const connectorId = serviceFromBody(req);
    if (!connectorId) {
      ctx.pdppError(res, 400, "invalid_request", "body must be { connectorId }", null);
      return;
    }
    try {
      const deleted = await ctx.service.deleteRecords(ctx.ownerSubjectId(req), connectorId);
      res.json({
        data: {
          connection_count: deleted.deletedConnectionCount,
          connector_id: connectorId,
          record_count: deleted.deletedRecordCount,
        },
        object: "removed_connection_records_deleted",
      });
    } catch (err) {
      failure(res, err);
    }
  });
}
