// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildServerPractice,
  plainServerChecks,
  checksHeadline,
} from "./plain-checks.ts"
for (const state of [
  "fine",
  "search-off",
  "attention",
  "blocked",
  "checking",
]) {
  test(`server practice ${state} has five checks and an honest verdict`, () => {
    const model = buildServerPractice(state)!
    const rows = plainServerChecks(model.inputs, model.address, model.probe)
    assert.equal(rows.length, 5)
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
  assert.equal(password.href, "/settings/sign-in");
});

test("a search check that could not run is not reported as working", () => {
  const model = buildServerPractice("fine")!;
  const inputs = { ...model.inputs, embeddingBackendAvailable: false, embeddingWarmStatus: null };
  const rows = plainServerChecks(inputs, model.address, model.probe);
  const search = rows.find(row => row.name === "Search")!;
  assert.match(search.sentence, /could not check/);
  assert.equal(search.status, "warn");
  assert.equal(checksHeadline(rows), "1 check needs attention.");
});

test("the headline is a status line, so no heading is left with only another heading under it", async () => {
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("./server-checks.tsx", import.meta.url), "utf8");
  // GRAMMAR.md 1: a Check page's one-sentence verdict, drawn under the head.
  assert.match(source, /<p className="rr-g-verdict" role="status">\{checksHeadline\(rows\)\}<\/p>/);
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
  assert.match(checksHeadline(rows), /Search/)
  const off = buildServerPractice("search-off")!
  assert.match(checksHeadline(plainServerChecks(off.inputs, off.address, off.probe)), /Everything is working/)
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

// The search status says what is true: moving, behind (and where), or broken (and why).
function storageRow(vectorIndexHealth: NonNullable<Parameters<typeof plainServerChecks>[0]["vectorIndexHealth"]>, state: "built" | "stale" = "stale") {
  const model = buildServerPractice("fine")!
  const inputs = { ...model.inputs, vectorIndexHealth, vectorIndexState: state }
  return plainServerChecks(inputs, model.address, model.probe).find((row) => row.name === "Storage")!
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

test("search with no search model states that cause and offers no restart that cannot fix it", () => {
  const row = storageRow({ behind_sources: [], cause: "no_backend", kind: "broken" })
  assert.match(row.sentence, /no search model is set up/)
  assert.equal(row.status, "ok")
  assert.equal(row.action, undefined)
})

test("a healthy index and an older server without health read as before", () => {
  assert.equal(storageRow({ behind_sources: [], cause: null, kind: "ok" }, "built").sentence, "Your data is stored and indexed.")
  const model = buildServerPractice("fine")!
  const old = plainServerChecks({ ...model.inputs, vectorIndexState: "stale" }, model.address, model.probe).find((row) => row.name === "Storage")!
  assert.match(old.sentence, /needs attention/)
})
