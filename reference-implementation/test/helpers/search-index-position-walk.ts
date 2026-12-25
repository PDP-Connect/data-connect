// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Generated orders of what happens to a source while its index by meaning is
 * made: saves, changes, deletes, resets, new descriptions (also without fields
 * or without the stream), full checks, another model, stops and passes, also in
 * the middle of a pass or of a cleanup. The rules that each walk checks:
 *
 * - The entries are the ones that the records and the declared fields ask for,
 *   or the source is queued.
 * - A stop costs at most one page. Only a new description, another model, a
 *   full check, a reset or the first pass makes the server read all records.
 * - When everything is quiet, a full check finds nothing to change.
 *
 * A failure prints the seed and the steps; run that seed alone to repeat it.
 */

import assert from "node:assert/strict";
import { registerConnector } from "../../server/auth.ts";
import { deleteAllRecords, drainConnectorInstanceIndexWorkForTests, ingestRecord } from "../../server/records.ts";
import { reconcileSearchIndexDirtyScope } from "../../server/search-index-reconcile.ts";
import {
  __setSemanticRepairPageSizeForTest,
  __setSemanticRepairPhaseHookForTest,
  configureSemanticBackend,
  getSemanticBackend,
  makeStubBackend,
  semanticIndexBackfillForManifest,
} from "../../server/search-semantic.ts";
import {
  type DirtySearchIndexScope,
  isSearchIndexScopeDirty,
  listDirtySearchIndexScopes,
  rearmSearchIndexDirtyScope,
} from "../../server/stores/search-index-dirty-store.ts";
import { withFixtureSourceDeclaration } from "./fixture-source-declaration.ts";

// Index writes wait until a source was not saved to for a while. Here each save is followed by one at once.
process.env.PDPP_INGEST_BACKGROUND_QUIET_MS = "1";

export const STREAM = "large";
const KEYS = ["a", "b", "c", "d", "e"];
/** What a description says of the stream: its fields for search by meaning, none, or no such stream (null). */
type Described = readonly string[] | null;
const DESCRIPTIONS: readonly Described[] = [["subject"], ["prose"], ["prose", "subject"], [], null];
const TEXTS = ["", "one", "two", "three"];

export interface PositionEntry {
  readonly input_identity: string | null;
  readonly record_key: string;
  readonly scope_key: string;
}

/** What a walk needs to know from the database under test. */
export interface PositionStore {
  readonly entries: (instance: string) => Promise<readonly PositionEntry[]> | readonly PositionEntry[];
  readonly mark: (key: { connectorId: string; connectorInstanceId: string; stream: string }, full: boolean) => Promise<void> | void;
}

/** The queue entry of a source, also when it waits for its next try after a pass that failed. */
export async function queuedScope(connectorInstanceId: string): Promise<DirtySearchIndexScope | undefined> {
  const find = async () =>
    (await listDirtySearchIndexScopes(1000)).find((scope) => scope.connectorInstanceId === connectorInstanceId);
  const scope = await find();
  if (scope || !(await isSearchIndexScopeDirty({ connectorInstanceId, stream: STREAM }))) return scope;
  await rearmSearchIndexDirtyScope({ connectorInstanceId, stream: STREAM });
  return find();
}

export function positionManifest(connector: string, semanticFields: Described) {
  const source = `https://sources.example/${connector}`;
  const stream = (name: string, fields: readonly string[]) => ({
    name,
    primary_key: ["id"],
    ...(fields.length > 0 ? { query: { search: { semantic_fields: [...fields] } } } : {}),
    schema: {
      properties: { id: { type: "string" }, prose: { type: "string" }, subject: { type: "string" } },
      required: ["id"],
      type: "object",
    },
    selection: { fields: true, resources: true },
    semantics: "mutable_state",
  });
  return withFixtureSourceDeclaration(
    {
      capabilities: { human_interaction: [] },
      connector_id: connector,
      display_name: connector,
      manifest_uri: source,
      protocol_version: "0.1.0",
      streams: [stream("other", []), ...(semanticFields ? [stream(STREAM, semanticFields)] : [])],
      version: "0.1.0",
    },
    { sourceId: source }
  );
}

function randomSource(seed: number) {
  let state = seed;
  const next = () => {
    // mulberry32: small, and the same everywhere.
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
  const below = (limit: number) => Math.floor(next() * limit);
  return { below, chance: (part: number) => next() < part, pick: <T>(from: readonly T[]): T => from[below(from.length)] as T };
}

class Stopped extends Error {}

export async function walkSearchIndexPosition(seed: number, store: PositionStore): Promise<void> {
  const random = randomSource(seed);
  const connector = `position-walk-${seed}`;
  const instance = `cin_position_walk_${seed}`;
  const key = { connectorId: connector, connectorInstanceId: instance, stream: STREAM };
  const target = { connector_id: connector, connector_instance_id: instance };
  const steps: string[] = [];
  const records = new Map<string, Record<string, string>>();
  const identityOfText = new Map<string, string>();
  const identitiesOfOlderModels = new Set<string | null>();
  const givenBackend = getSemanticBackend();
  const startModel = () => {
    const stub = makeStubBackend({ dimensions: 8 });
    const name = model;
    configureSemanticBackend({
      ...stub,
      embedDocument: async (text: string) => {
        await whileEmbedding();
        return stub.embedDocument(text);
      },
      model: () => name,
    });
  };
  let described: Described = random.pick(DESCRIPTIONS);
  let model = "model 0";
  let models = 0;
  /** What happens while the model makes an entry. */
  let whileEmbedding: () => Promise<void> | void = () => undefined;
  let saves = 0;
  let passes = 0;
  let reasonsToReadAll = 1;
  let begun = 0;
  let pagesRead = 0;

  const save = async (deferIndexes: boolean, recordKey = random.pick(KEYS)) => {
    saves += 1;
    if (records.has(recordKey) && random.chance(0.35)) {
      steps.push(`delete ${recordKey}${deferIndexes ? " (index later)" : ""}`);
      records.delete(recordKey);
      await ingestRecord(target, { data: { id: recordKey }, key: recordKey, op: "delete", stream: STREAM }, { deferIndexes });
      return;
    }
    const data: Record<string, string> = { id: recordKey };
    for (const field of ["prose", "subject"]) {
      if (random.chance(0.75)) data[field] = random.pick(TEXTS);
    }
    steps.push(`save ${JSON.stringify(data)}${deferIndexes ? " (index later)" : ""}`);
    records.set(recordKey, data);
    const outcome = await ingestRecord(
      target,
      { data, emitted_at: "2026-12-24T00:00:00.000Z", key: recordKey, stream: STREAM },
      { deferIndexes }
    );
    assert.equal(outcome.accepted, true);
  };
  const publish = async () => {
    described = random.pick(DESCRIPTIONS);
    steps.push(`describe ${JSON.stringify(described)}`);
    reasonsToReadAll += 1;
    await registerConnector(positionManifest(connector, described), { backfillRetrievalIndexes: false });
    await store.mark(key, true);
  };
  const askFullCheck = async () => {
    steps.push("ask a full check");
    reasonsToReadAll += 1;
    await store.mark(key, true);
  };
  const reset = async () => {
    steps.push("reset");
    reasonsToReadAll += 1;
    records.clear();
    await deleteAllRecords(target, STREAM);
  };
  const change = async () => {
    const choice = random.below(10);
    if (choice < 6) await save(true);
    else if (choice < 7) await publish();
    else if (choice < 8) await askFullCheck();
    else if (choice < 9) await reset();
    else await save(false);
  };

  const queued = () => queuedScope(instance);
  const snapshot = async () =>
    (await store.entries(instance))
      .map((entry) => [...(JSON.parse(entry.scope_key) as [string, string]), entry.record_key, entry.input_identity] as const)
      .sort((left, right) => (JSON.stringify(left) < JSON.stringify(right) ? -1 : 1));

  const checkEntries = async () => {
    const declared = described ?? [];
    const missing = new Set<string>();
    for (const [recordKey, data] of records) {
      for (const field of declared) if (data[field]) missing.add(JSON.stringify([field, recordKey]));
    }
    for (const [stream, field, recordKey, identity] of await snapshot()) {
      assert.equal(stream, STREAM);
      const data = records.get(recordKey);
      const text = data?.[field];
      assert.ok(data && text, `${field} of ${recordKey} has an entry without a text`);
      assert.ok(!identitiesOfOlderModels.has(identity), `${field} of ${recordKey} has the entry of an older model`);
      const known = identityOfText.get(text) ?? identity;
      assert.equal(identity, known, `${field} of ${recordKey} has the entry of another text`);
      assert.ok(identity && [...identityOfText].every(([other, its]) => other === text || its !== identity));
      identityOfText.set(text, identity);
      // An older field keeps its entry while the record holds none of the declared fields.
      assert.ok(
        declared.includes(field) || (declared.length > 0 && !declared.some((name) => Object.hasOwn(data, name))),
        `${field} of ${recordKey} is not declared any more`
      );
      missing.delete(JSON.stringify([field, recordKey]));
    }
    assert.deepEqual([...missing], [], "entries that are missing");
  };

  /**
   * One pass, from the queue or from a start of the server; in it, one stop or
   * one change at one of the first `places`. Returns whether it came to its end.
   */
  const pass = async (disturb: boolean, places = 9): Promise<boolean> => {
    passes += 1;
    let at = disturb ? random.below(places) : -1;
    const stop = random.chance(0.5);
    let stopped = false;
    const moment = async (phase: string) => {
      at -= 1;
      if (at === -1 || (disturb && at === -2 && !stop)) {
        steps.push(`  at ${phase}: ${stop ? "stop" : "change"}`);
        if (stop) {
          stopped = true;
          throw new Stopped(`stopped at ${phase}`);
        }
        await change();
      }
    };
    whileEmbedding = () => moment("the model");
    __setSemanticRepairPhaseHookForTest(async (phase, scope) => {
      if (scope.connectorInstanceId !== instance || scope.stream !== STREAM) return;
      if (phase === "after-page-publish") pagesRead += 1;
      await moment(phase);
      if (phase === "before-progress-upsert") begun += 1;
    });
    try {
      const scope = await queued();
      if (scope && random.chance(0.8)) {
        const { outcome } = await reconcileSearchIndexDirtyScope(scope);
        steps.push(`pass: ${outcome}`);
        return outcome === "converged";
      }
      const manifest = { ...positionManifest(connector, described), storage_binding: { connector_instance_id: instance } };
      await semanticIndexBackfillForManifest({ manifest });
      steps.push("start of the server");
      return true;
    } catch (error) {
      steps.push(`start of the server: ${(error as Error).message}`);
      // A change in the middle may end a pass; nothing else may.
      if (!(stopped || disturb)) throw error;
      return false;
    } finally {
      whileEmbedding = () => undefined;
      __setSemanticRepairPhaseHookForTest(null);
    }
  };

  const settle = async () => {
    // Each pass answers what was asked before it, so the second one is quiet.
    for (let round = 0; round < 3 && (await queued()); round += 1) {
      const scope = await queued();
      assert.ok(scope);
      __setSemanticRepairPhaseHookForTest((phase, at) => {
        if (at.connectorInstanceId !== instance) return;
        if (phase === "after-page-publish") pagesRead += 1;
        if (phase === "before-progress-upsert") begun += 1;
      });
      passes += 1;
      assert.equal((await reconcileSearchIndexDirtyScope(scope)).outcome, "converged");
      __setSemanticRepairPhaseHookForTest(null);
    }
    assert.equal(await queued(), undefined, "nothing is left to do");
    await checkEntries();
  };

  /**
   * An update brings another model or description. Nothing marks the source for
   * it: the start has to see it. A start that stopped is followed by another
   * one, of the same version, of a next one or of the one before.
   */
  const startAfterUpdate = async () => {
    // Mostly a source is at rest when an update comes.
    if (random.chance(0.7)) await settle();
    const before = described;
    let stopped = false;
    do {
      reasonsToReadAll += 1;
      if (stopped && random.chance(0.6)) {
        described = before;
        steps.push(`back to the version that describes ${JSON.stringify(described)}`);
        await registerConnector(positionManifest(connector, described), { backfillRetrievalIndexes: false });
      } else if (random.chance(0.3)) {
        models += 1;
        model = `model ${models}`;
        steps.push(`update to ${model}`);
        for (const identity of identityOfText.values()) identitiesOfOlderModels.add(identity);
        identityOfText.clear();
        startModel();
      } else {
        described = random.pick(random.chance(0.5) ? [[], null] : DESCRIPTIONS);
        steps.push(`update that describes ${JSON.stringify(described)}`);
        await registerConnector(positionManifest(connector, described), { backfillRetrievalIndexes: false });
      }
      // biome-ignore lint/performance/noAwaitInLoops: one start follows the other.
      stopped = !(await pass(random.chance(0.7), 5));
    } while (stopped && !(await queued()));
  };

  try {
    startModel();
    // One or a few records to a page, so that every walk has many pages.
    __setSemanticRepairPageSizeForTest(1 + random.below(4));
    await registerConnector(positionManifest(connector, described), { backfillRetrievalIndexes: false });
    // Enough entries that a cleanup has more than one page.
    // biome-ignore lint/performance/noAwaitInLoops: versions follow the keys.
    for (const recordKey of KEYS) await save(true, recordKey);
    const length = 8 + random.below(12);
    for (let step = 0; step < length; step += 1) {
      if (random.chance(0.2)) await startAfterUpdate();
      else if (random.chance(0.45)) await pass(random.chance(0.75));
      else await change();
      await drainConnectorInstanceIndexWorkForTests();
      if (!(await queued())) await checkEntries();
    }
    steps.push("finish");
    await settle();
    const atRest = await snapshot();
    assert.ok(begun <= reasonsToReadAll, `${begun} passes from the first record for ${reasonsToReadAll} reasons`);
    // A pass from the first record reads each record once, and a change is read once; a stop repeats one page.
    const most = begun * KEYS.length + saves + passes;
    assert.ok(pagesRead <= most, `${pagesRead} pages read, at most ${most} have a reason`);

    steps.push("full check of the finished index");
    await askFullCheck();
    await settle();
    assert.deepEqual(await snapshot(), atRest, "a full check changes nothing");
  } catch (error) {
    throw new Error(`seed ${seed}: ${(error as Error).message}\n${steps.join("\n")}`, { cause: error });
  } finally {
    __setSemanticRepairPhaseHookForTest(null);
    __setSemanticRepairPageSizeForTest(null);
    configureSemanticBackend(givenBackend);
  }
}
