// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";

// Risk: Next already decodes the route param once. Decoding it again changes an
// opaque trace id that holds a literal `%` (or throws a URIError), so the entry
// opens the wrong trace or crashes. Oracle: the id handed to the trace reads.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../history/server-day.ts", import.meta.url).href, {
  namedExports: {
    readPersonClock: async () => ({ offset: 0 }),
    readPersonDateSettings: async () => ({ language: "en-US", zone: 0 }),
    readPersonLanguage: async () => "en-US",
    readPersonOffset: async () => 0,
    readPersonZone: async () => 0,
    readReportedPersonClock: async () => null,
  },
});
mock.module(new URL("../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../lib/owner-token.ts", import.meta.url).href, {
  namedExports: {
    referenceFetch: (input: string | URL, init?: RequestInit) => globalThis.fetch(input, init),
    getAsInternalUrl: () => "http://rs.test",
    ReferenceServerUnreachableError: class extends Error {},
  },
});

const reads: string[] = [];
const STOP = new Error("stop after reads");
mock.module(new URL("../../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    getTraceTimeline: async (traceId: string) => {
      reads.push(traceId);
      throw STOP;
    },
    refSearch: async (traceId: string) => {
      reads.push(traceId);
      return { traces: [] };
    },
  },
});

test("the Activity entry reads the trace named by the route param, as Next delivered it", async () => {
  const { default: Page } = await import("./page.tsx");
  // Next turned %2541 into "t%41"; decoding again gives "tA", a different trace.
  await assert.rejects(Page({ params: Promise.resolve({ traceId: "t%41" }), searchParams: Promise.resolve({}) }), STOP);
  assert.deepEqual(reads, ["t%41", "t%41"]);
  reads.length = 0;
  // Next turned %25 into "%"; decoding again throws URIError.
  await assert.rejects(Page({ params: Promise.resolve({ traceId: "100%" }), searchParams: Promise.resolve({}) }), STOP);
  assert.deepEqual(reads, ["100%", "100%"]);
});
