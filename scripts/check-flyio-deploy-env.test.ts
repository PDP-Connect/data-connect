// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "vitest";
import { fileURLToPath } from "node:url";

import { type EnvMap, evaluateFlyioCoreEnv, isPlaceholder, parseEnv } from "./check-flyio-deploy-env.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function validCoreEnv(overrides: Partial<EnvMap> = {}): EnvMap {
  return {
    PDPP_REFERENCE_ORIGIN: "https://pdpp-core.fly.dev",
    PDPP_CREDENTIAL_ENCRYPTION_KEY: "ab".repeat(32),
    PDPP_OWNER_PASSWORD: "s3cret-owner-pw",
    PDPP_DATABASE_URL: "postgres://user:pass@host:5432/pdpp",
    ...overrides,
  };
}

test("isPlaceholder treats empty, missing, and angle-bracket templates as unset", () => {
  assert.equal(isPlaceholder(undefined), true);
  assert.equal(isPlaceholder(""), true);
  assert.equal(isPlaceholder("   "), true);
  assert.equal(isPlaceholder("https://<app-name>.fly.dev"), true);
  assert.equal(isPlaceholder("https://pdpp-core.fly.dev"), false);
});

test("parseEnv ignores comments and blanks and strips quotes", () => {
  const env = parseEnv(
    [
      "# comment",
      "",
      "PDPP_REFERENCE_ORIGIN=https://pdpp-core.fly.dev",
      'PDPP_OWNER_PASSWORD="quoted-secret"',
      "PDPP_DATABASE_URL='postgres://user:pass@host/db?sslmode=require'",
      "NO_EQUALS_LINE",
    ].join("\n")
  );
  assert.equal(env.PDPP_REFERENCE_ORIGIN, "https://pdpp-core.fly.dev");
  assert.equal(env.PDPP_OWNER_PASSWORD, "quoted-secret");
  assert.equal(env.PDPP_DATABASE_URL, "postgres://user:pass@host/db?sslmode=require");
  assert.equal("NO_EQUALS_LINE" in env, false);
});

test("a fully configured Fly Core env satisfies the contract", () => {
  assert.deepEqual(evaluateFlyioCoreEnv(validCoreEnv()), []);
});

test("missing public origin is a violation", () => {
  const violations = evaluateFlyioCoreEnv(validCoreEnv({ PDPP_REFERENCE_ORIGIN: "" }));
  assert.equal(
    violations.some((v) => v.includes("PDPP_REFERENCE_ORIGIN is not set")),
    true
  );
});

test("non-HTTPS public origin is a violation", () => {
  const violations = evaluateFlyioCoreEnv(validCoreEnv({ PDPP_REFERENCE_ORIGIN: "http://pdpp-core.fly.dev" }));
  assert.equal(
    violations.some((v) => v.includes("must be an https:// origin")),
    true
  );
});

test("empty owner password uses first-boot owner setup instead of failing preflight", () => {
  const violations = evaluateFlyioCoreEnv(validCoreEnv({ PDPP_OWNER_PASSWORD: "" }));
  assert.deepEqual(violations, []);
});

test("missing database URL is a violation", () => {
  const violations = evaluateFlyioCoreEnv(validCoreEnv({ PDPP_DATABASE_URL: "" }));
  assert.equal(
    violations.some((v) => v.includes("No durable database URL is set")),
    true
  );
});

test("standard DATABASE_URL satisfies the database requirement when PDPP_DATABASE_URL is absent", () => {
  const violations = evaluateFlyioCoreEnv(
    validCoreEnv({
      PDPP_DATABASE_URL: "",
      DATABASE_URL: "postgres://user:pass@host:5432/pdpp",
    })
  );
  assert.deepEqual(violations, []);
});

test("forbids topology variables owned by the platform-core image", () => {
  const violations = evaluateFlyioCoreEnv(
    validCoreEnv({
      PORT: "3000",
      AS_PORT: "7662",
      RS_PORT: "7663",
      PDPP_AS_URL: "http://127.0.0.1:7662",
      PDPP_RS_URL: "http://127.0.0.1:7663",
    })
  );
  assert.equal(
    violations.some((v) => v.includes("core PORT must not be set")),
    true
  );
  assert.equal(
    violations.some((v) => v.includes("core AS_PORT must not be set")),
    true
  );
  assert.equal(
    violations.some((v) => v.includes("core RS_PORT must not be set")),
    true
  );
  assert.equal(
    violations.some((v) => v.includes("core PDPP_AS_URL must not be set")),
    true
  );
  assert.equal(
    violations.some((v) => v.includes("core PDPP_RS_URL must not be set")),
    true
  );
});

test("committed core env template fails only because non-owner values are intentionally unfilled", () => {
  const coreText = readFileSync(path.join(repoRoot, "deploy/flyio/core.env.example"), "utf8");
  const violations = evaluateFlyioCoreEnv(parseEnv(coreText));
  assert.equal(
    violations.some((v) => v.includes("PDPP_REFERENCE_ORIGIN is not set")),
    true
  );
  assert.equal(
    violations.some((v) => v.includes("PDPP_OWNER_PASSWORD")),
    false
  );
  assert.equal(
    violations.some((v) => v.includes("No durable database URL is set")),
    true
  );
  assert.equal(
    violations.some((v) => v.includes("PDPP_AS_URL")),
    false
  );
  assert.equal(
    violations.some((v) => v.includes("PDPP_RS_URL")),
    false
  );
});

const cli = path.join(repoRoot, "scripts/check-flyio-deploy-env.ts");

test("CLI reports a valid dotenv file as structured JSON without deployment output", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fly-preflight-"));
  try {
    const envFile = path.join(root, "core.env");
    writeFileSync(
      envFile,
      [
        "# synthetic values; no connection is made",
        'PDPP_REFERENCE_ORIGIN = "https://core.example.invalid"',
        'DATABASE_URL = "postgres://db.example.invalid/core?application_name=preflight"',
        `PDPP_CREDENTIAL_ENCRYPTION_KEY = "${"ab".repeat(32)}"`,
        "",
      ].join("\n")
    );
    const result = spawnSync(process.execPath, [cli, "--core", envFile, "--json"], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, violations: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI fails without a JSON verdict when the supplied dotenv file cannot be read", () => {
  const root = mkdtempSync(path.join(tmpdir(), "fly-preflight-"));
  try {
    const envFile = path.join(root, "absent.env");
    const result = spawnSync(process.execPath, [cli, "--core", envFile, "--json"], {
      encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(`Error reading env file "${envFile}"`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a missing key for stored sign-ins is a violation, because Postgres deployments make none themselves", () => {
  const violations = evaluateFlyioCoreEnv(validCoreEnv({ PDPP_CREDENTIAL_ENCRYPTION_KEY: "" }));
  assert.equal(violations.length, 1);
  assert.match(violations[0] ?? "", /PDPP_CREDENTIAL_ENCRYPTION_KEY/);
});
