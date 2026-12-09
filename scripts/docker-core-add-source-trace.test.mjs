// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { startAddSourceTrace } from "./docker-core-add-source-trace.mjs";

const origin = "https://smoke.example";
const servicePath = "/data-sources/add/test-service";

function fixture() {
  const page = new EventEmitter();
  let current = origin + "/";
  const main = { url: () => current };
  page.mainFrame = () => main;
  let now = 0;
  const trace = startAddSourceTrace(page, { origin, servicePaths: [servicePath], now: () => now++ });

  function request(resource, method, url, frame = main, redirectedFrom = null) {
    const req = {
      resourceType: () => resource,
      isNavigationRequest: () => resource === "document",
      method: () => method,
      url: () => url,
      redirectedFrom: () => redirectedFrom,
      frame: () => {
        if (frame === null) throw new Error("frame not constructed");
        return frame;
      },
      headers() { assert.fail("trace must not inspect headers"); },
      postData() { assert.fail("trace must not inspect a body"); },
    };
    page.emit("request", req);
    return req;
  }

  function response(req, status) {
    page.emit("response", {
      request: () => req,
      status: () => status,
      headers() { assert.fail("trace must not inspect headers"); },
      body() { assert.fail("trace must not inspect a body"); },
    });
  }

  function navigate(url) {
    current = url;
    page.emit("framenavigated", main);
  }

  return { main, navigate, page, request, response, trace };
}

test("records a client transition, install follow-up and hard document navigation separately", () => {
  const { main, navigate, page, request, response, trace } = fixture();
  trace.mark("stamp-set");
  trace.mark("open-service");
  const routeFetch = request("fetch", "GET", origin + servicePath + "?_rsc=omit-this-query-value");
  response(routeFetch, 200);
  navigate(origin + servicePath);
  trace.mark("press-add");
  const action = request("fetch", "POST", origin + servicePath);
  response(action, 200);
  trace.mark("program-visible");
  trace.mark("return-to-list");

  const dest = origin + "/data-sources/add?temporary=omit-this-query-value#omit-this-fragment";
  const document = request("document", "GET", dest);
  response(document, 302);
  const redirectedDocument = request("document", "GET", origin + "/owner/login?return_to=omit-this-query-value", main, document);
  response(redirectedDocument, 200);
  navigate(origin + "/owner/login?return_to=omit-this-query-value");
  page.emit("domcontentloaded");
  trace.mark("document-stamp-absent");
  trace.stop();

  const rows = trace.snapshot().events;
  assert.deepEqual(rows.map(({ event }) => event), [
    "stage", "stage", "request", "response", "main-frame-navigation",
    "stage", "request", "response", "stage", "stage",
    "request", "response", "request", "response", "main-frame-navigation", "document-content-loaded", "stage",
  ]);
  const requestRows = rows.filter(({ event }) => event === "request");
  assert.deepEqual(requestRows.map(({ id, resource, route, rsc, method }) => [id, resource, route, rsc, method]), [
    [1, "fetch", "service-detail", true, "GET"],
    [2, "fetch", "service-detail", false, "POST"],
    [3, "document", "add-list", false, "GET"],
    [4, "document", "other-path", false, "GET"],
  ]);
  assert.equal(requestRows.at(-1).redirectFrom, 3);
  assert.deepEqual(rows.filter(({ event }) => event === "response").map(({ id, status }) => [id, status]), [
    [1, 200], [2, 200], [3, 302], [4, 200],
  ]);
  assert.deepEqual(rows.map(({ atMs }) => atMs), rows.map((_, i) => i + 1));
  assert.doesNotMatch(JSON.stringify(rows), /smoke\.example|test-service|owner\/login|omit-this/);
});

test("drops unrelated requests, never serializes failure text, and does not invent a known main frame", () => {
  const { page, request, response, trace } = fixture();
  response(request("fetch", "POST", origin + "/owner/login?private=omit-this-query"), 200);
  response(request("fetch", "GET", "https://outside.example/omit-this-path"), 200);
  response(request("document", "GET", origin + servicePath, {}), 200);
  response(request("script", "GET", origin + "/data-sources"), 200);
  trace.mark("omit-this-unknown-stage");

  const early = request("document", "GET", "https://outside.example/omit-this-path", null);
  page.emit("requestfailed", Object.assign(early, { failure: () => ({ errorText: "omit-this-error" }) }));
  const aborted = request("fetch", "GET", origin + servicePath + "?_rsc=omit-this-query");
  page.emit("requestfailed", Object.assign(aborted, { failure: () => ({ errorText: "net::ERR_ABORTED" }) }));

  const rows = trace.snapshot().events;
  assert.deepEqual(rows.map(({ atMs, ...event }) => event), [
    { event: "request", id: 1, frame: "unknown", route: "other-origin", rsc: false, resource: "document", method: "GET" },
    { event: "request-failed", id: 1, outcome: "failed" },
    { event: "request", id: 2, frame: "main", route: "service-detail", rsc: true, resource: "fetch", method: "GET" },
    { event: "request-failed", id: 2, outcome: "aborted" },
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /omit-this|outside\.example|ERR_ABORTED|private|headers/);
});

test("bounds retained events and stops collecting before the rest of the smoke", () => {
  const { page, request, trace } = fixture();
  for (let index = 0; index < 140; index++) trace.mark("add-list-visible");
  trace.stop();
  trace.mark("document-stamp-absent");
  request("document", "GET", origin + "/");
  assert.equal(page.listenerCount("request"), 0);
  assert.equal(trace.snapshot().events.length, 128);
  assert.equal(trace.snapshot().dropped, 12);
  assert.equal(trace.snapshot().events[0].atMs, 13);
  assert.equal(trace.snapshot().events.at(-1).atMs, 140);
});
