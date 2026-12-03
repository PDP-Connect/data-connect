// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectorImplementationIdentity } from "./connector-implementation-identity.ts";

function withProject(callback: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "pdpp-implementation-identity-"));
  try {
    mkdirSync(join(root, "connector"));
    writeFileSync(join(root, "connector", "index.js"), "console.log(1);\n");
    callback(root);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

test("a release digest is the identity whatever is on disk", () => {
  withProject((root) => {
    const identity = (digest: string) =>
      connectorImplementationIdentity({ args: ["connector/index.js"], artifactDigest: digest, executionRoot: root });
    const before = identity("sha256:aaa");
    writeFileSync(join(root, "connector", "index.js"), "console.log(2);\n");
    assert.equal(identity("sha256:aaa"), before);
    assert.notEqual(identity("sha256:bbb"), before);
  });
});

test("a local script is identified by its content and by the package lock above it", () => {
  withProject((root) => {
    const identity = () => connectorImplementationIdentity({ args: ["connector/index.js"], executionRoot: root });
    const original = identity();
    assert.ok(original);
    assert.equal(identity(), original, "unchanged content keeps its identity");

    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}\n');
    const withLock = identity();
    assert.notEqual(withLock, original, "a lock that appears changes the identity");
    writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3,"packages":{}}\n');
    assert.notEqual(identity(), withLock, "a lock that changes changes the identity");

    const beforeEdit = identity();
    writeFileSync(join(root, "connector", "index.js"), "console.log(2);\n");
    assert.notEqual(identity(), beforeEdit, "an edited script changes the identity");
  });
});

test("a connector with no file argument has no identity", () => {
  withProject((root) => {
    assert.equal(connectorImplementationIdentity({ args: ["-e", "console.log(1)"], executionRoot: root }), null);
    assert.equal(connectorImplementationIdentity({ args: [], executionRoot: root }), null);
  });
});
