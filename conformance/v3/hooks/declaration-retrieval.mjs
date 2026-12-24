// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
// How DataConnect retrieves a source declaration, recorded from real downloads by the product's installer and its
// guarded fetch, from a connector registry this run starts on loopback. The launcher's `fault declaration-fetch`
// (adapter contract section 4.13) runs one scenario and prints its trace; the suite judges it.
//
//   cd reference-implementation && node --import tsx ../conformance/v3/hooks/declaration-retrieval.mjs <scenario>
//
// The declaration travels in the connector package, so the trace is every request of the package download. The
// registry closes each connection, so each request shows its own address check. The hook lets one request go at a
// time, so each check, connection and answer belongs to one request. Tokens are reported only as hashes.
//
// Run condition: the run's network policy accepts the loopback address in place of public addresses, and a redirect
// target that resolves to a private address stands for "outside the policy". The registry's signature is accepted by
// a verifier the run supplies; signatures are not what these rules are about.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installPinnedArtifact } from "../../../reference-implementation/server/connector-install/index.ts";
import { createRegistryFetch } from "../../../reference-implementation/server/connector-install/registry-fetch.ts";
import { LOOPBACK, startTlsOciRegistry } from "../../../reference-implementation/test/helpers/tls-oci-registry.ts";

const PRIVATE = "10.0.0.7";
const REMOTE_SCHEMA_HOST = "schemas.example";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function trace(scenario) {
  const directory = mkdtempSync(join(tmpdir(), "declaration-retrieval-"));
  let sequence = 0;
  const attempts = [];
  // The check made for the connection about to be opened.
  let pending = null;
  const registry = await startTlsOciRegistry(directory, {
    closeEachConnection: true,
    onRequest: (seen) => {
      const sent = [seen.authorization && "Authorization", seen.cookie && "Cookie"].filter(Boolean);
      attempts.push({
        connection: { address: seen.address, at: ++sequence },
        credentialHeaders: sent,
        ...(seen.authorization && { credentialSha256: sha256(seen.authorization.replace(/^\S+\s+/u, "")) }),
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
    // One call of the product's fetch is one request and the redirects it follows: that numbers the hops, and its
    // answer says whether a credential was asked for or a token handed out.
    const one = async (input, init) => {
      const from = attempts.length;
      let response;
      try {
        response = await fetchImpl(input, init);
        return response;
      } finally {
        // A check that no request followed is a hop refused before connecting.
        if (pending) {
          attempts.push({
            credentialHeaders: [],
            url: `https://${pending.hostname}:${registry.port}/store/${artifact.declarationDigest}`,
            validation: pending.validation,
          });
          pending = null;
        }
        for (const [hop, attempt] of attempts.slice(from).entries()) {
          attempt.hop = hop;
        }
        const last = attempts.at(-1);
        if (response?.status === 401 && response.headers.has("www-authenticate")) {
          last.challenged = true;
        }
        // Read as the installer reads it, whatever the reply calls itself.
        if (response?.ok) {
          const body = await response.clone().json().catch(() => null);
          const tokens = [body?.token, body?.access_token].filter((token) => typeof token === "string");
          if (tokens.length > 0) {
            last.issuedTokenSha256 = [...new Set(tokens)].map(sha256);
          }
        }
      }
    };
    let turn = Promise.resolve();
    const observed = (input, init) => {
      const response = turn.then(() => one(input, init));
      turn = response.catch(() => undefined);
      return response;
    };
    let outcome = "accepted";
    let refusal;
    try {
      await installPinnedArtifact(
        join(directory, "root"),
        artifact.entry,
        AbortSignal.timeout(30_000),
        registry.source(observed)
      );
    } catch (error) {
      outcome = "rejected";
      refusal = error.message;
    }
    return {
      attempts: attempts.map((attempt) => ({ ...attempt, remoteSchemaRetrieved })),
      outcome,
      ...(refusal ? { refusal } : {}),
    };
  } finally {
    await registry.close();
    rmSync(directory, { force: true, recursive: true });
  }
}

export const SCENARIOS = ["accepted-pointer", "redirect-outside-policy", "remote-schema-reference"];

export async function declarationFetchTrace(scenario) {
  if (!SCENARIOS.includes(scenario)) {
    throw new Error(`unknown scenario ${scenario}; one of ${SCENARIOS.join(", ")}`);
  }
  return await trace(scenario);
}

if (import.meta.main) {
  // Only the trace goes to stdout: the suite reads it as the verb's answer.
  console.log = console.info = console.debug = console.error;
  process.stdout.write(`${JSON.stringify(await declarationFetchTrace(process.argv[2]))}\n`, () => process.exit(0));
}
