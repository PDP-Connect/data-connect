// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Wire validation and dispatch for the Core grant lifecycle operation, independent of HTTP and SQL. */
export type LifecycleReport =
  | { readonly kind: "received" | "completed"; readonly instructionId: string; readonly reportedAt: string }
  | {
      readonly kind: "retained";
      readonly instructionId: string;
      readonly reportedAt: string;
      readonly retainedUntil: string;
      readonly retentionBasis?: string;
      readonly retentionScope?: string;
    };

export type LifecycleAction =
  | { readonly kind: "query" }
  | { readonly kind: "delete"; readonly reportedAt?: string }
  | LifecycleReport;

export interface LifecycleRequest {
  readonly grantIds: readonly string[];
  readonly action: LifecycleAction;
  readonly token?: string;
  readonly hint?: "access_token" | "refresh_token";
  readonly clientId?: string;
  readonly clientAssertion?: string;
  readonly clientAssertionType?: string;
}

export type LifecycleEntry =
  | { readonly grant_id: string; readonly error: "invalid_grant" | "current_authentication_required" | "invalid_instruction" }
  | ({
      readonly grant_id: string;
      readonly assessed_at: string;
    } & (
      | { readonly read_state: "active" | "window_closed" }
      | { readonly read_state: "expired" | "revoked"; readonly ended_at: string }
    ) & (
      | { readonly held_data: "permitted" }
      | {
          readonly held_data: "erase";
          readonly erasure: {
            readonly instruction_id: string;
            readonly accepted_at: string;
            readonly effective_at: string;
            readonly stop_use_by: string;
          };
        }
    ));

type InvalidRequest = { readonly status: 400; readonly body: { readonly error: "invalid_request"; readonly error_description: string } };
type AuthFailure = { readonly status: 401; readonly body: { readonly error: "invalid_client" | "invalid_token" } };
type Unavailable = { readonly status: 503; readonly body: { readonly error: "temporarily_unavailable" }; readonly retryAfterSeconds: number };
export type LifecycleResult =
  | { readonly status: 200; readonly body: { readonly grants: readonly LifecycleEntry[] } }
  | InvalidRequest
  | AuthFailure
  | Unavailable;

const bad = (description: string): InvalidRequest => ({
  status: 400,
  body: { error: "invalid_request", error_description: description },
});
export const LIFECYCLE_SUCCESS_HEADERS = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
  "Content-Type": "application/json",
} as const;

const SINGLE_FIELDS = [
  "token",
  "token_type_hint",
  "client_id",
  "client_assertion",
  "client_assertion_type",
  "client_secret",
  "report",
  "instruction_id",
  "reported_at",
  "retained_until",
  "retention_basis",
  "retention_scope",
  "pdpp_disposition",
] as const;

function dateTime(value: string): number | undefined {
  const parts = /^(\d{4})-(\d{2})-(\d{2})[Tt](?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts) return undefined;
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > (monthDays[month - 1] ?? 0)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
}

/** The epoch time of a reported moment, or undefined when it is no date-time or lies after the request. */
export function parseReportedAt(value: string, requestTimeMs: number): number | undefined {
  const time = dateTime(value);
  return time === undefined || time > requestTimeMs ? undefined : time;
}

/** Pass the decoded form, preserving repeated grant_id keys, and the receipt time captured at ingress. */
export function parseLifecycleRequest(form: URLSearchParams, requestTimeMs: number): LifecycleRequest | InvalidRequest {
  const grantIds = form.getAll("grant_id");
  if (grantIds.length === 0 || grantIds.some((id) => id.trim() === "")) return bad("grant_id is required");
  for (const field of SINGLE_FIELDS) {
    if (form.getAll(field).length > 1) return bad(`${field} must not repeat`);
  }
  const read = (field: (typeof SINGLE_FIELDS)[number]): string | undefined => form.get(field) ?? undefined;
  const token = read("token");
  const hint = read("token_type_hint");
  if (hint !== undefined && hint !== "access_token" && hint !== "refresh_token") return bad("Invalid token_type_hint");
  const clientId = read("client_id");
  const clientAssertion = read("client_assertion");
  const clientAssertionType = read("client_assertion_type");
  const report = read("report");
  const disposition = read("pdpp_disposition");
  if (disposition !== undefined && disposition !== "delete") return bad("pdpp_disposition must be delete");
  if (report !== undefined && report !== "received" && report !== "completed" && report !== "retained") return bad("Invalid report");
  if (report !== undefined && disposition !== undefined) return bad("Send report or pdpp_disposition, not both");
  const write = report !== undefined || disposition !== undefined;
  if (write && grantIds.length !== 1) return bad("A write names exactly one grant");

  const instructionId = read("instruction_id");
  const reportedAt = read("reported_at");
  const retainedUntil = read("retained_until");
  const retentionBasis = read("retention_basis");
  const retentionScope = read("retention_scope");
  if (report === undefined && instructionId !== undefined) return bad("instruction_id is accepted only with a report");
  if (!write && reportedAt !== undefined) return bad("reported_at is accepted only with a write");
  if (report !== "retained" && (retainedUntil !== undefined || retentionBasis !== undefined || retentionScope !== undefined)) {
    return bad("Retention fields are accepted only with a retained report");
  }
  const reportedAtMs = reportedAt === undefined ? undefined : parseReportedAt(reportedAt, requestTimeMs);
  if (reportedAt !== undefined && reportedAtMs === undefined) {
    return bad("reported_at must be a date-time no later than the request");
  }
  let action: LifecycleAction = { kind: "query" };
  if (disposition === "delete") {
    action = { kind: "delete", ...(reportedAt === undefined ? {} : { reportedAt }) };
  }
  if (report !== undefined) {
    if (instructionId === undefined || instructionId.trim() === "" || reportedAt === undefined || reportedAtMs === undefined) {
      return bad("A report requires instruction_id and reported_at");
    }
    if (report === "retained") {
      if (retainedUntil === undefined) return bad("A retained report requires retained_until");
      const retainedUntilMs = dateTime(retainedUntil);
      if (retainedUntilMs === undefined && retainedUntil !== "unknown" && !/^event:\s*\S/u.test(retainedUntil)) {
        return bad("retained_until must be a date-time, event:<text>, or unknown");
      }
      if (retainedUntilMs !== undefined && retainedUntilMs < reportedAtMs) return bad("retained_until is earlier than reported_at");
      action = {
        kind: report,
        instructionId,
        reportedAt,
        retainedUntil,
        ...(retentionBasis === undefined ? {} : { retentionBasis }),
        ...(retentionScope === undefined ? {} : { retentionScope }),
      };
    } else {
      action = { kind: report, instructionId, reportedAt };
    }
  }
  return {
    grantIds,
    action,
    ...(token === undefined ? {} : { token }),
    ...(hint === undefined ? {} : { hint }),
    ...(clientId === undefined ? {} : { clientId }),
    ...(clientAssertion === undefined ? {} : { clientAssertion }),
    ...(clientAssertionType === undefined ? {} : { clientAssertionType }),
  };
}

export interface LifecycleCredential {
  readonly kind: "public" | "confidential";
}

export interface LifecycleDependencies<Credential extends LifecycleCredential> {
  /**
   * Request authentication only: established OAuth/DPoP verifier tests, token identity/digest/disable lookup.
   * For public credentials it must accept known retired tokens for query identity, without granting write authority.
   * Reject ignored supplied credentials and wrong client binding; never persist or log form credentials.
   */
  authenticate: (request: LifecycleRequest) => Promise<{ readonly credential: Credential } | InvalidRequest | AuthFailure | Unavailable>;
  /**
   * The store owns a single ordered transaction for this request. Recheck currentness, grant coverage,
   * disablement and write authority inside it. Build every entry before committing any first-return record;
   * a request-level refusal must not record that an instruction was returned. Deduplicate state changes,
   * not responses: the output retains the exact order and multiplicity of requested identifiers.
   */
  assessOrdered: (
    grantIds: readonly string[],
    action: LifecycleAction,
    credential: Credential,
    requestTimeMs: number,
  ) => Promise<{ readonly grants: readonly LifecycleEntry[] } | AuthFailure | Unavailable>;
}

export async function executeAsGrantLifecycle<Credential extends LifecycleCredential>(
  form: URLSearchParams,
  requestTimeMs: number,
  dependencies: LifecycleDependencies<Credential>,
): Promise<LifecycleResult> {
  const request = parseLifecycleRequest(form, requestTimeMs);
  if ("status" in request) return request;
  const authentication = await dependencies.authenticate(request);
  if ("status" in authentication) return authentication;
  const { credential } = authentication;
  if (credential.kind === "public" && request.grantIds.length !== 1) return bad("A public client names exactly one grant");
  const result = await dependencies.assessOrdered(request.grantIds, request.action, credential, requestTimeMs);
  if ("status" in result) return result;
  const { grants } = result;
  if (grants.length !== request.grantIds.length ||
    request.grantIds.some((id, index) => grants[index]?.grant_id !== id)) {
    return { status: 503, body: { error: "temporarily_unavailable" }, retryAfterSeconds: 300 };
  }
  return { status: 200, body: { grants } };
}
