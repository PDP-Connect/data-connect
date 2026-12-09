// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { collectorSetupRequirements, type CollectorRuntimeRequirements } from "./collector-setup-requirements.ts";
import { localCollectorEnrollmentKeys } from "./local-collector-support.ts";
import { uploadFileLabel } from "../sources/add/connect-copy.ts";

function shipped(name: string) {
  return JSON.parse(readFileSync(new URL(
    `../../../../../../reference-implementation/test/fixtures/shipped-manifests/connectors/${name}/manifest.json`,
    import.meta.url,
  ), "utf8")) as NonNullable<Parameters<typeof uploadFileLabel>[0]> & { runtime_requirements?: CollectorRuntimeRequirements };
}

test("collector requirements show only what the selected manifest declares", () => {
  assert.deepEqual(collectorSetupRequirements(shipped("signal").runtime_requirements)?.tools.map(tool => tool.name), ["sigtop"]);
  assert.deepEqual(collectorSetupRequirements(shipped("google_messages").runtime_requirements)?.tools.map(tool => tool.name), ["gmcli"]);
  assert.equal(collectorSetupRequirements({}), null);
  assert.deepEqual(collectorSetupRequirements({
    local_paths: { home_default_relative_to_user_home: ".archive", paths: [{ default_relative_to_home: "sessions" }] },
  })?.paths, ["~/.archive/sessions"]);
});

test("the enrollment placeholder uses the first eligible template, or no placeholder", () => {
  const keys = localCollectorEnrollmentKeys([
    { connector_id: "unavailable" },
    { connector_id: "first", setup_plan: { catalog_disposition: "local_collector_enroll", enrollment_key: "archive-first" } } as never,
    { connector_id: "second", setup_plan: { catalog_disposition: "local_collector_enroll", enrollment_key: "archive-second" } } as never,
  ]);
  assert.equal(keys[0], "archive-first");
  assert.equal(localCollectorEnrollmentKeys([])[0], undefined);
  const source = readFileSync(new URL("../device-exporters/enrollment-form.tsx", import.meta.url), "utf8");
  assert.ok(source.includes("placeholder={collectorConnectorIds[0]}"));
});

test("the upload preview uses the manifest's file label and falls back to the service name", () => {
  assert.equal(uploadFileLabel(shipped("strava"), "fallback"), "Strava account export");
  const whatsapp = shipped("whatsapp");
  assert.equal(uploadFileLabel(whatsapp, "fallback"), "WhatsApp chat export");
  assert.equal(uploadFileLabel({ ...whatsapp, setup: undefined }, "fallback"), "WhatsApp export");
  assert.equal(uploadFileLabel({ display_name: "Archive" }, "fallback"), "Archive export");
  assert.equal(uploadFileLabel(null, "fallback"), "fallback export");
});
