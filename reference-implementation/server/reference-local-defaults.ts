// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Reference-local convenience defaults.
 *
 * These values are **not** part of the PDPP protocol and are **not** part of
 * the published PDPP contract. They exist so that a developer running the
 * local reference stack can bring up the AS, the dashboard, and the example
 * third-party client without manually provisioning an initial access token
 * or pre-registering the first-party clients. Any production-style deployment
 * is expected to override these through environment variables.
 */

export const DEFAULT_LOCAL_DCR_INITIAL_ACCESS_TOKEN = "pdpp-reference-local-initial-access-token";

export interface DefaultPreRegisteredPublicClient {
  readonly client_id: string;
  readonly metadata: {
    readonly client_name: string;
    readonly token_endpoint_auth_method: string;
  };
}

/** The client the console mints its owner bearer as. */
export const CONSOLE_OWNER_CLIENT_ID = "dataconnect-console";

/** The fixed pre-registered client that issued the old Polyfill owner bearer. */
export const LEGACY_POLYFILL_OWNER_CLIENT_ID = "pdpp-polyfill-owner-bootstrap";
export const LEGACY_POLYFILL_OWNER_KEY_LABEL = "You (owner key)";
/** The name that client was registered under. Any other stored name is one the owner gave it, and is shown. */
export const LEGACY_POLYFILL_OWNER_DEFAULT_NAME = "PDPP Polyfill Owner Bootstrap";

/**
 * The clients that are the person's own: the console, and the old owner key. What they read is the person
 * reading their own data, so it is never an app's read. This is the one list; every history read, the
 * recent-records read, the app inventory and Activity decide with it.
 */
export const INTERNAL_OWNER_CLIENT_IDS: readonly string[] = Object.freeze([
  CONSOLE_OWNER_CLIENT_ID,
  LEGACY_POLYFILL_OWNER_CLIENT_ID,
]);

/** Whether a client id is one of the person's own (see INTERNAL_OWNER_CLIENT_IDS). An exact match, never a prefix. */
export function isInternalOwnerClient(clientId: string | null | undefined): boolean {
  return clientId != null && INTERNAL_OWNER_CLIENT_IDS.includes(clientId);
}

/** The client the connector runtime mints its owner bearer as. */
export const CONNECTOR_RUNTIME_OWNER_CLIENT_ID = "dataconnect-connector-runtime";

/**
 * The names of this server's own pages and connector runtime. A device sign-in or a grant request under one of them is
 * refused with `invalid_client`.
 */
export const RESERVED_CLIENT_IDS: readonly string[] = Object.freeze([
  CONSOLE_OWNER_CLIENT_ID,
  CONNECTOR_RUNTIME_OWNER_CLIENT_ID,
]);

/** Whether a client id is reserved (see RESERVED_CLIENT_IDS). An exact match, as the client lookup is. */
export function isReservedClientId(clientId: unknown): boolean {
  return typeof clientId === "string" && RESERVED_CLIENT_IDS.includes(clientId);
}

/**
 * Clients product code signs in as: the published `pdpp` CLI, the console's
 * operator bootstrap and owner bearer, and the connector runtime.
 */
export const DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS: readonly DefaultPreRegisteredPublicClient[] = Object.freeze([
  {
    client_id: "pdpp_cli",
    metadata: { client_name: "DataConnect command line", token_endpoint_auth_method: "none" },
  },
  {
    client_id: "pdpp-web-dashboard",
    metadata: {
      client_name: "PDPP Reference Dashboard",
      token_endpoint_auth_method: "none",
    },
  },
  {
    client_id: CONSOLE_OWNER_CLIENT_ID,
    metadata: {
      client_name: "DataConnect web pages",
      token_endpoint_auth_method: "none",
    },
  },
  {
    client_id: CONNECTOR_RUNTIME_OWNER_CLIENT_ID,
    metadata: {
      client_name: "DataConnect syncs",
      token_endpoint_auth_method: "none",
    },
  },
]);

/**
 * First-party machine clients that hold one owner bearer per subject: the
 * console and the connector runtime. They mint on every start or run, so a
 * device-flow approval for one of them returns the subject's live bearer for
 * that client instead of adding a new one.
 */
export const REUSED_OWNER_BEARER_CLIENT_IDS: readonly string[] = Object.freeze([
  CONSOLE_OWNER_CLIENT_ID,
  CONNECTOR_RUNTIME_OWNER_CLIENT_ID,
]);

/**
 * Built-in names stay with the built-in keys: compared as they read, so without case, without outer or repeated
 * spaces, without invisible characters and with look-alike forms (full-width letters, ligatures) folded.
 */
export function isBuiltInClientName(name: unknown, clientId?: string): boolean {
  const plain = (value: unknown) =>
    typeof value === "string"
      ? value.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "").trim().replace(/\s+/gu, " ").toLowerCase()
      : "";
  return DEFAULT_PRE_REGISTERED_PUBLIC_CLIENTS.some(
    (client) => client.client_id !== clientId && [CONSOLE_OWNER_CLIENT_ID, CONNECTOR_RUNTIME_OWNER_CLIENT_ID, "pdpp_cli"].includes(client.client_id) && plain(client.metadata.client_name) === plain(name)
  );
}
