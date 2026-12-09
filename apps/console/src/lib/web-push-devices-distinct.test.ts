// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { deviceNameWithDates, webPushDeviceDates } from "../app/(console)/components/web-push-device-dates.ts";

test("otherwise identical devices use different dates, with today cut in the person's zone", () => {
  const name = { device_label: "DataConnect browser", user_agent: "Chrome on Android" };
  const first = { ...name, created_at: "2026-12-03T12:00:00Z", last_used_at: "2026-12-06T04:30:00Z" };
  const second = { ...name, created_at: "2026-12-02T12:00:00Z", last_used_at: "2026-12-04T20:00:00Z" };
  const now = Date.parse("2026-12-06T05:00:00Z");
  assert.equal(webPushDeviceDates(first, "America/Chicago", now, "en-US"), "Added Dec\u00a03 · last used today");
  assert.equal(webPushDeviceDates(second, "America/Chicago", now, "en-US"), "Added Dec\u00a02 · last used Dec\u00a04");
});

test("the turn-off question names which of two same-named devices it means", () => {
  const name = { device_label: "DataConnect browser", user_agent: null };
  const now = Date.parse("2026-12-06T05:00:00Z");
  const ask = (device: { device_label: string; created_at: string; last_used_at: string }) =>
    deviceNameWithDates(device.device_label, webPushDeviceDates(device, "America/Chicago", now, "en-US"));
  const first = ask({ ...name, created_at: "2026-12-03T12:00:00Z", last_used_at: "2026-12-06T04:30:00Z" });
  const second = ask({ ...name, created_at: "2026-12-02T12:00:00Z", last_used_at: "2026-12-04T20:00:00Z" });
  assert.equal(first, "DataConnect browser, Added Dec\u00a03 · last used today");
  assert.notEqual(first, second);
  assert.equal(deviceNameWithDates("Phone", ""), "Phone");
});

test("missing or invalid timestamps do not invent activity", () => {
  const now = Date.parse("2026-12-06T05:00:00Z");
  assert.equal(webPushDeviceDates({ created_at: "2026-12-03T12:00:00Z", last_used_at: null }, "America/Chicago", now, "en-US"), "Added Dec\u00a03");
  assert.equal(webPushDeviceDates({ created_at: "invalid", last_used_at: "2027-12-03T12:00:00Z" }, "America/Chicago", now, "en-US"), "");
});
