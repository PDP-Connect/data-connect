// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const read = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

for (const [compose, example] of [
  ["docker-compose.yml", ".env.docker.example"],
  ["deploy/docker/docker-compose.yml", "deploy/docker/.env.example"],
] as const) {
  test(`${compose}: existing servers stay on 16, new example servers use 18 on the same volume path`, () => {
    const postgres = read(compose).split(/^ {2}postgres:\s*$/m)[1]?.split(/^ {2}[^ ]/m)[0] ?? "";
    const image = /image:\s*\$\{PDPP_POSTGRES_IMAGE:-([^}]+)\}/.exec(postgres)?.[1];
    assert.equal(image, "pgvector/pgvector:pg16", "missing .env line must stay on 16");
    const selected = /^PDPP_POSTGRES_IMAGE=(.*)$/m.exec(read(example))?.[1];
    assert.equal(selected, "pgvector/pgvector:pg18", "fresh example explicitly selects 18");
    assert.match(postgres, /^\s+PGDATA:\s*\/var\/lib\/postgresql\/data\s*$/m);
    assert.match(postgres, /^\s+- pdpp-postgres-data:\/var\/lib\/postgresql\/data\s*$/m);
  });
}
