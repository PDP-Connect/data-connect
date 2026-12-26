"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// One of the page's sentences that name services or kinds of data (sentences.ts). The build writes it for the catalog it was built with; when the
// browser learns of a newer catalog (stage-live.ts, set once by live-catalog.tsx), what that catalog no longer holds leaves the sentence. A newer
// catalog never adds to it: `kinds` is already what the build kept. With no script, the built sentence stands.

import { useSyncExternalStore } from "react";
import type { Kind } from "./life.ts";
import { kindsAmong, type SentenceName, SENTENCES } from "./sentences.ts";
import { liveServices, noLiveServices, subscribeLiveServices } from "./stage-live.ts";

export function KindsSentence({ kinds, which }: { readonly kinds: readonly Kind[]; readonly which: SentenceName }) {
  const newer = useSyncExternalStore(subscribeLiveServices, liveServices, noLiveServices);
  const { among, write } = SENTENCES[which];
  return <>{write(newer ? kindsAmong(kinds, newer[among]) : kinds)}</>;
}
