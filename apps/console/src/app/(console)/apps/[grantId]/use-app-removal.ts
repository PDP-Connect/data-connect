"use client";
import { useRouter } from "next/navigation";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import type { AppAccessSourceIdentity } from "../../lib/ref-client.ts";
import { removeAppAction } from "../remove-app-action.ts";

export type EarlierRemoval =
  | { status: "confirming" | "removing" | "failed"; words: string; confirmationOpen: boolean }
  | { status: "succeeded"; grantIds: readonly string[] };

function closeEarlierConfirmations(removals: ReadonlyMap<string, EarlierRemoval>) {
  const next = new Map(removals);
  for (const [clientId, removal] of next) {
    if (removal.status === "confirming") next.delete(clientId);
    else if (removal.status !== "succeeded" && removal.confirmationOpen) {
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
  const [error, setError] = useState<{ source: string; message: string } | null>(
    failed ? { source: "all", message: "The practice server could not be reached." } : null
  );
  const [removed, setRemoved] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [earlierRemovals, setEarlierRemovals] = useState<ReadonlyMap<string, EarlierRemoval>>(() => new Map());

  function setQuestion(key: string | null) {
    if (key !== null) setEarlierRemovals(closeEarlierConfirmations);
    setAppQuestion(key);
  }

  async function performRemoval(
    input: Parameters<typeof removeAppAction>[0],
    onResult: (result: { ok: boolean; message: string | null }) => void,
  ) {
    setBusy(true);
    const result = practice
      ? { ok: true, message: null }
      : await removeAppAction(input).catch(() => ({
          ok: false,
          message: "Access could not be removed. Try again.",
        }));
    onResult(result);
    setBusy(false);
    if (!practice) router.refresh();
  }

  /** `only` narrows the removal to some of this app's registrations. */
  async function remove(key: string, source?: AppAccessSourceIdentity, only?: string[]) {
    if (busy) return;
    setError(null);
    await performRemoval({ client_ids: only ?? clientIds, ...(source ? { source } : {}) }, (result) => {
      if (!result.ok) {
        setError({ source: key, message: result.message || "Access could not be removed. Try again." });
        return;
      }
      setAppQuestion(null);
      setRemoved((previous) => [...previous, key]);
    });
  }

  function confirmEarlier(clientId: string, words: string) {
    setAppQuestion(null);
    setEarlierRemovals((previous) => {
      const next = closeEarlierConfirmations(previous);
      const status = next.get(clientId)?.status === "failed" ? "failed" : "confirming";
      return next.set(clientId, { status, words, confirmationOpen: true });
    });
  }

  async function removeEarlier(clientId: string, words: string, grantIds: readonly string[]) {
    if (busy) return;
    const update = (status: "removing" | "failed" | "succeeded") => {
      setEarlierRemovals((previous) => {
        const entry = previous.get(clientId);
        const confirmationOpen = entry !== undefined && entry.status !== "succeeded" && entry.confirmationOpen;
        return new Map(previous).set(clientId, status === "succeeded"
          ? { status, grantIds }
          : { status, words, confirmationOpen });
      });
    };
    update("removing");
    await performRemoval({ client_ids: [clientId] }, (result) => update(result.ok ? "succeeded" : "failed"));
  }

  return {
    question, setQuestion, error, removed, busy, remove,
    earlierRemovals, confirmEarlier, cancelEarlier: () => setEarlierRemovals(closeEarlierConfirmations), removeEarlier,
  };
}
