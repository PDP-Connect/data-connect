// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { OperationCodes, RouteAddressDetails } from "./route-details.tsx";
import { ValueReading } from "./value-reading.tsx";

test("route details name the address you asked for and the one in use", () => {
  const html = renderToStaticMarkup(
    <RouteAddressDetails
      asked={{ known: true, value: "https://asked.example" }}
      authority="runtime"
      inUse={{ known: true, value: "https://in-use.example" }}
      stoppedLocally={false}
    />
  );
  assert.match(html, /Address you asked for: https:\/\/asked\.example/);
  assert.match(html, /Address in use \(reported by DataConnect\): https:\/\/in-use\.example/);
  assert.match(html, /Not confirmed as stopped on this computer/);
  assert.doesNotMatch(html, /Observed binding|Local confinement|Requested target/);
});

test("route details say Stopped locally only when it was confirmed", () => {
  const html = renderToStaticMarkup(
    <RouteAddressDetails
      asked={{ known: true, value: "a" }}
      authority="runtime"
      inUse={{ known: true, value: "b" }}
      stoppedLocally
    />
  );
  assert.match(html, /Stopped locally/);
  assert.doesNotMatch(html, /Not confirmed/);
});

test("an unknown reason reads as the shared sentence with the code labelled, never as bare text", () => {
  const html = renderToStaticMarkup(
    <RouteAddressDetails
      asked={{ known: false, reason: "host_said_something_new" }}
      authority="some_new_authority"
      inUse={{ known: false, reason: "binding_not_observed" }}
      stoppedLocally={false}
    />
  );
  assert.match(html, /Address you asked for: DataConnect doesn&#x27;t have a name for this value yet\. Code: <code class="font-mono">host_said_something_new<\/code>/);
  assert.match(html, /Code: <code class="font-mono">binding_not_observed<\/code>/);
  assert.match(html, /reported by DataConnect doesn&#x27;t have a name for this value yet\. Code: <code class="font-mono">some_new_authority<\/code>/);
  assert.doesNotMatch(html, /Unknown:/);
});

test("operation codes label the recovery reason", () => {
  const html = renderToStaticMarkup(<OperationCodes failureCode="turn_on_failed" recoveryReason="retry_window_closed" />);
  assert.match(html, /Code: <code class="font-mono">turn_on_failed<\/code>/);
  assert.match(html, /Recovery code: <code class="font-mono">retry_window_closed<\/code>/);
  assert.equal(renderToStaticMarkup(<OperationCodes />), "");
});

test("a value reading shows the label alone, and an unknown one shows the sentence and code", () => {
  assert.equal(renderToStaticMarkup(<ValueReading value="succeeded" />), "Succeeded");
  assert.match(renderToStaticMarkup(<ValueReading value="brand_new" />), /Code: <code class="font-mono">brand_new<\/code>/);
});
