// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import { embeddingCacheRow } from "../components/deployment-readiness-rows.ts"
import {
  buildServerPractice,
  plainServerChecks,
  checksHeadline,
  checkWord,
} from "./plain-checks.ts"
for (const state of [
  "fine",
  "search-off",
  "attention",
  "blocked",
  "checking",
]) {
  test(`server practice ${state} has six checks and an honest verdict`, () => {
    const model = buildServerPractice(state)!
    const rows = plainServerChecks(model.inputs, model.address, model.probe)
    assert.equal(rows.length, 6)
    assert.doesNotMatch(
      rows.map(row => row.sentence).join(" "),
      /PDPP|readiness|origin|connector|deployment/
    )
    assert.match(
      checksHeadline(rows),
      state === "blocked"
        ? /can’t work/
        : state === "attention"
          ? /needs attention/
          : state === "checking"
            ? /Checking/
            : /Everything is working/
    )
  })
}

test("little free space is a warning in Troubleshooting and in its headline", () => {
  const model = buildServerPractice("fine")!;
  const rows = plainServerChecks({ ...model.inputs, diskHeadroom: [{
    freeBytesOnDataFs: 3 * 1024 ** 3, totalBytesOnDataFs: 100 * 1024 ** 3,
    path: "/data", mountLabel: null, largestRelationBytes: null, largestRelationName: null,
  }] }, model.address, model.probe);
  const disk = rows.find(row => row.name === "Free space");
  assert.equal(disk?.status, "warn");
  assert.match(disk?.sentence ?? "", /free/i);
  assert.ok(disk?.action);
  assert.match(checksHeadline(rows), /1 check needs attention/);
});

test("enough free space is shown without an unnecessary warning", () => {
  const model = buildServerPractice("fine")!;
  const rows = plainServerChecks(model.inputs, model.address, model.probe);
  const disk = rows.find(row => row.name === "Free space");
  assert.equal(disk?.status, "ok");
  assert.match(disk?.sentence ?? "", /20\.0 GiB free/);
  assert.equal(disk?.action, undefined);
  assert.equal(checksHeadline(rows), "Everything is working.");
});

test("unmeasurable data disk is not a passing check", () => {
  const model = buildServerPractice("fine")!;
  const rows = plainServerChecks({ ...model.inputs, diskHeadroom: [] }, model.address, model.probe);
  const disk = rows.find(row => row.name === "Free space")!;
  assert.equal(checkWord(disk), "Not checked");
  assert.match(disk.sentence, /could not measure/);
  assert.doesNotMatch(checksHeadline(rows), /Everything is working/);
});

test("a PostgreSQL deployment never claims the data disk covers its database disk", () => {
  const model = buildServerPractice("fine")!;
  const data = model.inputs.diskHeadroom[0]!;
  const inputs = { ...model.inputs, databaseBackend: "postgres" as const };
  const missing = plainServerChecks(inputs, model.address, model.probe);
  const database = missing.find(row => row.name === "Free space (database)")!;
  assert.equal(database.status, "info");
  assert.match(database.sentence, /does not know.*database disk/);
  assert.equal(checksHeadline(missing), "No checks need action.");
  const rows = plainServerChecks({ ...inputs, diskHeadroom: [
    { ...data, mountLabel: "data" },
    { ...data, mountLabel: "postgres", freeBytesOnDataFs: 3 * 1024 ** 3 },
  ] }, model.address, model.probe);
  assert.equal(rows.find(row => row.name === "Free space")?.status, "ok");
  assert.equal(rows.find(row => row.name === "Free space (database)")?.status, "warn");
  assert.match(checksHeadline(rows), /1 check needs attention/);
  const failed = plainServerChecks({ ...inputs, diskHeadroom: [data, { ...data, mountLabel: "postgres", freeBytesOnDataFs: null }] }, model.address, model.probe);
  assert.equal(checkWord(failed.find(row => row.name === "Free space (database)")!), "Not checked");
});

test("address repair matches desktop and server capabilities", () => {
  const model = buildServerPractice("fine")!;
  const desktop = plainServerChecks(model.inputs, "https://another.example", model.probe, true)[1]!;
  const server = plainServerChecks(model.inputs, "https://another.example", model.probe, false)[1]!;
  assert.equal(desktop.href, "/settings/remote-access");
  assert.equal(server.href, undefined);
  assert.match(server.action!, /where DataConnect is installed/);
});

test("the missing-password repair opens the sign-in page", () => {
  const model = buildServerPractice("blocked")!;
  const password = plainServerChecks(model.inputs, null, model.probe, true)[0]!;
  assert.equal(password.href, "/settings/password-and-sign-in");
});

test("a search check that could not run says so in the neutral tone", () => {
  const model = buildServerPractice("fine")!;
  const inputs = { ...model.inputs, embeddingBackendAvailable: false, embeddingWarmStatus: null };
  const rows = plainServerChecks(inputs, model.address, model.probe);
  const search = rows.find(row => row.name === "Search")!;
  assert.match(search.sentence, /could not check/);
  assert.equal(search.status, "info");
});

test("the checks headline groups a large count in the reader's language", () => {
  const rows = Array.from({ length: 1234 }, () => ({ name: "Storage", sentence: "Check again.", status: "warn" as const }));
  assert.equal(checksHeadline(rows, "de-DE"), "1.234 checks need attention.");
});

test("the headline is a status line, so no heading is left with only another heading under it", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./server-checks.tsx", import.meta.url), "utf8");
  // GRAMMAR.md 1: a Check page's one-sentence verdict, drawn under the head.
  assert.match(source, /<p className="rr-g-verdict" role="status">\s*\{waitingForPageChecks \? <BoundedLoading inline>\{headline\}<\/BoundedLoading> : headline\}\s*<\/p>/);
});

test("the headline does not say everything works while configured search is still getting ready", () => {
  const model = buildServerPractice("fine")!
  const getting = {
    ...model.inputs,
    embeddingBackendAvailable: false,
    embeddingModelCachePresent: false,
    embeddingWarmStatus: { ...(model.inputs.embeddingWarmStatus ?? {}), status: "downloading", mode: "semantic" },
  } as typeof model.inputs
  const rows = plainServerChecks(getting, model.address, model.probe)
  assert.equal(rows.find(row => row.name === "Search")!.status, "info")
  assert.doesNotMatch(checksHeadline(rows), /Everything is working/)
  assert.equal(checksHeadline(rows), "No checks need action.")
  const off = buildServerPractice("search-off")!
  assert.match(checksHeadline(plainServerChecks(off.inputs, off.address, off.probe)), /Everything is working/)
  const catchingUp = plainServerChecks({
    ...off.inputs,
    vectorIndexHealth: { kind: "catching_up", behind_sources: [], cause: null },
  }, off.address, off.probe)
  assert.match(catchingUp.find(row => row.name === "Search")!.sentence, /Search by meaning is off/)
  assert.equal(checksHeadline(catchingUp), "No checks need action.")
})

// Round 8 (F9): a check marked as needing attention offers the step; it never leaves the person guessing.
test("every check that needs attention names a step", () => {
  for (const state of ["fine", "search-off", "attention", "blocked", "checking"]) {
    const model = buildServerPractice(state)!;
    const searchUnknown = { ...model.inputs, embeddingBackendAvailable: false, embeddingWarmStatus: null };
    for (const inputs of [model.inputs, searchUnknown]) {
      for (const row of plainServerChecks(inputs, model.address, model.probe, true)) {
        if (row.status === "warn" || row.status === "error") assert.ok(row.action || row.href, `${state}: ${row.name}`);
      }
    }
  }
});

for (const state of [null, "building"] as const) {
  test(`storage with index state ${state} cannot claim everything is working`, () => {
    const model = buildServerPractice("fine")!;
    const rows = plainServerChecks({ ...model.inputs, vectorIndexState: state }, model.address, model.probe);
    const storage = rows.find(row => row.name === "Search index")!;
    assert.equal(storage.status, "warn");
    assert.doesNotMatch(storage.sentence, /stored and indexed/);
    assert.doesNotMatch(checksHeadline(rows), /Everything is working/);
    assert.ok(storage.action || storage.href);
  });
}

for (const fieldCount of [0, 2]) {
  test(`a built report with ${fieldCount} semantic fields makes no indexing claim`, async () => {
    const { extractReadinessInputs } = await import("../components/deployment-readiness-rows.ts");
    const model = buildServerPractice("fine")!;
    const report = {
      database: { path: "", top_relations: [] }, disk_headroom: [],
      environment: [{ name: "PDPP_OWNER_PASSWORD", provenance: "redacted" }, { name: "PDPP_REFERENCE_ORIGIN", provenance: "present", value: model.address }],
      semantic: {
        backend: { configured: true, available: true, model_cache_present: true, download_allowed: true },
        index: { kind: "sqlite-vec", state: "built", backfill_progress: null },
        participation: {
          connector_count: fieldCount ? 1 : 0, stream_count: fieldCount ? 1 : 0, field_count: fieldCount,
          tuples: ["title", "body"].slice(0, fieldCount).map(field => ({ connector_id: "archive", stream: "notes", field, provenance: "native" })),
        },
      },
    } as unknown as import("../lib/ref-client.ts").DeploymentDiagnostics;
    const rows = plainServerChecks(extractReadinessInputs(report), model.address, model.probe);
    const storage = rows.find(row => row.name === "Search index")!;
    assert.equal(storage.status, "ok");
    assert.match(storage.sentence, /No search-index problems were reported/);
    assert.doesNotMatch(storage.sentence, /stored and indexed/);
  });
}
// What the server says about its sign-in, then its settings, for a server that does not say. A password chosen at /setup
// is kept in the database, so PDPP_OWNER_PASSWORD is absent on a server that asks for one.
const SIGN_IN_SENTENCES = {
  error: "DataConnect does not ask for a sign-in. Anyone who can open this address can open it.",
  ok: "DataConnect asks people to sign in.",
  warn: "DataConnect could not check whether a sign-in is required.",
} as const;
for (const [name, required, provenance, status] of [
  ["asks, with a password chosen at /setup or a sign-in service", true, "absent", "ok"],
  ["asks, with a password from the environment", true, "redacted", "ok"],
  ["does not ask", false, "absent", "error"],
  ["does not ask, although a password is in the environment", false, "redacted", "error"],
  ["does not say, with a password in the environment", undefined, "redacted", "ok"],
  ["does not say, and shows no password", null, "absent", "warn"],
] as const) {
  test(`the sign-in check is ${status} for a server that ${name}`, async () => {
    const { extractReadinessInputs } = await import("../components/deployment-readiness-rows.ts");
    const report = {
      database: { path: "" }, environment: [{ name: "PDPP_OWNER_PASSWORD", provenance }],
      owner_sign_in_required: required,
      semantic: { backend: {}, index: {} },
    } as unknown as import("../lib/ref-client.ts").DeploymentDiagnostics;
    const rows = plainServerChecks(extractReadinessInputs(report), null, { state: "loading" });
    const signIn = rows.find(row => row.name === "Sign-in")!;
    assert.equal(signIn.status, status);
    assert.equal(signIn.sentence, SIGN_IN_SENTENCES[status]);
    assert.equal(signIn.couldNotRun === true, status === "warn", "an unknown answer is a check that could not run, not a fault");
  });
}

test("the sign-in the server reports is the one the page shows", async () => {
  const { buildDeploymentDiagnostics } = await import("../../../../../../reference-implementation/server/deployment-diagnostics.ts");
  const { extractReadinessInputs } = await import("../components/deployment-readiness-rows.ts");
  for (const [ownerSignInRequired, status] of [[true, "ok"], [false, "error"], [null, "warn"]] as const) {
    const report = buildDeploymentDiagnostics({
      backend: null, db: null, dbPath: ":memory:", env: {}, indexState: "none", manifests: [], ownerSignInRequired,
    } as unknown as Parameters<typeof buildDeploymentDiagnostics>[0]);
    const received = JSON.parse(JSON.stringify(report)) as import("../lib/ref-client.ts").DeploymentDiagnostics;
    const signIn = plainServerChecks(extractReadinessInputs(received), null, { state: "loading" }).find(row => row.name === "Sign-in")!;
    assert.equal(signIn.sentence, SIGN_IN_SENTENCES[status]);
  }
});

// The search status says what is true: moving, behind (and where), or broken (and why).
function storageRow(vectorIndexHealth: NonNullable<Parameters<typeof plainServerChecks>[0]["vectorIndexHealth"]>, state: "built" | "stale" = "stale") {
  const model = buildServerPractice("fine")!
  const inputs = { ...model.inputs, vectorIndexHealth, vectorIndexState: state }
  return plainServerChecks(inputs, model.address, model.probe).find((row) => row.name === "Search index")!
}

test("search catching up is not a warning and asks for nothing", () => {
  const row = storageRow({ behind_sources: [], cause: null, kind: "catching_up" })
  assert.equal(row.sentence, "Search is catching up on new records. Nothing to do.")
  assert.notEqual(row.status, "warn")
  assert.equal(row.action, undefined)
})

test("search behind names the sources and does not tell the owner to restart", () => {
  const row = storageRow({ behind_sources: ["Slack", "Codex"], cause: null, kind: "behind" })
  assert.equal(row.sentence, "Search is missing recent records from Slack and Codex.")
  const three = storageRow({ behind_sources: ["Alpha", "Beta", "Gamma"], cause: null, kind: "behind" });
  assert.equal(three.sentence, "Search is missing recent records from Alpha, Beta, and Gamma.");
  assert.equal(row.status, "warn")
  assert.equal(row.action, undefined)
})

test("search behind from a stopped rebuild is the one case a restart fixes", () => {
  const row = storageRow({ behind_sources: [], cause: null, kind: "behind" })
  assert.equal(row.status, "warn")
  assert.equal(row.action, "Restart DataConnect.")
})

test("search broken keeps the true cause", () => {
  const row = storageRow({ behind_sources: [], cause: "profile_mismatch", kind: "broken" })
  assert.match(row.sentence, /different search model/)
  assert.equal(row.status, "warn")
})

test("a model mismatch says what differs", () => {
  const row = storageRow({ behind_sources: [], cause: "profile_mismatch", cause_detail: "built with minilm, now using bge-small", kind: "broken" })
  assert.equal(row.sentence, "The search index needs attention. It was built with minilm, now using bge-small.")
})

test("search with no search model states that cause and offers no restart that cannot fix it", () => {
  const row = storageRow({ behind_sources: [], cause: "no_backend", kind: "broken" })
  assert.match(row.sentence, /no search model is set up/)
  assert.equal(row.status, "ok")
  assert.equal(row.action, undefined)
})

test("a healthy index keeps a bounded claim and an older server still warns", () => {
  assert.equal(storageRow({ behind_sources: [], cause: null, kind: "ok" }, "built").sentence, "No search-index problems were reported.")
  const model = buildServerPractice("fine")!
  const old = plainServerChecks({ ...model.inputs, vectorIndexState: "stale" }, model.address, model.probe).find((row) => row.name === "Search index")!
  assert.match(old.sentence, /could not tell why/)
  assert.equal(old.status, "warn")
})

// What the owner is told for each state of the search backlog.
test("search waiting its turn says catching up and never asks for anything", () => {
  const row = storageRow({ behind_sources: [], cause: null, failed_groups: 0, kind: "catching_up", last_reason: null, parked_groups: 0 })
  assert.equal(row.sentence, "Search is catching up on new records. Nothing to do.")
  assert.equal(row.status, "info")
  assert.doesNotMatch(row.sentence, /needs attention|missing/)
})

test("each failing data source has its own check and reason", () => {
  const model = buildServerPractice("fine")!
  const vectorIndexHealth = {
    behind_sources: ["Alpha", "Beta", "Parked"],
    cause: null,
    failed_groups: 3,
    kind: "behind" as const,
    last_reason: "the search model did not respond",
    parked_groups: 1,
    source_failures: [
      { connector_id: "alpha", name: "Alpha", reason: "storage could not be read or written" },
      { connector_id: "beta", name: "Beta", reason: "the search model did not respond" },
      { connector_id: "parked", name: "Parked", reason: "Indexing is paused until resumed" },
    ],
  }
  const rows = plainServerChecks({ ...model.inputs, vectorIndexHealth }, model.address, model.probe)
  assert.deepEqual(rows.filter((row) => row.status === "warn").map(({ name, sentence }) => [name, sentence]), [
    ["Alpha", "Search could not index recent records. Storage could not be read or written."],
    ["Beta", "Search could not index recent records. The search model did not respond."],
    ["Parked", "Search could not index recent records. Indexing is paused until resumed."],
  ])
})

test("older servers cannot give a reason for each failing source", () => {
  const model = buildServerPractice("fine")!
  const vectorIndexHealth = { behind_sources: ["Alpha", "Beta"], cause: null, failed_groups: 3, kind: "behind" as const, last_reason: "shared reason" }
  const rows = plainServerChecks({ ...model.inputs, vectorIndexHealth }, model.address, model.probe)
  assert.deepEqual(rows.filter((row) => row.status === "warn").map(({ name, sentence }) => [name, sentence]), [
    ["Alpha", "Search is missing recent records. DataConnect could not check why."],
    ["Beta", "Search is missing recent records. DataConnect could not check why."],
  ])
})

test("a search status that could not be read says so and is never ok", () => {
  const model = buildServerPractice("fine")!
  const row = plainServerChecks({ ...model.inputs, vectorIndexHealth: null, vectorIndexKind: "sqlite-vec", vectorIndexState: null }, model.address, model.probe).find((r) => r.name === "Search index")!
  assert.match(row.sentence, /could not check the search index/)
  assert.equal(row.status, "warn")
})

test("the summary counts checks that could not run separately from actionable checks", () => {
  const model = buildServerPractice("fine")!
  const unchecked = { ...model.inputs, embeddingBackendAvailable: false, embeddingModelCachePresent: null }
  const rows = plainServerChecks(unchecked, model.address, model.probe)
  assert.equal(checksHeadline(rows), "DataConnect could not check search by meaning. Everything else is working.")
  assert.equal(checksHeadline(rows, undefined, { otherCheckStatus: "unavailable" }), "DataConnect could not check search by meaning or remote access. Everything else is working.")
  const actionable = [...rows, { name: "Other", sentence: "This needs attention.", status: "warn" as const }]
  assert.equal(checksHeadline(actionable), "1 check needs attention. DataConnect could not check search by meaning.")
  const unreachable = plainServerChecks(unchecked, model.address, { state: "unreachable" })
  assert.equal(checksHeadline(unreachable, undefined, { otherCheckStatus: "unavailable" }), "3 checks could not run. Everything else is working.")
  assert.deepEqual(unreachable.map(checkWord), ["Working", "Working", "Working", "Working", "Not checked", "Not checked"])
  assert.equal(checkWord({ name: "Search", sentence: "Search by meaning is getting ready.", status: "info" }), undefined)
  assert.equal(checksHeadline(rows, undefined, { otherCheckStatus: "checking" }), "DataConnect could not check search by meaning.")
})

test("Home excludes the browser probe even when a server check follows it", () => {
  const model = buildServerPractice("fine")!
  const rows = plainServerChecks(model.inputs, model.address, { state: "loading" })
  const probe = rows.find(row => row.name === "Apps staying connected")!
  const otherRows = rows.filter(row => row !== probe)
  const reordered = [probe, ...otherRows]
  assert.equal(checksHeadline(reordered), "Checking DataConnect…")
  assert.equal(checksHeadline(reordered, undefined, { includeBrowserProbe: false }), "Everything is working.")
  const failingServer = [...reordered, { name: "Storage", sentence: "Storage is blocked.", status: "error" as const }]
  assert.match(checksHeadline(failingServer, undefined, { includeBrowserProbe: false }), /can’t work/)
})

// A server on an Intel Mac, where the search engine has no file to run.
const intelMacInputs = (inputs: NonNullable<ReturnType<typeof buildServerPractice>>["inputs"]) =>
  ({
    ...inputs,
    embeddingBackendAvailable: false,
    embeddingModelCachePresent: false,
    embeddingWarmStatus: {
      ...(inputs.embeddingWarmStatus ?? {}),
      status: "ready",
      mode: "lexical_only",
      reason: "intel_mac_unsupported",
    },
  }) as typeof inputs

test("an Intel Mac says why search by meaning does not work, and offers no restart", () => {
  const model = buildServerPractice("fine")!
  const search = plainServerChecks(intelMacInputs(model.inputs), model.address, model.probe).find(
    row => row.name === "Search"
  )!
  assert.equal(
    search.sentence,
    "Search by meaning does not work on Macs with an Intel chip. Search by words works."
  )
  assert.equal(search.action, undefined)
  assert.equal(search.href, undefined)
  const storage = plainServerChecks(
    { ...intelMacInputs(model.inputs), vectorIndexHealth: { behind_sources: [], cause: "no_backend", kind: "broken" } } as typeof model.inputs,
    model.address,
    model.probe
  ).find(row => row.name === "Search index")!
  assert.equal(storage.status, "ok")
  assert.equal(
    storage.sentence,
    "Search by meaning does not work on Macs with an Intel chip, so its index is not being updated."
  )
})

test("the detailed search check does not suggest a download on an Intel Mac", () => {
  const row = embeddingCacheRow(intelMacInputs(buildServerPractice("fine")!.inputs))
  assert.equal(row.detail, "Search by meaning does not work on Macs with an Intel chip. Search by words works.")
  assert.equal(row.hint, undefined)
})
