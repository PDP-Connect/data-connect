// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { closeDb, initDb } from "../server/db.ts";
import { readPairwiseAsInstanceAuthority, recordPairwiseAsInstanceAuthority } from "../server/pairwise-as-context.ts";
import {
  createPairwiseBindingProducer,
  type PairwiseBackfillOutcome,
  type PairwiseBindingInstance,
  type PairwiseBindingSources,
  retryPairwiseBackfill,
} from "../server/pairwise-as-bindings.ts";

const ownerOf = (_label: string, instances: () => Promise<PairwiseBindingInstance[]>) => ({ instances });

const instance = (id: string): PairwiseBindingInstance => ({
  connectorId: `connector-${id}`,
  connectorInstanceId: `cin_${id}`,
  ownerSubjectId: "owner-a",
  revokedAt: null,
  status: "active",
});

function sources(overrides: Partial<PairwiseBindingSources> & { failFor?: string }): {
  seen: string[];
  sources: PairwiseBindingSources;
} {
  const seen: string[] = [];
  return {
    seen,
    sources: {
      context: {} as PairwiseBindingSources["context"],
      declaredSource: async (connectorId) => {
        seen.push(connectorId);
        if (connectorId === `connector-${overrides.failFor}`) {
          throw new Error("this connector's manifest could not be read");
        }
        return null;
      },
      getInstance: async () => null,
      listInstanceOwners: async () => [ownerOf("owner-a", async () => [instance("a"), instance("b"), instance("c")])],
      listOwnerInstances: async () => [instance("a"), instance("b"), instance("c")],
      ...overrides,
    },
  };
}

test("one instance whose authority cannot be recorded does not stop the backfill, and its failure is handed on", async () => {
  const { seen, sources: s } = sources({ failFor: "b" });
  const failures: string[] = [];
  const producer = createPairwiseBindingProducer(s, {
    onBackfillError: (failed, error) => void failures.push(`${failed.connectorInstanceId}: ${(error as Error).message}`),
  });
  await producer.backfill();
  assert.deepEqual(seen, ["connector-a", "connector-b", "connector-c"], "every instance is tried, the one after the failure too");
  assert.deepEqual(failures, ["cin_b: this connector's manifest could not be read"]);
});

test("before the identity context is ready, an introspection gets no bindings and no handle is invented", async () => {
  const { sources: s } = sources({});
  const { PairwiseAsIdentityContextSlot } = await import("../server/pairwise-as-context.ts");
  const producer = createPairwiseBindingProducer({ ...s, context: new PairwiseAsIdentityContextSlot() });
  const info = {
    active: true,
    client_id: "client-a",
    grant: { source: { id: "source-a" }, source_declaration: { version: "1" }, streams: [{ instance_ids: [], name: "items" }] },
    pdpp_token_kind: "client",
    subject_id: "owner-a",
  };
  const attached = await producer.attach(info);
  assert.equal("pdpp_instance_bindings" in attached, false, "the RS reads an absent binding as grant_invalid (403)");
  const owner = await producer.attach({ active: true, pdpp_token_kind: "owner", subject_id: "owner-a" });
  assert.equal("pdpp_instance_bindings" in owner, false);
});

function infoFor(instanceId: string) {
  return {
    active: true,
    client_id: "client-a",
    grant: { source: { id: "source-a" }, source_declaration: { version: "v1" }, streams: [{ instance_ids: [instanceId], name: "items" }] },
    pdpp_token_kind: "client",
    subject_id: "owner-a",
  };
}

test("a storage error while building bindings returns the answer unchanged and is handed on", async () => {
  const failures: unknown[] = [];
  const { sources: s } = sources({});
  const { PairwiseAsIdentityContextSlot } = await import("../server/pairwise-as-context.ts");
  const context = new PairwiseAsIdentityContextSlot();
  context.ensureClientSector = async () => {
    throw new Error("database is busy");
  };
  const producer = createPairwiseBindingProducer({ ...s, context }, { onAttachError: (_info, error) => void failures.push(error) });
  const info = infoFor("cin_a");
  assert.equal(await producer.attach(info), info, "the very answer given, not a copy with a new member");
  assert.equal(failures.length, 1);
  assert.match((failures[0] as Error).message, /database is busy/);
});

test("one grant instance whose declaration is empty does not stop the repair of the grant's other instances, and is handed on", async () => {
  const { PairwiseAsIdentityContextSlot } = await import("../server/pairwise-as-context.ts");
  initDb(":memory:");
  try {
    const context = new PairwiseAsIdentityContextSlot();
    await context.initializeFromStorage("https://as.example");
    const errors: string[] = [];
    const { sources: s } = sources({
      context,
      declaredSource: async (connectorId) =>
        connectorId === "connector-a" ? { declarationVersion: "v1", sourceId: "" } : { declarationVersion: "v1", sourceId: "source-a" },
      getInstance: async (id) => instance(id.slice("cin_".length)),
    });
    const info = infoFor("cin_a");
    info.grant.streams[0]?.instance_ids.push("cin_b");
    Object.assign(info.grant, { client: { client_id: "client-a" }, grant_id: "grt_core", subject: { id: "owner-a" } });
    const attached = await createPairwiseBindingProducer(s, {
      onAttachError: (_info, error) => void errors.push((error as Error).message),
    }).attach(info);
    assert.ok(
      await readPairwiseAsInstanceAuthority("cin_b", "owner-a", "v1"),
      "the instance listed after the failed one still has its authority recorded"
    );
    assert.equal(await readPairwiseAsInstanceAuthority("cin_a", "owner-a", "v1"), null);
    assert.match(errors[0] ?? "", /declares an empty source id/, "the failed instance is reported first, by its own error");
    // The grant is then refused as a whole, because one of its instances has no trusted authority; that is not a
    // dropped binding the app could miss, it is no binding set at all, reported once more.
    assert.equal("pdpp_instance_bindings" in attached, false);
    assert.equal(errors.length, 2);
  } finally {
    closeDb();
  }
});

async function withAuthorityDb(run: () => Promise<void>) {
  initDb(":memory:");
  try {
    await run();
  } finally {
    closeDb();
  }
}

test("a retained authority that names the declared source is kept whatever aliases it carries", () =>
  withAuthorityDb(async () => {
    await recordPairwiseAsInstanceAuthority({
      acceptedLegacySourceAliases: ["legacy-source"],
      canonicalSourceId: "source-a",
      declarationVersion: "v1",
      internalInstanceId: "cin_a",
      subjectId: "owner-a",
    });
    const failures: string[] = [];
    const { sources: s } = sources({
      declaredSource: async () => ({ declarationVersion: "v1", sourceId: "source-a" }),
      listInstanceOwners: async () => [ownerOf("owner-a", async () => [instance("a")])],
    });
    await createPairwiseBindingProducer(s, { onBackfillError: (_i, e) => void failures.push((e as Error).message) }).backfill();
    assert.deepEqual(failures, []);
    const kept = await readPairwiseAsInstanceAuthority("cin_a", "owner-a", "v1");
    assert.deepEqual(kept?.acceptedLegacySourceAliases, ["legacy-source"]);
  }));

test("a retained authority that names a different source is a conflict", () =>
  withAuthorityDb(async () => {
    await recordPairwiseAsInstanceAuthority({
      canonicalSourceId: "source-other",
      declarationVersion: "v1",
      internalInstanceId: "cin_a",
      subjectId: "owner-a",
    });
    const failures: string[] = [];
    const { sources: s } = sources({
      declaredSource: async () => ({ declarationVersion: "v1", sourceId: "source-a" }),
      listInstanceOwners: async () => [ownerOf("owner-a", async () => [instance("a")])],
    });
    await createPairwiseBindingProducer(s, { onBackfillError: (_i, e) => void failures.push((e as Error).message) }).backfill();
    assert.equal(failures.length, 1);
  }));

const outcome = (failures: number): PairwiseBackfillOutcome => ({ failures, undeclared: [] });

const ownedBy = (id: string, owner: string): PairwiseBindingInstance => ({ ...instance(id), ownerSubjectId: owner });

test("one owner whose instances cannot be listed does not stop the other owners, and is handed on by owner", async () => {
  const { seen, sources: s } = sources({});
  const failures: string[] = [];
  const producer = createPairwiseBindingProducer(
    {
      ...s,
      declaredSource: async (connectorId) => {
        seen.push(connectorId);
        return null;
      },
      listInstanceOwners: async () =>
        ["owner-1", "owner-2", "owner-3"].map((owner) =>
          ownerOf(owner, async () => {
            if (owner === "owner-2") {
              throw new Error("this owner's rows could not be read");
            }
            return [ownedBy(owner.slice(-1), owner)];
          })
        ),
    },
    { onBackfillError: (scope) => void failures.push(String(scope.ownerOrdinal)) }
  );
  const result = await producer.backfill();
  assert.deepEqual(seen, ["connector-1", "connector-3"], "the owners after the failure are still backfilled");
  assert.deepEqual(failures, ["2"], "reported by its place in the pass, not by an account id");
  assert.equal(result.failures, 1);
});

test("a backfill that cannot list the owners reports one failure and does not throw", async () => {
  const { sources: s } = sources({});
  const failures: unknown[] = [];
  const producer = createPairwiseBindingProducer(
    {
      ...s,
      listInstanceOwners: async () => {
        throw new Error("the instance store is down");
      },
    },
    { onBackfillError: (_scope, error) => void failures.push(error) }
  );
  assert.equal((await producer.backfill()).failures, 1);
  assert.equal(failures.length, 1);
});

test("an instance whose connector declares no source is reported apart from one whose source could not be resolved", async () => {
  const errors: string[] = [];
  const { sources: s } = sources({
    declaredSource: async (connectorId) => {
      if (connectorId === "connector-a") {
        return null;
      }
      throw new Error("manifest unreadable");
    },
    listInstanceOwners: async () => [ownerOf("owner-a", async () => [instance("a"), instance("b")])],
  });
  const result = await createPairwiseBindingProducer(s, {
    onBackfillError: (scope) => void errors.push(scope.connectorInstanceId ?? "?"),
  }).backfill();
  assert.deepEqual(result.undeclared, ["cin_a"]);
  assert.equal(result.failures, 1);
  assert.deepEqual(errors, ["cin_b"], "only the failed resolution is an error; undeclared is not");
});

for (const [label, declared, message] of [
  ["source id", { declarationVersion: "v1", sourceId: "" }, /declares an empty source id/],
  ["declaration version", { declarationVersion: "", sourceId: "source-a" }, /declares an empty source declaration version/],
] as const) {
  test(`a connector that declares an empty ${label} is refused with a clear error`, async () => {
    const errors: string[] = [];
    const { sources: s } = sources({ declaredSource: async () => declared, listInstanceOwners: async () => [ownerOf("owner-a", async () => [instance("a")])] });
    const result = await createPairwiseBindingProducer(s, {
      onBackfillError: (_scope, error) => void errors.push((error as Error).message),
    }).backfill();
    assert.equal(result.failures, 1);
    assert.equal(errors.length, 1);
    assert.match(errors.join(), message);
    assert.match(errors.join(), /connector-a/, "the error names the connector");
  });
}

test("one owner instance whose source cannot be resolved is left out and reported; the others keep their bindings", async () => {
  const { PairwiseAsIdentityContextSlot } = await import("../server/pairwise-as-context.ts");
  initDb(":memory:");
  try {
    const context = new PairwiseAsIdentityContextSlot();
    await context.initializeFromStorage("https://as.example");
    const errors: string[] = [];
    const { sources: s } = sources({
      context,
      declaredSource: async (connectorId) => {
        if (connectorId === "connector-b") {
          throw new Error("manifest unreadable");
        }
        return { declarationVersion: "v1", sourceId: `source-${connectorId.slice(-1)}` };
      },
    });
    const attached = await createPairwiseBindingProducer(s, {
      onAttachError: (_info, error) => void errors.push((error as Error).message),
    }).attach({ active: true, pdpp_token_kind: "owner", subject_id: "owner-a" });
    const bindings = attached.pdpp_instance_bindings as Array<{ rs_instance: string }>;
    assert.deepEqual(bindings.map((binding) => binding.rs_instance), ["cin_a", "cin_c"]);
    assert.deepEqual(errors, ["manifest unreadable"]);
  } finally {
    closeDb();
  }
});

test("connections of one connector share one read of its source, and the next answer reads it again", async () => {
  const { PairwiseAsIdentityContextSlot } = await import("../server/pairwise-as-context.ts");
  initDb(":memory:");
  try {
    const context = new PairwiseAsIdentityContextSlot();
    await context.initializeFromStorage("https://as.example");
    const read: string[] = [];
    const failures: unknown[] = [];
    const { sources: s } = sources({
      context,
      declaredSource: async (connectorId) => {
        read.push(connectorId);
        if (connectorId === "connector-bad") throw new Error("manifest unreadable");
        return { declarationVersion: "v1", sourceId: "source-a" };
      },
      listOwnerInstances: async () =>
        [["a", "a"], ["b", "a"], ["c", "bad"], ["d", "bad"]].map(([id, connector]) => ({
          ...instance(String(id)),
          connectorId: `connector-${connector}`,
        })),
    });
    const producer = createPairwiseBindingProducer(s, { onAttachError: (_info, error) => void failures.push(error) });
    for (const answers of [1, 2]) {
      // biome-ignore lint/performance/noAwaitInLoops: the second answer comes after the first.
      const attached = await producer.attach({ active: true, pdpp_token_kind: "owner", subject_id: "owner-a" });
      const bindings = attached.pdpp_instance_bindings as Array<{ rs_instance: string }>;
      assert.deepEqual(bindings.map((binding) => binding.rs_instance), ["cin_a", "cin_b"]);
      assert.equal(failures.length, 2 * answers, "each connection of the unreadable connector is reported");
      assert.deepEqual(read, Array.from({ length: answers }, () => ["connector-a", "connector-bad"]).flat());
    }
  } finally {
    closeDb();
  }
});

test("an owner token names paused and disconnected accounts, but no abandoned setup", async () => {
  const { PairwiseAsIdentityContextSlot } = await import("../server/pairwise-as-context.ts");
  initDb(":memory:");
  try {
    const context = new PairwiseAsIdentityContextSlot();
    await context.initializeFromStorage("https://as.example");
    const { sources: s } = sources({
      context,
      declaredSource: async () => ({ declarationVersion: "v1", sourceId: "source-a" }),
      listOwnerInstances: async () => [
        instance("active"),
        { ...instance("paused"), status: "paused" },
        { ...instance("disconnected"), sourceBinding: { kind: "account" }, status: "revoked" },
        { ...instance("abandoned"), sourceBinding: { kind: "browser_enrollment_shell" }, status: "revoked" },
        { ...instance("draft"), status: "draft" },
      ],
    });
    const attached = await createPairwiseBindingProducer(s, {}).attach({
      active: true,
      pdpp_token_kind: "owner",
      subject_id: "owner-a",
    });
    const bindings = attached.pdpp_instance_bindings as Array<{ rs_instance: string }>;
    assert.deepEqual(bindings.map((binding) => binding.rs_instance).sort(), ["cin_active", "cin_disconnected", "cin_paused"]);
  } finally {
    closeDb();
  }
});

test("the backfill is retried after each delay until a pass has no failures", async () => {
  const waited: number[] = [];
  const passes = [outcome(2), outcome(1), outcome(0)];
  let ran = 0;
  const last = await retryPairwiseBackfill({
    backfill: async () => passes[ran++] ?? outcome(0),
    delaysMs: [10, 20, 30, 40],
    wait: async (ms) => void waited.push(ms),
  });
  assert.equal(ran, 3, "it stops at the first clean pass");
  assert.deepEqual(waited, [10, 20, 30]);
  assert.equal(last?.failures, 0);
});

test("the backfill retry gives up after its last delay and returns the last outcome", async () => {
  let ran = 0;
  const last = await retryPairwiseBackfill({
    backfill: async () => outcome(++ran),
    delaysMs: [1, 2],
    wait: async () => undefined,
  });
  assert.equal(ran, 2);
  assert.equal(last?.failures, 2);
});

test("the backfill retry stops without running when it is aborted during a wait", async () => {
  const controller = new AbortController();
  let ran = 0;
  const last = await retryPairwiseBackfill({
    backfill: async () => outcome(++ran),
    delaysMs: [1, 2],
    signal: controller.signal,
    wait: async () => controller.abort(),
  });
  assert.equal(ran, 0);
  assert.equal(last, null);
});

test("a backfill told to stop during its work stops before the next instance and the next owner", async () => {
  const controller = new AbortController();
  const touched: string[] = [];
  const { sources: s } = sources({});
  const producer = createPairwiseBindingProducer({
    ...s,
    declaredSource: async (connectorId) => {
      touched.push(connectorId);
      controller.abort();
      return null;
    },
    listInstanceOwners: async () =>
      ["owner-1", "owner-2"].map((owner) =>
        ownerOf(owner, async () => [ownedBy(`${owner.slice(-1)}1`, owner), ownedBy(`${owner.slice(-1)}2`, owner)])
      ),
  });
  await producer.backfill(controller.signal);
  assert.deepEqual(touched, ["connector-11"], "nothing is read or written after the stop, not the next row or owner");
});

test("a backfill told to stop before it starts touches nothing", async () => {
  const controller = new AbortController();
  controller.abort();
  const listed: string[] = [];
  const { sources: s } = sources({});
  const producer = createPairwiseBindingProducer({
    ...s,
    listInstanceOwners: async () => {
      listed.push("owners");
      return [ownerOf("owner-1", async () => [])];
    },
  });
  await producer.backfill(controller.signal);
  assert.deepEqual(listed, []);
});

test("the retry hands its stop signal to the pass in progress and waits for that pass before returning", async () => {
  const controller = new AbortController();
  const events: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let sawSignal: AbortSignal | undefined;
  const retry = retryPairwiseBackfill({
    backfill: async (signal) => {
      sawSignal = signal;
      events.push("pass started");
      await gate;
      events.push("pass finished");
      return outcome(1);
    },
    delaysMs: [1, 2],
    signal: controller.signal,
    wait: async () => undefined,
  }).then((last) => {
    events.push("retry returned");
    return last;
  });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  assert.equal(sawSignal, controller.signal);
  assert.deepEqual(events, ["pass started"], "the retry has not returned while a pass is still working");
  release();
  await retry;
  assert.deepEqual(events, ["pass started", "pass finished", "retry returned"], "and it does not start another pass");
});

test("a failure hook that throws does not stop the owners and instances after it", async () => {
  const touched: string[] = [];
  const { sources: s } = sources({});
  const producer = createPairwiseBindingProducer(
    {
      ...s,
      declaredSource: async (connectorId) => {
        touched.push(connectorId);
        throw new Error("manifest unreadable");
      },
      listInstanceOwners: async () =>
        ["owner-1", "owner-2", "owner-3"].map((owner) =>
          ownerOf(owner, async () => {
            if (owner === "owner-1") {
              throw new Error("rows unreadable");
            }
            return [ownedBy(`${owner.slice(-1)}1`, owner), ownedBy(`${owner.slice(-1)}2`, owner)];
          })
        ),
    },
    {
      onBackfillError: () => {
        throw new Error("the logger is broken");
      },
    }
  );
  const result = await producer.backfill();
  assert.deepEqual(touched, ["connector-21", "connector-22", "connector-31", "connector-32"]);
  assert.equal(result.failures, 5);
});

test("an attach hook that throws does not drop the bindings after the failed instance", async () => {
  const { PairwiseAsIdentityContextSlot } = await import("../server/pairwise-as-context.ts");
  initDb(":memory:");
  try {
    const context = new PairwiseAsIdentityContextSlot();
    await context.initializeFromStorage("https://as.example");
    const { sources: s } = sources({
      context,
      declaredSource: async (connectorId) => {
        if (connectorId === "connector-a") {
          throw new Error("manifest unreadable");
        }
        return { declarationVersion: "v1", sourceId: `source-${connectorId.slice(-1)}` };
      },
    });
    const attached = await createPairwiseBindingProducer(s, {
      onAttachError: () => {
        throw new Error("the logger is broken");
      },
    }).attach({ active: true, pdpp_token_kind: "owner", subject_id: "owner-a" });
    const bindings = attached.pdpp_instance_bindings as Array<{ rs_instance: string }>;
    assert.deepEqual(bindings.map((binding) => binding.rs_instance), ["cin_b", "cin_c"]);
  } finally {
    closeDb();
  }
});

// The scope and the outcome handed to callers are what ends up in logs. They must not carry an account's subject id:
// not as an owner label, and not inside an instance object that holds one.
test("a backfill hands out no owner subject id in any failure scope, undeclared entry or serialized error", async () => {
  const SENTINEL = "SENTINEL-owner-subject-7f3a";
  const scopes: unknown[] = [];
  const errors: unknown[] = [];
  const owned = (id: string): PairwiseBindingInstance => ({ ...instance(id), ownerSubjectId: SENTINEL });
  const { sources: s } = sources({});
  const producer = createPairwiseBindingProducer(
    {
      ...s,
      declaredSource: async (connectorId) => {
        if (connectorId === "connector-undeclared") {
          return null;
        }
        if (connectorId === "connector-empty") {
          return { declarationVersion: "v1", sourceId: "" };
        }
        throw new Error("manifest unreadable");
      },
      listInstanceOwners: async () => [
        ownerOf(SENTINEL, async () => {
          throw new Error("rows unreadable");
        }),
        ownerOf(SENTINEL, async () => [owned("a"), owned("empty"), owned("undeclared")]),
      ],
    },
    {
      onBackfillError: (scope, error) => {
        scopes.push(scope);
        errors.push(error);
      },
    }
  );
  const result = await producer.backfill();
  const everything = JSON.stringify({
    errors: errors.map((error) => ({ message: (error as Error).message, stack: (error as Error).stack ?? "" })),
    result,
    scopes,
  });
  assert.equal(scopes.length, 3, "the failures were reported");
  assert.doesNotMatch(everything, new RegExp(SENTINEL, "u"));
  assert.deepEqual(result.undeclared, ["cin_undeclared"], "undeclared entries are instance ids");
});

test("a failure scope names the owner by its place in this pass, and the instance by its stored id", async () => {
  const scopes: unknown[] = [];
  const { sources: s } = sources({});
  await createPairwiseBindingProducer(
    {
      ...s,
      declaredSource: async () => {
        throw new Error("manifest unreadable");
      },
      listInstanceOwners: async () => [
        ownerOf("a", async () => {
          throw new Error("rows unreadable");
        }),
        ownerOf("b", async () => [instance("x")]),
      ],
    },
    { onBackfillError: (scope) => void scopes.push(scope) }
  ).backfill();
  assert.deepEqual(scopes, [
    { ownerOrdinal: 1 },
    { connectorId: "connector-x", connectorInstanceId: "cin_x", ownerOrdinal: 2 },
  ]);
});
