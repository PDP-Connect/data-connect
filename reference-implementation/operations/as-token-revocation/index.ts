// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** Wire validation for an app giving back a credential (RFC 7009, Core section 7), independent of HTTP and SQL. */
import { parseReportedAt } from "../as-grant-lifecycle/index.ts";

export interface RevocationRequest {
  readonly clientAssertion?: string;
  readonly clientAssertionType?: string;
  readonly clientId?: string;
  /** The owner's choice about data the app already holds, as the app conveys it. Absent when the app sent none. */
  readonly disposition?: { readonly kind: "keep" } | { readonly kind: "delete"; readonly reportedAt?: string };
  readonly token: string;
}

type RevocationErrorCode = "invalid_request" | "invalid_client" | "invalid_grant" | "unsupported_token_type";
export interface RevocationRefusal {
  readonly body: { readonly error: RevocationErrorCode; readonly error_description: string };
  readonly status: 400 | 401;
}
export type RevocationResult = { readonly status: 200 } | RevocationRefusal;

const SINGLE_FIELDS = [
  "token",
  "token_type_hint",
  "client_id",
  "client_assertion",
  "client_assertion_type",
  "client_secret",
  "pdpp_disposition",
  "reported_at",
] as const;

export const refuseRevocation = (error: RevocationErrorCode, description: string): RevocationRefusal => ({
  body: { error, error_description: description },
  status: error === "invalid_client" ? 401 : 400,
});

/** `requestTimeMs` is the receipt time captured at ingress. An unknown `token_type_hint` is only a hint, so it is ignored. */
export function parseRevocationRequest(form: URLSearchParams, requestTimeMs: number): RevocationRequest | RevocationRefusal {
  const bad = (description: string) => refuseRevocation("invalid_request", description);
  for (const field of SINGLE_FIELDS) {
    if (form.getAll(field).length > 1) return bad(`${field} must not repeat`);
  }
  const read = (field: (typeof SINGLE_FIELDS)[number]): string | undefined => form.get(field) ?? undefined;
  const token = read("token");
  if (!token) return bad("token is required");
  if (read("client_secret") !== undefined) return refuseRevocation("invalid_client", "This server issues no client secrets");
  const choice = read("pdpp_disposition");
  if (choice !== undefined && choice !== "keep" && choice !== "delete") return bad("pdpp_disposition must be keep or delete");
  const reportedAt = read("reported_at");
  if (reportedAt !== undefined && choice !== "delete") return bad("reported_at is accepted only with pdpp_disposition=delete");
  if (reportedAt !== undefined && parseReportedAt(reportedAt, requestTimeMs) === undefined) {
    return bad("reported_at must be a date-time no later than the request");
  }
  const clientId = read("client_id");
  const clientAssertion = read("client_assertion");
  const clientAssertionType = read("client_assertion_type");
  return {
    token,
    ...(clientId === undefined ? {} : { clientId }),
    ...(clientAssertion === undefined ? {} : { clientAssertion }),
    ...(clientAssertionType === undefined ? {} : { clientAssertionType }),
    ...(choice === "keep" ? { disposition: { kind: choice } } : {}),
    ...(choice === "delete" ? { disposition: { kind: choice, ...(reportedAt === undefined ? {} : { reportedAt }) } } : {}),
  };
}
