// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Data Connect's declaration admission needs a decoded decision (or the product's own readback), not
// just a 2xx status, and the adapter never prints the product's credential echo. Moved from the suite.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import {
  closeLoopback,
  hasDecision,
  listenLoopback,
  PreconditionFailed,
} from "@pdpp/conformance-suite";
import { DataConnectAdapter } from "../src/data-connect-adapter.ts";

const SECRET = "ownertok-9f8e7d6c5b4a";

interface Reply {
  body: string;
  detail?: { status: number; body: string };
  status: number;
}
let reply: Reply = { status: 200, body: "" };
let server: Server;
let url = "";

before(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const send = (status: number, body: string) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(body);
      };
      if (req.method === "POST") {
        return send(reply.status, reply.body);
      }
      return reply.detail ? send(reply.detail.status, reply.detail.body) : send(404, "{}");
    });
  });
  await listenLoopback(server);
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => closeLoopback(server));

const adapter = () =>
  new DataConnectAdapter({
    asUrl: url,
    rsUrl: url,
    capabilities: {
      separatedDeployment: true,
      ownerTokens: true,
      selfExport: true,
      incrementalSync: false,
      views: false,
      singleUseGrants: false,
      refreshTokens: false,
      blobs: false,
    },
    dcrInitialAccessToken: "dcr",
    roles: ["authorization-server"],
    source: { kind: "connector", id: "https://example.test/connectors/stub" },
    streams: [],
    subjectId: "subject_stub",
    targetId: "stub",
    targetVersion: "0",
  });

const submission = {
  declarationVersion: "v1",
  source: { kind: "connector" as const, id: "https://example.test/connectors/stub" },
  streams: [{ name: "items", fields: ["id", "title"], primaryKey: ["id"] }],
};

describe("DataConnectAdapter.submitDeclaration needs a decision before it reports acceptance", () => {
  it("a 2xx with an empty body and no readback is not an admission decision", async () => {
    reply = { status: 200, body: "" };
    const outcome = await adapter().submitDeclaration(submission);
    assert.equal(hasDecision(outcome) && outcome.accepted, false);
  });
  it("a 2xx with a non-JSON body and no readback is not an admission decision", async () => {
    reply = { status: 200, body: "<html>ok</html>" };
    const outcome = await adapter().submitDeclaration(submission);
    assert.equal(hasDecision(outcome) && outcome.accepted, false);
  });
  it("a decoded positive registration envelope tied to the submitted source is accepted", async () => {
    const key = `conformance-${createHash("sha256").update(submission.source.id).digest("hex").slice(0, 16)}`;
    reply = { status: 201, body: JSON.stringify({ connector_id: key, connector_key: key }) };
    const outcome = await adapter().submitDeclaration(submission);
    assert.ok(hasDecision(outcome) && outcome.accepted);
  });
  it("a 2xx with no body is not accepted from a stream-name-only readback", async () => {
    reply = {
      status: 200,
      body: "",
      detail: { status: 200, body: '{"streams":[{"name":"items","schema":{"properties":{"id":{},"title":{}}}}]}' },
    };
    const outcome = await adapter().submitDeclaration(submission);
    assert.equal(hasDecision(outcome) && outcome.accepted, false);
  });
  it("a structured 5xx stays unavailable", async () => {
    reply = { status: 503, body: '{"error":{"code":"unavailable"}}' };
    const outcome = await adapter().submitDeclaration(submission);
    assert.equal(hasDecision(outcome), false);
  });
  it("an unstructured 5xx throws without printing the target's text", async () => {
    reply = { status: 500, body: `crash dump Authorization: Bearer ${SECRET}` };
    await assert.rejects(
      () => adapter().submitDeclaration(submission),
      (error: unknown) => error instanceof PreconditionFailed && !error.message.includes(SECRET)
    );
  });
});
