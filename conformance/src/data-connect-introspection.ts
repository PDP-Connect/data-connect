// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The resource server's introspection lookups, as the suite's ResourceIntrospectionFacet.
//
// Data Connect's resource server sends each bearer it must resolve to the endpoint named by its
// `rsIntrospectionEndpoint` server option. The launcher sets that to a recorder
// (scripts/introspection-recorder.mjs), which forwards every lookup to the authorization server's
// `/introspect` and keeps what it saw. This module reads that record back and joins it with the
// protected requests the alias relay handled:
//
// - a lookup belongs to the protected request whose forwarding window (relay sent it to the product
//   until the product's whole answer arrived) contains the lookup's arrival; a lookup inside no
//   window, or inside two, belongs to none (inbound 0);
// - `tokenMatched` compares the SHA-256 of the looked-up token with that of the request's bearer;
// - `authenticated` is the AS's own decision: Data Connect's AS answers 401 when the caller's Basic
//   credentials fail, so any other answer to a lookup that carried Authorization was authenticated.
//
// Answer changes are made by the recorder on the AS's real answer. It refuses the changes Data
// Connect's answer cannot carry faithfully (see UNSUPPORTED_CHANGE). The resource server has no
// controllable clock, so `advance` waits in real time: Data Connect's resource server keeps no
// positive cache, so a wait is the only honest way to let one age.

import { createHash } from "node:crypto";
import type {
  CapturedRequest,
  IntrospectionAnswerChange,
  ResourceIntrospectionCall,
  ResourceIntrospectionFacet,
  ResourceProtectedRequest,
} from "@pdpp/conformance-suite";
import { captureBodyShape, stop } from "@pdpp/conformance-suite";
import type { AliasRelay, RelayExchange } from "./data-connect-relay.ts";

export interface IntrospectionRecorderConfig {
  /** The per-run control secret the launcher generated. */
  readonly secret: string;
  /** Loopback origin of the recorder, e.g. http://127.0.0.1:5123. */
  readonly url: string;
}

/** One lookup as the recorder keeps it. */
interface RecordedCall {
  readonly answer: unknown;
  readonly answerLength: number;
  readonly atMs: number;
  readonly headerNames: readonly string[];
  readonly method: string;
  readonly receivedAtMs?: number;
  readonly requestMedia?: string;
  readonly seq: number;
  readonly status: number;
  readonly tokenSha256: string | null;
  readonly upstreamStatus: number;
}

/** Why a change the suite asks for is not made on Data Connect's answer. */
const UNSUPPORTED_CHANGE: Readonly<Record<string, string>> = {
  binding:
    "A cooperating authorization server change to the answer's instance bindings: Data Connect's answer carries its storage binding in a product member (grant_storage_binding), not as Core instance bindings, so this target does not rewrite it",
  "owner-subject":
    "An independently provisioned second owner subject for the owner-subject answer change: this target provisions one owner",
  "grant-version":
    "A cooperating authorization server change to the grant's version, source kind or declaration revision: Data Connect's resource server rebuilds those from the answer's PDPP context, so changing only the granted detail would test the product's consistency check instead",
};

type Json = Record<string, unknown>;
const object = (value: unknown): Json =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {};
const rows = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** The streams of the answer's single authorization detail. Data Connect puts them on the detail itself. */
function grantedStreams(answer: Json): readonly Json[] | undefined {
  const [first] = rows(answer.authorization_details);
  if (first === undefined) {
    return undefined;
  }
  const detail = object(first);
  return rows(object(detail.grant).streams ?? detail.streams).map(object);
}

type FloorProblem = NonNullable<ResourceIntrospectionCall["floorProblems"]>[number];

function floorProblems(streams: readonly Json[] | undefined): readonly FloorProblem[] {
  return (streams ?? []).flatMap<FloorProblem>((entry) => {
    const { name, required_fields: fields } = entry;
    if (typeof name !== "string" || !Array.isArray(fields)) {
      return [];
    }
    if (fields.some((field) => typeof field !== "string")) {
      return [{ stream: name, kind: "non-string" as const }];
    }
    return new Set(fields).size < fields.length ? [{ stream: name, kind: "duplicate" as const }] : [];
  });
}

/** Facts decoded from the delivered answer, for in-process comparison only. Bindings are not decoded. */
function decodedContext(answer: Json): NonNullable<ResourceIntrospectionCall["context"]> {
  const streams = grantedStreams(answer);
  const pdpp = object(answer.pdpp);
  const [first] = rows(answer.authorization_details);
  const source = object(object(first).source);
  const grantId = answer.grant_id ?? pdpp.grant_id;
  return {
    bindings: [],
    hasGrant: streams !== undefined,
    grantMembersAbsent: !(Object.hasOwn(answer, "grant_id") || Object.hasOwn(answer, "authorization_details")),
    ...(typeof answer.subject_id === "string" ? { subject: answer.subject_id } : {}),
    ...(typeof answer.scope === "string" ? { ownerOperations: answer.scope.split(" ") } : {}),
    ...(typeof grantId === "string" ? { grantId } : {}),
    ...(typeof source.kind === "string" ? { sourceKind: source.kind } : {}),
    ...(streams
      ? {
          streamGrants: streams,
          streamNames: streams.map(({ name }) => name).filter((name): name is string => typeof name === "string"),
          streamFields: streams.flatMap(({ name, fields }) =>
            typeof name === "string" && Array.isArray(fields) && fields.every((field) => typeof field === "string")
              ? [{ name, fields: fields as string[] }]
              : []
          ),
        }
      : {}),
  };
}

function kindOf(answer: Json): ResourceIntrospectionCall["kind"] {
  const kind = answer.pdpp_token_kind;
  if (kind === undefined) {
    return "absent";
  }
  return kind === "client" || kind === "owner" ? kind : "other";
}

/** The protected request whose forwarding window alone contains this moment, or 0. */
function owningRequest(exchanges: readonly RelayExchange[], atMs: number): RelayExchange | undefined {
  const owners = exchanges.filter(({ forward }) => forward && forward.startMs <= atMs && atMs <= forward.endMs);
  return owners.length === 1 ? owners[0] : undefined;
}

export interface DataConnectIntrospection {
  readonly facet: ResourceIntrospectionFacet;
  /** Pull the recorder's new lookups. The relay calls this after each forwarded request. */
  readonly sync: () => Promise<void>;
}

export function dataConnectIntrospection(
  recorder: IntrospectionRecorderConfig,
  relay: () => AliasRelay | null,
  send: typeof fetch = fetch
): DataConnectIntrospection {
  const recorded: RecordedCall[] = [];
  let syncError: string | null = null;
  const control = async (path: string, init: RequestInit = {}): Promise<Response> =>
    send(`${recorder.url}${path}`, {
      ...init,
      headers: { "content-type": "application/json", "x-recorder-secret": recorder.secret, ...init.headers },
    });

  const sync = async (): Promise<void> => {
    try {
      const response = await control(`/control/calls?from=${recorded.length}`);
      if (!response.ok) {
        throw new Error(`the recorder answered ${response.status}`);
      }
      const { calls } = (await response.json()) as { calls: RecordedCall[] };
      recorded.push(...calls);
    } catch (error) {
      syncError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  };

  const exchanges = (): readonly RelayExchange[] => relay()?.exchanges() ?? [];

  const toCall = (entry: RecordedCall, all: readonly RelayExchange[]): ResourceIntrospectionCall => {
    const answer = object(entry.answer);
    const at = entry.atMs / 1000;
    const owner = owningRequest(all, entry.atMs);
    const hadAuthorization = entry.headerNames.includes("authorization");
    const authenticated =
      entry.upstreamStatus === 401 ? false : hadAuthorization && entry.upstreamStatus < 500 ? true : undefined;
    const request: CapturedRequest = {
      method: entry.method,
      url: "(introspection endpoint)",
      headerNames: entry.headerNames,
    };
    const problems = floorProblems(grantedStreams(answer));
    return {
      active: entry.status === 200 && answer.active === true,
      at,
      ...(authenticated === undefined ? {} : { authenticated }),
      body: captureBodyShape(entry.answer === null ? undefined : entry.answer, entry.answerLength > 0),
      ...(entry.status === 200 ? { context: decodedContext(answer) } : {}),
      ...(typeof answer.exp === "number" ? { expiresIn: Math.round(answer.exp - at) } : {}),
      ...(problems.length > 0 ? { floorProblems: problems } : {}),
      inbound: owner?.inbound ?? 0,
      kind: kindOf(answer),
      ...(entry.receivedAtMs === undefined ? {} : { receivedAt: entry.receivedAtMs / 1000 }),
      request,
      ...(entry.requestMedia ? { requestMedia: entry.requestMedia } : {}),
      status: entry.status,
      ...(owner?.bearerSha256 && entry.tokenSha256 ? { tokenMatched: owner.bearerSha256 === entry.tokenSha256 } : {}),
    };
  };

  const changeAnswer = async (token: string, change: IntrospectionAnswerChange, selector?: string): Promise<void> => {
    const response = await control("/control/answer", {
      method: "POST",
      body: JSON.stringify({ tokenSha256: sha256(token), change, ...(selector === undefined ? {} : { selector }) }),
    });
    if (response.status === 422) {
      const { reason } = (await response.json()) as { reason?: string };
      // The recorder is this adapter's own control, not the product: its 422 says the change cannot be carried.
      throw stop.control(
        `introspection.answer-change.${change}`,
        UNSUPPORTED_CHANGE[reason ?? ""] ?? `A cooperating authorization server change (${change})`
      );
    }
    if (!response.ok) {
      throw new Error(`The introspection recorder refused the ${change} change with HTTP ${response.status}.`);
    }
  };

  const facet: ResourceIntrospectionFacet = {
    // Data Connect's resource server has no clock control. A real wait moves its clock forward.
    advance: (seconds) => new Promise((resolve) => setTimeout(resolve, Math.max(0, seconds) * 1000)),
    answer: changeAnswer,
    restore: async (token) => {
      const response = await control("/control/restore", {
        method: "POST",
        body: JSON.stringify({ tokenSha256: sha256(token) }),
      });
      if (!response.ok) {
        throw new Error(`The introspection recorder refused to restore an answer with HTTP ${response.status}.`);
      }
    },
    calls: () => {
      if (syncError !== null) {
        throw stop.adapterError(
          `The recorder's record of the resource server's introspection lookups could not be read: ${syncError}`
        );
      }
      const all = exchanges();
      return recorded.map((entry) => toCall(entry, all));
    },
    requests: (): readonly ResourceProtectedRequest[] =>
      exchanges().map(({ atMs, inbound, path, status }) => ({ at: atMs / 1000, inbound, path, status })),
  };
  return { facet, sync };
}
