// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import * as React from "react";

// Risk: Next already decodes the route param once. Decoding it again changes an
// opaque package id that holds a literal `%` (or throws a URIError), so the page
// opens the wrong package or crashes. Oracle: the id handed to the package read.

Object.assign(globalThis, { React });
mock.module("server-only", { namedExports: {} });
mock.module(new URL("../../../history/server-day.ts", import.meta.url).href, {
  namedExports: {
    readPersonClock: async () => ({ offset: 0 }),
    readPersonDateSettings: async () => ({ language: "en-US", zone: 0 }),
    readPersonLanguage: async () => "en-US",
    readPersonOffset: async () => 0,
    readPersonZone: async () => 0,
    readReportedPersonClock: async () => null,
  },
});
mock.module(new URL("../../../components/recordroom-shell-with-palette.tsx", import.meta.url).href, {
  namedExports: { RecordroomShellWithPalette: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children) },
});
mock.module(new URL("../../load-grant-connector-manifests.ts", import.meta.url).href, {
  namedExports: { loadGrantConnectorManifests: async () => ({ manifests: [], unavailable: false }) },
});

const reads: string[] = [];
const STOP = new Error("stop after read");
mock.module(new URL("../../../lib/ref-client.ts", import.meta.url).href, {
  namedExports: {
    getGrantPackage: async (packageId: string) => {
      reads.push(packageId);
      throw STOP;
    },
  },
});

test("the package page reads the package named by the route param, as Next delivered it", async () => {
  const { default: Page } = await import("./page.tsx");
  await assert.rejects(Page({ params: Promise.resolve({ packageId: "pkg_%41" }), searchParams: Promise.resolve({}) }), STOP);
  assert.deepEqual(reads, ["pkg_%41"]);
  await assert.rejects(Page({ params: Promise.resolve({ packageId: "pkg_100%" }), searchParams: Promise.resolve({}) }), STOP);
  assert.deepEqual(reads, ["pkg_%41", "pkg_100%"]);
});
