// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Grant packages belong to the person who approved them. With two people on one
 * install, the list, count, detail and cumulative-lineage reads answer only for
 * the person they are asked for, and a call without a minted scope is refused.
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  countGrantPackagesForOwner,
  createHostedMcpGrantPackage,
  getCumulativeClientAccessForPackage,
  getGrantPackageForOwner,
  listGrantPackagesForOwner,
} from "../server/auth.ts";
import { createSqliteConnectorInstanceStore } from "../server/stores/connector-instance-store.ts";
import { scopeFor } from "./helpers/scope-for.ts";
import { createSqliteConsentDeviceAuthDriver } from "./helpers/sqlite-consent-device-auth-driver.ts";

const A = "person_a_packages";
const B = "person_b_packages";

async function packageFor(driver: ReturnType<typeof createSqliteConsentDeviceAuthDriver>, subjectId: string): Promise<string> {
  const now = new Date().toISOString();
  const instanceId = `cin_${subjectId}`;
  await createSqliteConnectorInstanceStore().upsert({
    connectorId: "spotify",
    connectorInstanceId: instanceId,
    createdAt: now,
    displayName: `${subjectId}@example.com`,
    ownerSubjectId: subjectId,
    sourceBinding: { account: `${subjectId}@example.com` },
    sourceBindingKey: `${subjectId}@example.com`,
    sourceKind: "account",
    status: "active",
    updatedAt: now,
  });
  const result = await createHostedMcpGrantPackage({
    authorizationDetails: [
      {
        access_mode: "continuous",
        purpose_code: "https://pdpp.dev/purpose/personal_ai_assistant",
        purpose_description: "Use this data for personal ai assistant.",
        source: { id: driver.getRegisteredConnectorId(), kind: "connector" },
        streams: [{ fields: ["*"], instance_ids: [instanceId], name: "top_artists" }],
        type: "https://pdpp.dev/data-access",
      },
    ],
    clientId: driver.getRegisteredClientId(),
    connectionIds: [instanceId],
    storageBindings: [{ connector_id: "spotify" }],
    subjectId,
  });
  return result.package_id as string;
}

test("one person's grant packages are invisible to the other in every read", async () => {
  const driver = createSqliteConsentDeviceAuthDriver();
  await driver.setup();
  try {
    const packageA = await packageFor(driver, A);
    const packageB = await packageFor(driver, B);

    const listedByB = (await listGrantPackagesForOwner({ limit: 50, scope: scopeFor(B) })) as { data: { package_id: string }[] };
    assert.deepEqual(listedByB.data.map((row) => row.package_id), [packageB]);
    assert.equal(await countGrantPackagesForOwner(scopeFor(A)), 1);
    assert.equal(await countGrantPackagesForOwner(scopeFor(B)), 1);

    assert.equal(await getGrantPackageForOwner(packageA, scopeFor(B)), null, "B reads A's package detail");
    assert.equal(await getCumulativeClientAccessForPackage(packageA, scopeFor(B)), null, "B reads A's lineage");
    assert.ok(await getGrantPackageForOwner(packageA, scopeFor(A)), "A still reads their own package");
    assert.ok(await getCumulativeClientAccessForPackage(packageA, scopeFor(A)), "A still reads their own lineage");
  } finally {
    await driver.teardown?.();
  }
});

test("a grant-package read refuses a scope this module did not make", async () => {
  const forged = { kind: "person", personId: A, source: "owner_session" } as never;
  await assert.rejects(() => countGrantPackagesForOwner(forged), /person scope is required/);
  await assert.rejects(() => getGrantPackageForOwner("gpkg_x", forged), /person scope is required/);
  await assert.rejects(() => listGrantPackagesForOwner({ scope: forged }), /person scope is required/);
});
