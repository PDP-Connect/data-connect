// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Owner-session route for the owner's answer to the question on a source's
// page: a sync wanted to delete most of what is stored, and DataConnect kept it.
//
//   POST /_ref/connections/:connectorInstanceId/requested-deletions
//   { "answer": "remove" | "keep", "decision_id": "<decision_id of the question>" }
//
// A time from an older page cannot distinguish simultaneous decisions.
// A changed question or a time alone needs a fresh read (409).
//
// Error taxonomy:
//   - foreign/unknown id -> connector_instance_not_found (404)
//   - malformed body -> invalid_request (400)

import { ownDataOwner, type ReadAuthority } from "../read-authority.ts";
import type { MiddlewareHandler, PdppErrorFn, RouteArg } from "./_route-contract.ts";

interface RouteRequest {
  readonly body?: unknown;
  readonly params: Readonly<Record<string, string>>;
  readonly readAuthority?: ReadAuthority;
}

interface RouteResponse {
  json: (body: unknown) => unknown;
  status: (code: number) => RouteResponse;
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>;

interface AppLike {
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike;
}

export interface MountRefConnectionRequestedDeletionsContext {
  answerHeldDeletions: (
    req: RouteRequest,
    answer: { connectorInstanceId: string; remove: boolean; decisionId: string }
  ) => Promise<number>;
  createTraceContext: () => { readonly request_id: string; readonly scenario_id: string; readonly trace_id: string };
  emitSpineEvent: (event: Record<string, unknown>) => Promise<unknown>;
  ensureRequestId: (res: RouteResponse) => string;
  handleError: (res: unknown, err: unknown) => void;
  pdppError: PdppErrorFn;
  requireOwnerSession: MiddlewareHandler;
  requireReadAuthority: MiddlewareHandler;
  resolveOwnerConnectorNamespace: (
    req: unknown,
    connectorId: string | null,
    options: {
      readonly allowDefaultAccount: boolean;
      readonly allowStatuses: readonly string[];
      readonly connectorInstanceId: string;
      readonly ownerSubjectId: string;
    }
  ) => Promise<{ readonly connectorId: string; readonly connectorInstanceId: string }>;
  setReferenceTraceId: (res: RouteResponse, traceId: string) => void;
}

export function mountRefConnectionRequestedDeletions(
  app: AppLike,
  ctx: MountRefConnectionRequestedDeletionsContext
): void {
  app.post(
    "/_ref/connections/:connectorInstanceId/requested-deletions",
    ctx.requireOwnerSession,
    ctx.requireReadAuthority,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        const ownerSubjectId = ownDataOwner(req);
        const { connectorId, connectorInstanceId } = await ctx.resolveOwnerConnectorNamespace(req, null, {
          allowDefaultAccount: false,
          allowStatuses: ["active", "paused"],
          connectorInstanceId: decodeURIComponent(req.params.connectorInstanceId as string),
          ownerSubjectId,
        });
        const { answer, decision_id: decisionId, shown_until: legacyTime } = (req.body ?? {}) as {
          answer?: unknown;
          decision_id?: unknown;
          shown_until?: unknown;
        };
        if (answer !== "remove" && answer !== "keep") {
          ctx.pdppError(res, 400, "invalid_request", "Choose “Remove them” or “Keep them”.");
          return;
        }
        if (!decisionId && legacyTime) {
          ctx.pdppError(res, 409, "invalid_request", "Reload the source page and check the records before answering.");
          return;
        }
        if (typeof decisionId !== "string" || !decisionId) {
          ctx.pdppError(res, 400, "invalid_request", "The answer needs the decision_id from the source page.");
          return;
        }
        const covered = await ctx.answerHeldDeletions(req, {
          connectorInstanceId,
          decisionId,
          remove: answer === "remove",
        });
        if (!covered) {
          ctx.pdppError(res, 409, "invalid_request", "The records changed. Reload the source page before answering.");
          return;
        }
        const trace = ctx.createTraceContext();
        const requestId = ctx.ensureRequestId(res);
        ctx.setReferenceTraceId(res, trace.trace_id);
        await ctx.emitSpineEvent({
          actor_id: ownerSubjectId,
          actor_type: "owner_session",
          data: { answer, connection_id: connectorInstanceId, connector_id: connectorId, record_count: covered },
          event_type: "owner.connection.requested_deletions_answered",
          object_id: connectorInstanceId,
          object_type: "connection",
          request_id: requestId,
          scenario_id: trace.scenario_id,
          status: "succeeded",
          subject_id: ownerSubjectId,
          subject_type: "subject",
          trace_id: trace.trace_id,
        });
        res.status(200).json({
          answer,
          connection_id: connectorInstanceId,
          object: "owner_connection_requested_deletions",
          record_count: covered,
        });
      } catch (err) {
        ctx.handleError(res, err);
      }
    }
  );
}
