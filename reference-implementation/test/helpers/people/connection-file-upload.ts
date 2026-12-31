// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import cabinet from "../../../../e2e/scenes/fixtures/manifests/cabinet.json" with { type: "json" };
import { registerConnector } from "../../../server/auth.ts";
import { createConnectionFileUploads, type ConnectionUploadOutcome } from "../../../server/connection-file-uploads.ts";
import { createRequestConnectorInstanceStore } from "../../../server/request-store-factories.ts";
import { CREDENTIAL_ENCRYPTION_KEY_ENV } from "../../../server/stores/credential-encryption.ts";
import { PDPP_MANUAL_UPLOAD_STREAM_CONTENT_TYPE } from "../../../server/transport.ts";
import type { ActorRequest, ActorResponse } from "./actors.ts";
import type { PeopleWorld, PersonId } from "./world.ts";

const root = "/_ref/connections/:connectionId/file-upload";
const connectorId = "people-file-upload";
const registeredWorlds = new WeakSet<PeopleWorld>();
const fields = { passphrase: "fixture-only", code: "fixture-only" };

export function isConnectionFileUploadRoute(template: string): boolean {
  return template === root || template.startsWith(`${root}/`);
}

export async function withUploadTestKey<T>(run: () => Promise<T>): Promise<T> {
  const previous = process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
  process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = "people-upload-fixture-key";
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env[CREDENTIAL_ENCRYPTION_KEY_ENV];
    else process.env[CREDENTIAL_ENCRYPTION_KEY_ENV] = previous;
  }
}

export async function seedConnectionFileUpload(world: PeopleWorld, personId: PersonId, template: string, method: string) {
  const directory = world.server.importBaseDir;
  if (!registeredWorlds.has(world)) {
    await registerConnector({ ...cabinet, connector_id: connectorId, connector_key: connectorId,
      manifest_uri: `https://registry.pdpp.dev/connectors/${connectorId}`,
      source: { ...cabinet.source, id: `https://registry.pdpp.dev/sources/${connectorId}` } });
    registeredWorlds.add(world);
  }
  const tag = personId.toLowerCase();
  const source = {
    connectionId: `cin_people_cabinet_${tag}_${randomUUID()}`,
    connectorId,
    ownerSubjectId: world.people[personId].subject,
  };
  const now = new Date().toISOString();
  await createRequestConnectorInstanceStore().upsert({
    connectorId: source.connectorId,
    connectorInstanceId: source.connectionId,
    ownerSubjectId: source.ownerSubjectId,
    displayName: `Cabinet archive for ${personId}`,
    sourceBinding: { kind: "test_account" },
    sourceBindingKey: source.connectionId,
    sourceKind: "account",
    status: "active",
    createdAt: now,
    updatedAt: now,
  });

  // Drive the real receipt store with controlled run outcomes so each action
  // has the state it needs, without launching a connector or editing a receipt.
  const outcomes = new Map<string, ConnectionUploadOutcome>();
  const uploads = createConnectionFileUploads(directory, {
    runOutcome: async (_source, id) => outcomes.get(id) ?? { state: "running" },
  });
  const bytes = `Cabinet archive belonging to ${personId}`;
  const file = {
    path: `private-${tag}.cabinet`, size: Buffer.byteLength(bytes),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
  const omit = template.endsWith("/omit");
  const relist = template.endsWith("/relist");
  const member = { path: "Folder/item.txt", size: 0, sha256: createHash("sha256").digest("hex") };
  const set = omit || relist ? await uploads.beginFolder(source, 2, file.size, file.path) : await uploads.begin(source, [file]);
  if (omit) {
    await uploads.appendFolderManifest(source, set.id, 0, Readable.from([Buffer.from(JSON.stringify([member, file]))]),
      (entry) => entry as typeof file, async () => true);
  } else if (!relist && !template.endsWith("/chunk")) {
    await uploads.append(source, set.id, 0, 0, Readable.from([Buffer.from(bytes)]));
  }
  async function settle(id: string, outcome: ConnectionUploadOutcome) {
    await uploads.complete(source, id);
    await withUploadTestKey(async () => {
      await uploads.submit(source, id, (directory) => JSON.stringify({ directory, ...fields }));
      const runId = `run_${randomUUID()}`;
      assert.ok(await uploads.bundleForRun(source, runId, id));
      outcomes.set(runId, outcome);
      await uploads.status(source, id);
    });
  }
  if (template === root && method === "POST") await settle(set.id, { state: "accepted" });
  if (template.endsWith("/retry")) await settle(set.id, { state: "retry_needed" });
  if (template.endsWith("/activate")) {
    await settle(set.id, { state: "accepted" });
    const newer = await uploads.begin(source, [file]);
    await uploads.append(source, newer.id, 0, 0, Readable.from([Buffer.from(bytes)]));
    await settle(newer.id, { state: "accepted" });
    assert.equal((await uploads.snapshot(source)).current?.id, newer.id, "restore must start with another file set in use");
  }

  const init = (template.endsWith("/chunk")
    ? { method, headers: { "Content-Type": PDPP_MANUAL_UPLOAD_STREAM_CONTENT_TYPE }, body: bytes }
    : method === "GET" ? { method }
    : { method, body: template === root ? { files: [file] } : template.endsWith("/submit") ? { fields }
      : omit ? { page: 0, indexes: [0] } : relist ? { file_count: 2, total_bytes: file.size, unreadable_count: 0 } : {} }) satisfies ActorRequest;

  return {
    connectionId: source.connectionId,
    uploadId: set.id,
    needles: [source.connectionId, set.id, file.path],
    init,
    path(select = (id: string) => id) {
      const path = template.replace(":connectionId", () => encodeURIComponent(select(source.connectionId)))
        .replace(":uploadId", () => encodeURIComponent(select(set.id)));
      return template.endsWith("/chunk") ? `${path}?index=0&offset=0` : path;
    },
    snapshot: () => uploads.snapshot(source),
    async checkControl(reply: ActorResponse) {
      assert.equal(reply.status, 200, `${method} ${template}: the owner must be able to use the seeded upload`);
      if (template.endsWith("/discard")) {
        assert.deepEqual(reply.body, { discarded: true });
        await assert.rejects(uploads.status(source, set.id), { code: "upload_not_found" });
        return;
      }
      const body = reply.body as { id?: string; upload?: { id?: string }; files?: { offset: number }[]; state?: string };
      if (template === root && method === "POST") {
        assert.ok(body.id && body.id !== set.id, "the owner created another upload for the seeded source");
        return;
      }
      assert.equal(body.id ?? body.upload?.id, set.id, "the control returned the seeded file set");
      if (template.endsWith("/chunk")) assert.equal(body.files?.[0]?.offset, file.size);
      if (omit) assert.equal((await uploads.status(source, set.id)).skipped_files, 1);
      if (relist) assert.equal((await uploads.status(source, set.id)).folder?.manifest_index, 0);
      if (template.endsWith("/activate")) assert.equal((await uploads.snapshot(source)).current?.id, set.id);
      if (template.endsWith("/submit") || template.endsWith("/retry")) {
        assert.equal((await uploads.status(source, set.id)).state, "ready");
      }
    },
  };
}

export type ConnectionFileUploadFixture = Awaited<ReturnType<typeof seedConnectionFileUpload>>;
