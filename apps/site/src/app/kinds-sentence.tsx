"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// One of the page's two sentences that list kinds of data. The build writes it for the catalog it was built with; when the browser learns of a
// newer catalog (stage-live.ts, set once by live-catalog.tsx), a kind with no service that catalog still offers leaves the sentence. A newer
// catalog never adds a kind: `kinds` is already what the build kept. With no script, the built sentence stands.

import { useSyncExternalStore } from "react";
import type { Kind } from "./life.ts";
import { kindsOffered, SENTENCES, type SentenceName } from "./sentences.ts";
import { liveOffered, noLiveOffered, subscribeLiveOffered } from "./stage-live.ts";

export function KindsSentence({ kinds, which }: { readonly kinds: readonly Kind[]; readonly which: SentenceName }) {
  const newer = useSyncExternalStore(subscribeLiveOffered, liveOffered, noLiveOffered);
  return <>{SENTENCES[which](kindsOffered(kinds, newer))}</>;
}
