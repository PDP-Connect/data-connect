// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { StreamHealth } from "../../../../lib/rs-client.ts";
Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module("next/headers", { namedExports: { headers: async () => new Headers({ "accept-language": "en-US" }) } });
mock.module(new URL("../../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
let manifestStatus: number | "unreachable" | "stalled" | "transport" | null = 404;
let healthStatus: number | null = null;
let stalledIcons = Promise.resolve();
const completeHealth: StreamHealth = {
  connectorId: "archive", streamName: "orders", sampled: 1, sampleLimit: 2000, totalRecords: 1,
  limited: false, invalidTimes: 0, cursorField: null, cursorRange: null, emittedAt: { min: null, max: null },
  fields: [{ name: "order_total", declared: true, present: true, nullCount: 0, nonNullCount: 1, distinctValues: 1, distinctCapped: false, sampleValue: "12" }],
  summary: { declared: 1, present: 1, entirelyNull: 0, constValued: 1, declaredButAbsent: 0, undeclaredPresent: 0 },
};
let health = completeHealth;
const setup = (async () => {
  const owner = await import("../../../../lib/owner-token.ts");
  const rs = await import("../../../../lib/rs-client.ts");
  const route = await import("../../../connection-route.ts");
  mock.module(new URL("../../../../lib/rs-client.ts", import.meta.url).href, { namedExports: {
    ...rs,
    listConnectorManifests: async () => { if (manifestStatus === "stalled") { await stalledIcons; return []; } if (manifestStatus === "transport") throw new TypeError("fetch failed"); if (manifestStatus === "unreachable") throw new owner.ReferenceServerUnreachableError("offline", undefined); if (manifestStatus) throw new owner.ResourceServerHttpError("/connectors", manifestStatus, "Unavailable"); return []; },
    streamHealth: async () => { if (healthStatus) throw new owner.ResourceServerHttpError("/records", healthStatus, "Unavailable"); return health; },
  } });
  mock.module(new URL("../../../connection-route.ts", import.meta.url).href, { namedExports: {
    ...route, resolveConnectionForRecordsRoute: async () => ({ connection_id: "account-2", connector_id: "archive", connector_instance_id: "instance-2", display_name: "Second account" }),
  } });
  return import("../../../../data-sources/[connector]/[stream]/health/page.tsx");
})();
test("a missing icon catalog keeps the exact account's successful health report", async () => {
  const { default: Page } = await setup;
  for (const status of [404, 410, "unreachable"] as const) {
    manifestStatus = status;
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ connector: "account-2", stream: "orders" }), searchParams: Promise.resolve({}) }));
    assert.ok(html.includes("Every record has all of its details."));
    assert.match(html, /Second account/);
    assert.doesNotMatch(html, /Couldn’t check what arrived/);
  }
});
test("missing records still show the bounded unavailable health state", async () => {
  const { default: Page } = await setup;
  manifestStatus = null;
  healthStatus = 404;
  const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ connector: "account-2", stream: "orders" }), searchParams: Promise.resolve({}) }));
  assert.ok(html.includes("Couldn’t check what arrived for Orders"));
  assert.ok(html.includes('href="/data-sources/account-2">this data source'));
});

test("icon-service 5xx responses keep healthy records visible", async () => {
  const { default: Page } = await setup;
  healthStatus = null;
  for (const status of [500, 502, 503]) {
    manifestStatus = status;
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ connector: "account-2", stream: "orders" }), searchParams: Promise.resolve({}) }));
    assert.ok(html.includes("Every record has all of its details."));
    assert.match(html, /Second account/);
    assert.doesNotMatch(html, /Couldn’t check what arrived/);
  }
});

test("a stalled icon read cannot hold a completed health report past half a second", async () => {
  const { default: Page } = await setup;
  healthStatus = null;
  manifestStatus = "stalled";
  let release!: () => void;
  stalledIcons = new Promise<void>(resolve => { release = resolve; });
  mock.timers.enable({ apis: ["setTimeout"] });
  let settled = false;
  const pending = Page({ params: Promise.resolve({ connector: "account-2", stream: "orders" }), searchParams: Promise.resolve({}) });
  const completed = pending.then(value => { settled = true; return value; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    mock.timers.tick(500);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, true, "decorative icons must not hold the real report open");
    const html = renderToStaticMarkup(await completed);
    assert.ok(html.includes("Every record has all of its details."));
    assert.match(html, /Second account/);
  } finally { release(); await completed; mock.timers.reset(); manifestStatus = null; }
});

test("any other icon-only failure keeps the exact account's healthy report", async () => {
  const { default: Page } = await setup;
  healthStatus = null;
  manifestStatus = "transport";
  const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ connector: "account-2", stream: "orders" }), searchParams: Promise.resolve({}) }));
  assert.ok(html.includes("Every record has all of its details."));
  assert.match(html, /Second account/);
  manifestStatus = null;
});

test("a records-read failure still shows as failed when icons also fail", async () => {
  const { default: Page } = await setup;
  manifestStatus = "transport";
  healthStatus = 500;
  try {
    await assert.rejects(Page({ params: Promise.resolve({ connector: "account-2", stream: "orders" }), searchParams: Promise.resolve({}) }), /Unavailable/);
  } finally { healthStatus = null; manifestStatus = null; }
});

test("the report lists only missing details as rows and closes with the details in every record", async () => {
  const { default: Page } = await setup;
  const [orderTotal] = completeHealth.fields;
  assert.ok(orderTotal);
  health = {
    ...completeHealth,
    sampled: 3,
    totalRecords: 3,
    fields: [
      { ...orderTotal, nonNullCount: 3 },
      { ...orderTotal, name: "delivery_date", nullCount: 2, nonNullCount: 1 },
    ],
  };
  try {
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ connector: "account-2", stream: "orders" }), searchParams: Promise.resolve({}) }));
    assert.ok(html.includes("3 records checked"));
    assert.ok(html.indexOf("The data source did not send some optional details.") > html.indexOf("3 records checked"));
    assert.ok(html.includes("Missing from some records"));
    assert.ok(html.includes("delivery_date"));
    assert.ok(html.includes("Missing from 2 of 3"));
    assert.ok(html.includes("In every record"));
    assert.ok(html.includes("order_total"));
    assert.ok(!html.includes("<details"));
    assert.ok(!html.includes("Every checked record has"));
  } finally { health = completeHealth; }
});

test("the report counts the records that an app limited by date does not get", async () => {
  const { default: Page } = await setup;
  const read = async () => renderToStaticMarkup(await Page({ params: Promise.resolve({ connector: "account-2", stream: "orders" }), searchParams: Promise.resolve({}) }));
  assert.ok(!(await read()).includes("limited by date"));
  health = { ...completeHealth, invalidTimes: 2, sampled: 3, totalRecords: 3 };
  try {
    assert.ok((await read()).includes("An app you limited by date does not get them: 2 of 3 checked"));
  } finally { health = completeHealth; }
});

test("a report without records makes no claim about which details are present", async () => {
  const { default: Page } = await setup;
  health = { ...completeHealth, sampled: 0, totalRecords: 0 };
  try {
    const html = renderToStaticMarkup(await Page({ params: Promise.resolve({ connector: "account-2", stream: "orders" }), searchParams: Promise.resolve({}) }));
    assert.ok(html.includes("No records to check yet"));
    for (const message of ["Every record has", "In every record", "Missing from some records"]) {
      assert.ok(!html.includes(message));
    }
  } finally { health = completeHealth; }
});
