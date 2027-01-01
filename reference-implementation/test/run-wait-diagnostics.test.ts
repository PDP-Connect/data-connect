// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { executeRefSpineEventsPage } from "../operations/ref-spine-events-page/index.ts";
import { runWaitDiagnostics } from "./helpers/run-wait-diagnostics.ts";

test("timeout names elapsed time, state and last observed event from the real run timeline envelope", () => {
  let now = 100;
  const diagnostic = runWaitDiagnostics(() => now);
  const page = executeRefSpineEventsPage({
    cursor: null, id: "run_fixture", kind: "run",
    page: {
      events: [
        {object_id: "run_fixture", object_type: "run", event_type: "run.started", status: "started"},
        {object_id: "run_fixture", object_type: "run", event_type: "run.stream_started", data: {text:"DO_NOT_DISPLAY"}},
      ],
      limit: 10, next_cursor: null, truncated: false,
    },
    terminalStatus: null,
  });
  diagnostic.observe(200,page);
  diagnostic.observe(503,{message:"DO_NOT_DISPLAY"}); // retain last successful observation
  now += 5000;
  const message=diagnostic.error("sync did not finish").message;
  assert.match(message,/elapsed_ms=5000/);
  assert.match(message,/state=not_terminal/);
  assert.match(message,/last_observed_event=run.stream_started/);
  assert.match(message,/http_status=503/);
  assert.doesNotMatch(message,/DO_NOT_DISPLAY/);
});

test("a window-independent terminal state and truncated page are distinguished from a live run", () => {
  const diagnostic = runWaitDiagnostics(()=>0);
  diagnostic.observe(200,executeRefSpineEventsPage({
    cursor:null,id:"run_fixture",kind:"run",terminalStatus:"abandoned",
    page:{events:[{object_id:"run_fixture",object_type:"run",event_type:"run.started"}],
      limit:1,next_cursor:"fixture",truncated:true},
  }));
  assert.match(diagnostic.error("wait").message,/state=abandoned/);
  assert.match(diagnostic.error("wait").message,/last_observed_event=run.started.*page_truncated=true/);
});
