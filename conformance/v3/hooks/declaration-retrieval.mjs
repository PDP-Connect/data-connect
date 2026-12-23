// How DataConnect retrieves a source declaration, recorded from real downloads by the product's installer and its
// guarded fetch, from a connector registry this run starts on loopback.
//
//   cd reference-implementation && node --import tsx ../conformance/v3/hooks/declaration-retrieval.mjs
//
// Prints one trace per scenario the suite names, in the suite's DeclarationFetchTrace shape: `attempts` is the request
// for the declaration's bytes (hop 0) and its redirect (hop 1). `connections` lists every connection of the whole
// download. The registry closes each connection, so each request shows its own address check.
//
// The suite does not ask a kit for these traces yet: its kit adapter has no control for them.
//
// Run condition: the run's network policy accepts the loopback address in place of public addresses, and a redirect
// target that resolves to a private address stands for "outside the policy". The registry's signature is accepted by
// a verifier the run supplies; signatures are not what these rules are about.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installPinnedArtifact } from "../../../reference-implementation/server/connector-install/index.ts";
import { createRegistryFetch } from "../../../reference-implementation/server/connector-install/registry-fetch.ts";
import { LOOPBACK, startTlsOciRegistry } from "../../../reference-implementation/test/helpers/tls-oci-registry.ts";

const PRIVATE = "10.0.0.7";
const REMOTE_SCHEMA_HOST = "schemas.example";

async function trace(scenario) {
  const directory = mkdtempSync(join(tmpdir(), "declaration-retrieval-"));
  let sequence = 0;
  const connections = [];
  // The check made for the connection about to be opened.
  let pending = null;
  const registry = await startTlsOciRegistry(directory, {
    closeEachConnection: true,
    onRequest: (seen) => {
      connections.push({
        connection: { address: seen.address, at: ++sequence },
        credentialHeaders: [seen.authorization && "Authorization", seen.cookie && "Cookie"].filter(Boolean),
        url: `https://${seen.host}${seen.path}`,
        validation: pending?.validation,
      });
      pending = null;
    },
  });
  try {
    const artifact = await registry.publish(
      scenario === "remote-schema-reference"
        ? { fieldSchema: { $ref: `https://${REMOTE_SCHEMA_HOST}/record.json` } }
        : {}
    );
    if (scenario === "redirect-outside-policy") {
      registry.redirectBlobsTo((digest) =>
        digest === artifact.declarationDigest
          ? `https://internal.test:${registry.port}/store/${digest}`
          : `${registry.cdnOrigin}/store/${digest}`
      );
    }
    let remoteSchemaRetrieved = false;
    const fetchImpl = createRegistryFetch({
      isAllowedAddress: (address) => {
        const allowed = address === LOOPBACK;
        if (allowed) pending.validation.allowed.push(address);
        return allowed;
      },
      proxyFor: () => null,
      resolveDns: (hostname) => {
        const address = hostname === "internal.test" ? PRIVATE : LOOPBACK;
        remoteSchemaRetrieved ||= hostname === REMOTE_SCHEMA_HOST;
        pending = { hostname, validation: { allowed: [], at: ++sequence, resolved: [address] } };
        return Promise.resolve([{ address }]);
      },
      tls: { ca: registry.ca },
    });
    let outcome = "accepted";
    let refusal;
    try {
      await installPinnedArtifact(
        join(directory, "root"),
        artifact.entry,
        AbortSignal.timeout(30_000),
        registry.source(fetchImpl)
      );
    } catch (error) {
      outcome = "rejected";
      refusal = error.message;
    }
    // A check that no request followed is a hop refused before connecting. Retries repeat it; one is enough.
    if (pending) {
      connections.push({
        credentialHeaders: [],
        url: `https://${pending.hostname}:${registry.port}/store/${artifact.declarationDigest}`,
        validation: pending.validation,
      });
    }
    // The declaration's own chain: the registry request made with the token, then where it was redirected.
    const pointer = connections.findIndex(
      ({ url, credentialHeaders }) => url.endsWith(`/blobs/${artifact.declarationDigest}`) && credentialHeaders.length > 0
    );
    const shaped = (list) => list.map((attempt, hop) => ({ ...attempt, hop, remoteSchemaRetrieved }));
    return {
      attempts: shaped(pointer < 0 ? [] : connections.slice(pointer, pointer + 2)),
      connections: shaped(connections),
      outcome,
      ...(refusal ? { refusal } : {}),
    };
  } finally {
    await registry.close();
    rmSync(directory, { force: true, recursive: true });
  }
}

export const SCENARIOS = ["accepted-pointer", "redirect-outside-policy", "remote-schema-reference"];

export async function declarationFetchTraces() {
  const traces = {};
  for (const scenario of SCENARIOS) {
    traces[scenario] = await trace(scenario);
  }
  return traces;
}

if (import.meta.main) {
  process.stdout.write(`${JSON.stringify(await declarationFetchTraces(), null, 2)}\n`);
  process.exit(0);
}
