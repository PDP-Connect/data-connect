"use client";
import type { AppAccessRemovalFailure } from "../app-action-words.ts";
import { useRouter } from "next/navigation";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useRef, useState } from "react";
import type { AppAccessSourceIdentity, EndingDisposition } from "../../lib/ref-client.ts";
import { removeAppAction, type RemoveAppInput } from "../remove-app-action.ts";

export type EarlierRemoval =
  | { status: "confirming" | "removing"; words: string; confirmationOpen: boolean }
  | { status: "failed"; reason: AppAccessRemovalFailure; words: string; confirmationOpen: boolean }
  | { status: "removed"; grantIds: readonly string[] };

function closeEarlierConfirmations(removals: ReadonlyMap<string, EarlierRemoval>) {
  const next = new Map(removals);
  for (const [clientId, removal] of next) {
    if (removal.status === "confirming") next.delete(clientId);
    else if (removal.status !== "removed" && removal.confirmationOpen) {
      next.set(clientId, { ...removal, confirmationOpen: false });
    }
  }
  return next;
}
export function useAppRemoval(
  clientIds: string[],
  practice: boolean,
  initialQuestion: string | null = null,
  failed = false
) {
  const router = useRouter();
  const [question, setAppQuestion] = useState<string | null>(initialQuestion);
  const [error, setError] = useState<{ source: string; reason: AppAccessRemovalFailure } | null>(
    failed ? { source: "all", reason: "unknown" } : null
  );
  const [removed, setRemoved] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [earlierRemovals, setEarlierRemovals] = useState<ReadonlyMap<string, EarlierRemoval>>(() => new Map());

  function setQuestion(key: string | null) {
    // Another question would close the one that shows how the removal at work ends.
    if (submitting.current) return;
    if (key !== null) setEarlierRemovals(closeEarlierConfirmations);
    setAppQuestion(key);
  }

  async function performRemoval(
    input: RemoveAppInput,
    onResult: (result: { ok: boolean; failureReason?: AppAccessRemovalFailure | null }) => void,
  ) {
    submitting.current = true;
    setBusy(true);
    try {
      const result = practice
        ? { ok: true }
        : await removeAppAction(input).catch(() => ({
            ok: false,
            failureReason: "unknown" as const,
          }));
      onResult(result);
      if (!practice) router.refresh();
      return "failureReason" in result ? result.failureReason : null;
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  /** `only` narrows the removal to some of this app's registrations. */
  async function remove(key: string, disposition: EndingDisposition, shown: readonly string[], source?: AppAccessSourceIdentity, only?: string[]) {
    if (busy) return;
    setError(null);
    return await performRemoval({ client_ids: only ?? clientIds, shown_grant_ids: shown, pdpp_disposition: disposition, ...(source ? { source } : {}) }, (result) => {
      if (!result.ok) {
        setError({ source: key, reason: result.failureReason ?? "unknown" });
        return;
      }
      setAppQuestion(null);
      setRemoved((previous) => [...previous, key]);
    });
  }

  function confirmEarlier(clientId: string, words: string) {
    if (submitting.current) return;
    setAppQuestion(null);
    setEarlierRemovals((previous) => {
      const next = closeEarlierConfirmations(previous);
      const entry = next.get(clientId);
      return next.set(clientId, entry?.status === "failed"
        ? { ...entry, words, confirmationOpen: true }
        : { status: "confirming", words, confirmationOpen: true });
    });
  }

  async function removeEarlier(clientId: string, disposition: EndingDisposition, words: string, grantIds: readonly string[], shown: readonly string[]) {
    if (busy) return;
    const update = (outcome: { status: "removing" } | { status: "removed" } | { status: "failed"; reason: AppAccessRemovalFailure }) => {
      setEarlierRemovals((previous) => {
        const entry = previous.get(clientId);
        const confirmationOpen = entry !== undefined && entry.status !== "removed" && entry.confirmationOpen;
        return new Map(previous).set(clientId, outcome.status === "removed"
          ? { status: "removed", grantIds }
          : { ...outcome, words, confirmationOpen });
      });
    };
    update({ status: "removing" });
    return await performRemoval({ client_ids: [clientId], shown_grant_ids: shown, pdpp_disposition: disposition }, (result) => update(result.ok
      ? { status: "removed" }
      : { status: "failed", reason: result.failureReason ?? "unknown" }));
  }

  /** Everything the page showed has ended. It names those permissions, because the app can be approved again meanwhile. */
  function completeReviewedRemoval(shownGrantIds: readonly string[]) {
    setError(null);
    setAppQuestion(null);
    setRemoved((previous) => [...previous, "all", ...shownGrantIds.map((id) => `grant:${id}`)]);
    router.refresh();
  }

  /** An answer about access that had already ended: the app keeps what it has now, so nothing here was removed. */
  function completeRecordedAnswer() {
    setError(null);
    setAppQuestion(null);
    router.refresh();
  }

  return {
    completeReviewedRemoval, completeRecordedAnswer,
    question, setQuestion, error, removed, busy, submitting, remove,
    earlierRemovals, confirmEarlier, cancelEarlier: () => setEarlierRemovals(closeEarlierConfirmations), removeEarlier,
  };
}
