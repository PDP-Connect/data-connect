// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// The connections the suite writes its records to, set up as an owner adds accounts: each source is registered with a
// sign-in form, and each account is added through POST /_ref/connectors/<id>/draft-connection. The first records make a
// connection active. The suite declares its own version of each source afterwards.
// SELECTION_SECOND_CONNECTION starts disconnected: the owner connects it again while an approval waits for them.
// Reads AS, RS, OWNER_SESSION and OWNER_TOKEN (of the person whose accounts are added) from the environment; prints {"<launcher name>": "<connection id>"}.

const { AS, OWNER_SESSION, OWNER_TOKEN, RS } = process.env;

/** Launcher name (`connectionAliases` in the parameters) to the connector and the account it names. */
const CONNECTIONS = {
  FIXTURE_CONNECTION: ["pdpp-conformance-fixture", "https://fixture.invalid/source", "first"],
  FIXTURE_SECOND_CONNECTION: ["pdpp-conformance-fixture", "https://fixture.invalid/source", "second"],
  SELECTION_CONNECTION: ["pdpp-conformance-selection", "https://pdpp-conformance.invalid/source/selection", "first"],
  SELECTION_SECOND_CONNECTION: ["pdpp-conformance-selection", "https://pdpp-conformance.invalid/source/selection", "second"],
  ALTERNATE_CONNECTION: ["pdpp-conformance-alternate", "https://fixture.invalid/owner-alternate-source", "first"],
};

async function post(path, body) {
  const reply = await fetch(`${AS}${path}`, {
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", cookie: `pdpp_owner_session=${OWNER_SESSION}` },
    method: "POST",
  });
  if (!reply.ok) throw new Error(`POST ${path} answered ${reply.status}: ${(await reply.text()).slice(0, 300)}`);
  return reply.json();
}

/** One first record makes a connection active. Only then can it be disconnected and connected again. */
async function use(connector, id, { disconnect = false } = {}) {
  const record = { data: { id: "first" }, emitted_at: "2026-01-01T00:00:00Z", key: "first", stream: "placeholder", type: "RECORD" };
  const steps = [
    [`/v1/ingest/placeholder?connector_id=${connector}&connector_instance_id=${id}`, "application/x-ndjson", `${JSON.stringify(record)}\n`],
    ...(disconnect ? [[`/v1/owner/connections/${id}/revoke`, "application/json", "{}"]] : []),
  ];
  for (const [path, type, body] of steps) {
    const headers = { authorization: `Bearer ${OWNER_TOKEN}`, "content-type": type };
    const reply = await fetch(`${RS}${path}`, { body, headers, method: "POST" });
    if (!reply.ok) throw new Error(`POST ${path} answered ${reply.status}: ${(await reply.text()).slice(0, 300)}`);
    await reply.arrayBuffer();
  }
}

const placeholder = {
  name: "placeholder",
  primary_key: ["id"],
  schema: { properties: { id: { type: "string" }, label: { type: "string" } }, required: ["id"], type: "object" },
  selection: { fields: true, resources: true },
  semantics: "mutable_state",
};

/** The suite's operator source: one stream that keeps the first copy of a record, one that takes each new copy. */
const operatorStream = (name, semantics) => ({
  consent_time_field: "event_at",
  cursor_field: "event_at",
  name,
  primary_key: ["id"],
  schema: {
    properties: {
      id: { type: "string" },
      event_at: { format: "date-time", type: "string" },
      label: { type: "string" },
      metadata: { additionalProperties: { type: ["string", "number"] }, type: "object" },
      amount: { type: "number" },
      unit: { type: "string" },
    },
    required: ["id", "label"],
    type: "object",
  },
  selection: { fields: true, resources: false },
  semantics,
});

const manifest = (connector, source, streams = [placeholder]) => ({
  capabilities: {},
  connector_id: connector,
  connector_key: connector,
  display_name: "Conformance source",
  manifest_uri: source,
  protocol_version: "0.1.0",
  runtime_requirements: { bindings: { network: { required: false } } },
  setup: {
    credential_capture: {
      credential_kind: "username_password",
      fields: [
        { identity: true, label: "Account", name: "account", required: true, secret: false },
        { env: ["PDPP_CONFORMANCE_PASSWORD"], label: "Password", name: "password", required: true, secret: true },
      ],
      kind: "username_password",
      label: "Account",
    },
    modality: "static_secret",
  },
  source: { id: source },
  streams: streams.map((stream) => ({ coverage_strategy: "full_inventory", freshness_strategy: "manual_as_of", ...stream })),
  version: "0.0.1",
});

const secondOwner = process.argv[2] === "--second-owner";
// Preserve the first owner's two fixtures. Only the account draft is person-scoped.
const targets = secondOwner ? {
  SECOND_OWNER_FIXTURE_CONNECTION: [...CONNECTIONS.FIXTURE_CONNECTION.slice(0, 2), "second-owner-fixture"],
} : CONNECTIONS;
const ids = {};
const registered = new Set();
for (const [name, [connector, source, account]] of Object.entries(targets)) {
  if (!secondOwner && !registered.has(connector)) {
    await post("/connectors", manifest(connector, source));
    registered.add(connector);
  }
  const draft = await post(`/_ref/connectors/${connector}/draft-connection`, { setup_fields: { account } });
  if (secondOwner && (typeof draft.connection_id !== "string" || !draft.connection_id)) {
    throw new Error("The second owner fixture returned no connection id");
  }
  ids[name] = draft.connection_id;
  if (name === "SELECTION_SECOND_CONNECTION") await use(connector, draft.connection_id, { disconnect: true });
  // Without a first record the account is not yet one the second person can share.
  if (secondOwner) await use(connector, draft.connection_id);
  // The suite writes nothing here: an app asks for this other source as it is.
  if (name === "ALTERNATE_CONNECTION") await use(connector, draft.connection_id);
}
if (!secondOwner) {
  // Registered without an account: the suite adds a new one for each check (`instanceCreate`).
  const streams = [operatorStream("operator_append", "append_only"), operatorStream("operator_mutable", "mutable_state")];
  await post("/connectors", manifest("pdpp-conformance-operator", "https://pdpp-conformance.invalid/source/operator", streams));
}
process.stdout.write(`${JSON.stringify(ids)}\n`);
