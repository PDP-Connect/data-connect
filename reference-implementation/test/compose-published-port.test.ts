// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** The published Compose file opens Core to other machines only when the operator asks for it. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

interface PublishedPort {
  readonly host_ip?: string;
  readonly published: string;
}

function publishedPorts(webPort?: string): readonly PublishedPort[] {
  const { PDPP_WEB_PORT: _inherited, ...env } = process.env;
  const result = spawnSync(
    "docker",
    ["compose", "--env-file", "/dev/null", "-f", "deploy/docker/docker-compose.yml", "config", "--format", "json"],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...env,
        DOCKER_HOST: "unix:///nonexistent.sock",
        PDPP_CREDENTIAL_ENCRYPTION_KEY: "placeholder",
        ...(webPort ? { PDPP_WEB_PORT: webPort } : {}),
      },
    }
  );
  assert.equal(result.status, 0, `docker compose config failed: ${result.stderr}`);
  const { services } = JSON.parse(result.stdout) as { services: Record<string, { ports?: PublishedPort[] }> };
  return Object.values(services).flatMap((service) =>
    (service.ports ?? []).map(({ host_ip, published }) => ({ ...(host_ip ? { host_ip } : {}), published }))
  );
}

test("by default the only published port is on this machine", () => {
  assert.deepEqual(publishedPorts(), [{ host_ip: "127.0.0.1", published: "7662" }]);
});

test("PDPP_WEB_PORT can move the port, or open it to other machines", () => {
  assert.deepEqual(publishedPorts("127.0.0.1:8080"), [{ host_ip: "127.0.0.1", published: "8080" }]);
  assert.deepEqual(publishedPorts("7662"), [{ published: "7662" }]);
});
