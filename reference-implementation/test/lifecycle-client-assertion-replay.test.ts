// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { claimLifecycleClientAssertionJti } from "../server/stores/lifecycle-client-assertion-replay.ts";
import { verifyPrivateKeyJwtClientAssertion } from "../server/oauth-client-auth.ts";

test("lifecycle verification accepts only the issuer audience and returns verified replay claims", async () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const issuer = "https://as.example";
  const clientId = "https://client.example/metadata";
  const nowSeconds = 1_800_000_000;
  const metadata = { jwks: { keys: [publicKey.export({ format: "jwk" })] } };
  const assertion = (claims: Record<string, unknown>) => {
    const toSegment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${toSegment({ alg: "RS256" })}.${toSegment({ iss: clientId, sub: clientId, exp: nowSeconds + 100, ...claims })}`;
    return `${input}.${sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url")}`;
  };
  const verify = (claims: Record<string, unknown>) => verifyPrivateKeyJwtClientAssertion({
    assertion: assertion(claims),
    clientId,
    metadata,
    audiences: [issuer, `${issuer}/oauth/token`],
    lifecycleIssuer: issuer,
    nowSeconds,
  });
  const accepted = await verify({ aud: issuer, jti: "synthetic-unique-assertion" });
  assert.deepEqual(accepted, { jti: "synthetic-unique-assertion", validUntilSeconds: nowSeconds + 160 });
  for (const claims of [
    { aud: issuer },
    { aud: issuer, jti: "" },
    { aud: `${issuer}/oauth/token`, jti: "wrong-audience" },
    { aud: [issuer, `${issuer}/oauth/token`], jti: "extra-audience" },
  ]) {
    await assert.rejects(verify(claims), { code: "invalid_client" });
  }
});

test("lifecycle replay storage allows exactly one live claim per client across SQLite reopen", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pdpp-lifecycle-assertion-"));
  const filePath = join(dir, "store.db");
  const issued = { jti: "synthetic-jti", validUntilSeconds: 200 };
  try {
    initDb(filePath);
    const simultaneous = await Promise.all([
      claimLifecycleClientAssertionJti("client-one", issued, 100),
      claimLifecycleClientAssertionJti("client-one", issued, 100),
    ]);
    assert.equal(simultaneous.filter(Boolean).length, 1);
    closeDb();
    initDb(filePath);
    assert.equal(await claimLifecycleClientAssertionJti("client-one", issued, 101), false);
    assert.equal(await claimLifecycleClientAssertionJti("client-other", issued, 101), true);
    const newer = { ...issued, validUntilSeconds: 300 };
    assert.equal(await claimLifecycleClientAssertionJti("client-one", newer, 199), false);
    assert.equal(await claimLifecycleClientAssertionJti("client-one", newer, 200), true);
    assert.equal(await claimLifecycleClientAssertionJti("client-one", issued, 200), false);
  } finally {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  }
});
