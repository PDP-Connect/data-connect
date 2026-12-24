// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// One finished sync of the suite's first connection, made the way an owner makes one: add a connector folder, select it,
// press "Sync now", wait for the run to end, then remove the folder again. The connector program reads its start message
// and reports success with no records, which confirms that nothing changed. The launcher runs this while the server's
// clock is set back, so the sync ended in an hour that is over when the suite reads the server.
// Usage: node first-sync.mjs <folder> <connection id>. Reads AS, RS and OWNER_SESSION from the environment.

import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { AS, OWNER_SESSION, RS } = process.env;
const [folder, connection] = process.argv.slice(2);
const KEY = "pdpp-conformance-fixture";
/** The stream the suite reads freshness on. It declares the stream itself, later, with the same name. */
const STREAM = "notes";

const PROGRAM = `import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin });
lines.once("line", () => {
  process.stdout.write(JSON.stringify({ records_emitted: 0, status: "succeeded", type: "DONE" }) + "\\n", () => process.exit(0));
});
`;

const manifest = {
  capabilities: {},
  connector_id: `https://registry.pdpp.dev/connectors/${KEY}`,
  connector_key: KEY,
  display_name: "Conformance source",
  protocol_version: "0.1.0",
  runtime_requirements: { bindings: { network: { required: false } } },
  source: { id: "https://fixture.invalid/source" },
  streams: [
    {
      coverage_strategy: "full_inventory",
      freshness_strategy: "manual_as_of",
      name: STREAM,
      primary_key: ["id"],
      schema: { properties: { id: { type: "string" } }, required: ["id"], type: "object" },
      selection: { fields: true, resources: true },
      semantics: "mutable_state",
    },
  ],
  version: "0.0.1",
};

/** The form token an owner's page carries, with the cookie it belongs to: the server refuses a change without both. */
async function formToken() {
  const page = await fetch(`${AS}/device`, { headers: { cookie: `pdpp_owner_session=${OWNER_SESSION}` } });
  const token = /name="_csrf" value="([^"]+)"/.exec(await page.text())?.[1];
  if (!token) throw new Error("the owner's page carried no _csrf field");
  return { cookies: page.headers.getSetCookie().map((cookie) => cookie.split(";")[0]), token };
}
const form = await formToken();

async function call(url, body) {
  const reply = await fetch(url, {
    ...(body === undefined ? {} : { body: JSON.stringify(body), method: "POST" }),
    headers: {
      "content-type": "application/json",
      cookie: [`pdpp_owner_session=${OWNER_SESSION}`, ...form.cookies.filter((c) => !c.startsWith("pdpp_owner_session="))].join("; "),
      "x-pdpp-csrf": form.token,
    },
  });
  const text = await reply.text();
  if (!reply.ok) throw new Error(`${body === undefined ? "GET" : "POST"} ${url} answered ${reply.status}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : {};
}

mkdirSync(join(folder, "profile"), { recursive: true });
mkdirSync(join(folder, "dist"), { recursive: true });
writeFileSync(join(folder, "profile/collection-profile.json"), JSON.stringify(manifest));
writeFileSync(join(folder, "dist/collection-profile.mjs"), PROGRAM);

const sources = `${RS}/v1/owner/connector-install/local-sources`;
const added = await call(`${sources}/add`, { source_path: realpathSync(folder) });
await call(`${sources}/select`, { connector_key: KEY, source_id: added.data.source_id });
// Storing the sign-in starts the first sync, as it does for an owner.
const stored = await call(`${AS}/_ref/connections/${connection}/static-secret-credential`, {
  credential_kind: "username_password",
  secret: JSON.stringify({ account: "first", password: "not-a-real-password" }),
});
const run = stored.auto_resume?.confirming_run?.run_id;
if (typeof run !== "string") throw new Error("storing the sign-in started no sync");
const deadline = Date.now() + 60_000;
let status;
while (Date.now() < deadline) {
  const timeline = await call(`${AS}/_ref/runs/${encodeURIComponent(run)}/timeline`);
  const ended = (timeline.data ?? timeline.events ?? []).find((event) =>
    ["run.completed", "run.failed", "run.cancelled", "run.abandoned"].includes(event.event_type)
  );
  if (ended) {
    status = `${ended.event_type} ${JSON.stringify(ended.data ?? {}).slice(0, 600)}`;
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 250));
}
if (!status?.startsWith("run.completed")) throw new Error(`the first sync did not succeed: ${status ?? "no end within 60 s"}`);
// The suite declares and writes this source itself from here on, so the folder is taken out again.
await call(`${sources}/select`, { connector_key: KEY, source_id: null });
await call(`${sources}/remove`, { source_id: added.data.source_id });
