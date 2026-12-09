// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  connectorRemovalBefore,
  connectorRemovalPage,
  connectorRemovalSentence,
  parseConnectorRemovals,
} from "./connector-removal-activity.ts";

const row = { id: "removed", actor_name: "Sam", display_name: "Example", occurred_at: "2026-11-01T07:05:00.000Z" };

test("Activity carries only the names and time of a removed data source", () => {
  const { removals: data, truncated } = parseConnectorRemovals({object:"connector_definition_removals",data:[
    {...row, private_detail: "unexpected field", raw_error: "unexpected message"},
    row,
    {...row,id:"bad-day",occurred_at:"2026-11-01"},
    {...row,id:"bad-time",occurred_at:"2026-11-01T02:45:00"},
    {...row,id:"blank",actor_name:" "},
  ]});
  assert.deepEqual(data,[{id:"removed",actor:"Sam",source:"Example",at:row.occurred_at}]);
  assert.equal(connectorRemovalSentence(data[0]!),"Sam removed Example from the data sources you can add");
  assert.equal(truncated, false);
  assert.deepEqual(parseConnectorRemovals({data:[row],truncated:true}), { removals: [], truncated: false });
});

test("Earlier shares the app cursor and keeps removal days in the viewer's day across daylight saving", () => {
  const zone = "America/Los_Angeles";
  assert.equal(connectorRemovalBefore("2026-11-01",undefined,zone),"2026-11-02T08:00:00.000Z");
  assert.equal(connectorRemovalBefore("2026-11-01","2026-11-01",zone),"2026-11-01T07:00:00.000Z");
  assert.equal(connectorRemovalBefore("bad-date",undefined,zone),null);
  const { removals } = parseConnectorRemovals({object:"connector_definition_removals",data:[row]});
  const original = { removals, appDays:["2026-10-31"], appBefore:"2026-10-31", appFirst:"2026-10-25", last:"2026-11-01",days:1,zone };
  const head = connectorRemovalPage(original);
  assert.deepEqual(head,{
    cutoff:"2026-11-01",beforeDay:"2026-11-01",firstDay:"2026-10-25",
    removals:[{id:"removed",actor:"Sam",source:"Example",at:row.occurred_at,day:"2026-11-01"}],
  });
  assert.equal(connectorRemovalPage({...original,before:"2026-11-01"}),null);
  // Exact same instant is after midnight in one zone and on the previous day in another.
  const noOlderApp = { ...original, appBefore:null };
  const west = connectorRemovalPage({ ...noOlderApp, appDays:["2026-10-30"],zone:"Pacific/Honolulu" });
  assert.equal(west?.removals[0]?.day,"2026-10-31");
});

test("100 equal-time removals only advertise a cutoff when the server reports an overflow", () => {
  const data = Array.from({ length: 100 }, (_, index) => ({ ...row, id: `event-${index}` }));
  const envelope = { object: "connector_definition_removals", data };
  for (const value of [true, false, "true"]) {
    const feed = parseConnectorRemovals({ ...envelope, truncated: value });
    assert.equal(feed.removals.length, 100);
    assert.equal(feed.truncated, value === true);
    const page = connectorRemovalPage({ ...feed, appDays: [], last: "2026-11-01", days: 1, zone: 0 });
    assert.equal(page?.removals.length, 100);
    assert.equal(page?.beforeDay, value === true ? "2026-11-01" : null);
  }
});
