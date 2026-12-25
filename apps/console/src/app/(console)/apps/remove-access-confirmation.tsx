"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Caption } from "@pdpp/brand-react";
import { PendingButton } from "../components/pending-button.tsx";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { Button } from "../components/button.tsx";
import { NEW_ACCESS_ARRIVED } from "./app-action-words.ts";
import type { AccessEndingGrant, EndAccessInput, EndAccessResult, EndingDisposition } from "../lib/ref-client.ts";
import { connectionName } from "./app-access-words.ts";
import { EndingChoice, type EndingLines } from "./ending-choice.tsx";

type ReturnFocus = () => HTMLElement | null | undefined;

function useInlineRemovalFocus(onCancel: () => void, submitting: { current: boolean }, returnFocus?: ReturnFocus) {
  const sentenceRef = useRef<HTMLParagraphElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body && active !== sentenceRef.current) {
      opener.current = active;
    }
    sentenceRef.current?.focus();
  }, []);

  function cancel() {
    if (submitting.current) return;
    onCancel();
    requestAnimationFrame(() => {
      const button = returnFocus?.() ?? (opener.current?.isConnected ? opener.current : null);
      button?.focus();
      if (button && document.activeElement === button) return;
      const heading = document.querySelector<HTMLElement>("main h1, h1");
      if (heading && !heading.hasAttribute("tabindex")) heading.tabIndex = -1;
      heading?.focus();
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || event.defaultPrevented || submitting.current) return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  return { sentenceRef, cancel, onKeyDown };
}

type RemoveAction = (formData: FormData) => void | { message: string } | Promise<void | { message: string }>;

/**
 * The confirmation step for removing access. Only the submit button sits
 * inside the form; Cancel is a plain button outside it, so it can only close
 * the step and never posts.
 */
export function RemoveAccessConfirmation({
  action,
  app,
  retention,
  fields,
  id,
  onCancel,
  returnFocus,
  sentence,
  submitLabel,
}: {
  action: RemoveAction;
  app: string;
  retention: readonly string[];
  fields: readonly (readonly [name: string, value: string])[];
  id: string;
  onCancel: () => void;
  returnFocus?: ReturnFocus;
  sentence: string;
  submitLabel: string;
}) {
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<EndingDisposition | null>(null);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const { sentenceRef, cancel, onKeyDown } = useInlineRemovalFocus(onCancel, submitting, returnFocus);
  async function remove(formData: FormData) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await action(formData);
      if (result) setError(result.message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <div aria-labelledby={id} className="col-span-full rounded-control border border-border-strong p-3" onKeyDown={onKeyDown} role="alertdialog">
      <p className="rr-g-text-body font-semibold text-foreground" id={id} ref={sentenceRef} tabIndex={-1}>
        {sentence}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <form action={remove}>
          {fields.map(([name, value]) => (
            <input key={`${name}:${value}`} name={name} type="hidden" value={value} />
          ))}
          <input name="confirm_revoke" type="hidden" value="yes" />
          <EndingChoice app={app} id={id} retention={retention} onChange={setChoice} value={choice} />
          {error ? <p role="alert">{error}</p> : null}
          <PendingButton data-ending-submit="" disabled={choice === null} tone="danger" type="submit" pendingLabel="Working…">
            {submitLabel}
          </PendingButton>
        </form>
        <Button tone="outlined" disabled={busy} onClick={cancel} type="button">
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** "Remove this access" on one access page: a button that opens the confirmation step. */
export function RemoveThisAccess({
  action,
  app,
  retention,
  grantId,
  returnTo,
  sentence,
}: {
  action: RemoveAction;
  app: string;
  retention: readonly string[];
  grantId: string;
  returnTo: string;
  sentence: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  if (!confirming) {
    return (
      <Button tone="danger" onClick={() => setConfirming(true)} ref={opener} type="button">
        Remove this access
      </Button>
    );
  }
  return (
    <RemoveAccessConfirmation
      action={action}
      app={app}
      retention={retention}
      fields={[
        ["grant_id", grantId],
        ["return_to", returnTo],
      ]}
      id={`remove-access-${grantId}`}
      onCancel={() => setConfirming(false)}
      returnFocus={() => opener.current}
      sentence={sentence}
      submitLabel="Remove this access"
    />
  );
}

/** Package removal uses the same explicit confirmation and Cancel as app-row removal. */
export function RemovePackageAccess({
  action,
  app,
  retention,
  packageId,
  sentence,
}: {
  action: RemoveAction;
  app: string;
  retention: readonly string[];
  packageId: string;
  sentence: string;
}) {
  const [confirming, setConfirming] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  if (!confirming) {
    return (
      <Button tone="danger" onClick={() => setConfirming(true)} ref={opener} type="button">
        Remove access
      </Button>
    );
  }
  return (
    <RemoveAccessConfirmation
      action={action}
      app={app}
      retention={retention}
      fields={[["package_id", packageId]]}
      id={`remove-package-${packageId}`}
      onCancel={() => setConfirming(false)}
      returnFocus={() => opener.current}
      sentence={sentence}
      submitLabel="Remove access"
    />
  );
}

export function TechnicalRemovePackage({ action, app, retention, packageId, childCount }: { action: RemoveAction; app: string; retention: readonly string[]; packageId: string; childCount: number }) {
  const [error, setError] = useState<string | null>(null);
  const [choice, setChoice] = useState<EndingDisposition | null>(null);
  async function remove(formData: FormData) {
    setError(null);
    const result = await action(formData);
    if (result) setError(result.message);
  }
  return <form action={remove} className="flex flex-wrap items-center gap-3">
    <input name="package_id" type="hidden" value={packageId} />
    <Caption as="label" className="flex items-center gap-2 text-muted-foreground">
      <input name="confirm_revoke" type="checkbox" value="yes" />
      <span>Confirm revoke of package <code className="font-mono">{packageId}</code> and all {childCount} child grants.</span>
    </Caption>
    <EndingChoice app={app} id={`technical-remove-${packageId}`} retention={retention} onChange={setChoice} value={choice} />
    {error ? <p role="alert">{error}</p> : null}
    <PendingButton data-ending-submit="" disabled={choice === null} tone="danger" type="submit" pendingLabel="Working…">Revoke package</PendingButton>
  </form>;
}

type EndingReview = { clientId: string; grants: readonly AccessEndingGrant[] };
type EndingSelections = ReadonlyMap<string, EndingDisposition>;
const REVIEW_FAILED = "The access list could not be read. Try again.";

export function ReviewAppRemoval({
  app, id, sentence, submitLabel, clientIds, review, end, deleteKept, answerEnded, removesWithoutAccess, sourceName, date, lines, onCancel, onComplete, returnFocus,
}: {
  app: string;
  id: string;
  sentence: string;
  submitLabel: string;
  clientIds: readonly string[];
  review: (clientId: string) => Promise<{ grants: readonly AccessEndingGrant[] }>;
  end: (input: EndAccessInput) => Promise<EndAccessResult>;
  /** Ask only about data the owner let the app keep, and only for the permissions shown here. */
  deleteKept?: boolean;
  /** Ask only about access that already ended without an answer. Access the app has now stays as it is. */
  answerEnded?: boolean;
  /** The action removes more than access, so it goes ahead when there is no access to ask about. */
  removesWithoutAccess?: boolean;
  sourceName: (grant: AccessEndingGrant) => string;
  /** Writes when access was allowed; `beside` are the other moments listed, so two of one day can be told apart. */
  date: (issuedAt: string, beside: readonly string[]) => string;
  lines?: EndingLines;
  onCancel: () => void;
  onComplete: () => void;
  returnFocus?: ReturnFocus;
}) {
  const [reviews, setReviews] = useState<readonly EndingReview[] | null>(null);
  const [choices, setChoices] = useState<EndingSelections>(() => new Map());
  const [all, setAll] = useState<EndingDisposition | null>(null);
  const [each, setEach] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reload, setReload] = useState(0);
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const { sentenceRef, cancel, onKeyDown } = useInlineRemovalFocus(onCancel, submitting, returnFocus);
  const clientKey = JSON.stringify([...new Set(clientIds)]);
  useEffect(() => {
    let current = true;
    const ids: string[] = JSON.parse(clientKey);
    void Promise.all(ids.map(async (clientId) => ({ clientId, grants: (await review(clientId)).grants })))
      .then((next) => {
        if (!current) return;
        const grants = next.flatMap(({ grants }) => grants);
        if (new Set(grants.map(({ grant_id }) => grant_id)).size !== grants.length) {
          setLoadFailed(true);
          return;
        }
        setReviews(next);
      })
      .catch(() => { if (current) setLoadFailed(true); });
    return () => { current = false; };
  }, [clientKey, reload, review]);

  const allGrants = reviews?.flatMap(({ grants }) => grants) ?? [];
  // Both record an answer about access that already ended, so neither may use the action that ends all of the app's access.
  const recordOnly = deleteKept === true || answerEnded === true;
  const grants = recordOnly
    ? allGrants.filter(grant => grant.effect === "record" && (deleteKept ? grant.disposition === "keep" : grant.disposition_required))
    : allGrants;
  const required = grants.filter((grant) => grant.disposition_required);
  const several = required.length > 1;
  const ready = (grants.length > 0 || (removesWithoutAccess === true && reviews !== null)) && required.every(({ grant_id }) => choices.has(grant_id));
  function chooseAll(disposition: EndingDisposition) {
    setAll(disposition);
    setChoices(new Map(required.map(({ grant_id }) => [grant_id, disposition])));
  }
  function chooseOne(grantId: string, disposition: EndingDisposition) {
    setAll(null);
    setChoices((previous) => new Map(previous).set(grantId, disposition));
  }
  /** One answer for all, or one for each. An answer given the other way would not be on the page any more, so it goes. */
  function answerOtherWay() {
    setEach(!each);
    setAll(null);
    setChoices(new Map());
  }
  function readAgain(message: string | null) {
    setNotice(message);
    setLoadFailed(false);
    setReviews(null);
    setAll(null);
    setChoices(new Map());
    setReload((previous) => previous + 1);
  }
  async function submit() {
    if (!ready || !reviews || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setNotice(null);
    try {
      if (recordOnly) {
        const ids = grants.map(grant => grant.grant_id);
        const result = await end({ action: "revoke", grant_ids: ids, dispositions: Object.fromEntries(ids.map(id => [id, deleteKept ? "delete" as const : choices.get(id)!])) });
        if (!result.complete) {
          readAgain(NEW_ACCESS_ARRIVED);
          return;
        }
        onComplete();
        return;
      }
      for (const entry of reviews) {
        if (!entry.grants.length && !removesWithoutAccess) continue;
        const dispositions = Object.fromEntries(entry.grants.flatMap(({ grant_id, disposition_required }) => {
          const choice = choices.get(grant_id);
          return disposition_required && choice ? [[grant_id, choice] as const] : [];
        }));
        const result = await end({ action: "disconnect_client", client_id: entry.clientId, dispositions });
        if (!result.complete) {
          readAgain(NEW_ACCESS_ARRIVED);
          return;
        }
      }
      onComplete();
    } catch {
      // Some earlier registrations may already be ended. Never replay the old map blindly.
      readAgain(recordOnly ? "The answer could not be saved. Check the list again." : "Access could not be removed completely. Check the list again.");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  const terms = {
    keep: [...new Set(required.flatMap((grant) => grant.options.keep.statements))],
    delete: [...new Set(required.flatMap((grant) => grant.options.delete.statements))],
  };
  const states = { active: null, expired: "Expired", revoked: "Removed", unknown: "State unknown" };
  const stages = { offered: "Delete request already recorded", recorded: "Delete request recorded", sent: "Delete request already sent", receipt_reported: "App reported receiving the delete request" };
  // One line for each source and state, however many approvals it came from. Answered one by one, each has its own.
  const listed = (effect: AccessEndingGrant["effect"]) => {
    const rows = new Map<string, { source: string; state: string | null; grants: AccessEndingGrant[] }>();
    for (const grant of grants) {
      if (grant.effect !== effect) continue;
      const source = sourceName(grant);
      const answer = grant.disposition_required || deleteKept ? null : grant.disposition === "keep" ? "You let it keep the data" : stages[grant.stage];
      const state = [states[grant.read_state], answer].filter(Boolean).join(" · ");
      const key = each ? grant.grant_id : JSON.stringify([source, state]);
      const row = rows.get(key);
      if (row) row.grants.push(grant);
      else rows.set(key, { source, state, grants: [grant] });
    }
    return [...rows].map(([key, row]) => ({ ...row, key, allowed: connectionName(
      row.grants.map(({ issued_at }) => issued_at).sort((a, b) => Date.parse(a) - Date.parse(b)).map((at) => date(at, grants.map((other) => other.issued_at))),
    ) }));
  };
  /** What the server says about a delete request the app has not received yet, once for the whole list. */
  const warnings = (effect: AccessEndingGrant["effect"]) =>
    [...new Set(grants.flatMap((grant) => grant.effect === effect && grant.warning ? [grant.warning] : []))];
  return (
    <div aria-labelledby={id} className="rr-g-stack" onKeyDown={onKeyDown} role="alertdialog">
      <p id={id} ref={sentenceRef} tabIndex={-1}><strong>{sentence}</strong></p>
      {notice ? <p role="alert">{notice}</p> : null}
      {loadFailed ? <><p role="alert">{REVIEW_FAILED}</p><Button type="button" tone="outlined" onClick={() => readAgain(null)}>Try again</Button></> : null}
      {!reviews && !loadFailed ? <p role="status">Reading access…</p> : null}
      {reviews && !grants.length ? <p>{recordOnly ? "Nothing is left to answer." : "No access to remove."}</p> : null}
      <fieldset disabled={busy} className="rr-g-stack">
        {(["end", "record"] as const).map((effect) => {
          const rows = listed(effect);
          return rows.length ? (
            <section className="rr-g-stack" key={effect} aria-labelledby={`${id}-${effect}`}>
              <h3 className="pdpp-label" id={`${id}-${effect}`}>{effect === "end" ? "Access that ends now" : "Access that already ended"}</h3>
              {rows.map(({ key, source, state, allowed, grants: [grant] }, index) => {
                const rowId = `${id}-${effect}-${index}`;
                return <div className="rr-g-stack" key={key}>
                  <p>{source}<span className="rr-g-second"> · {[allowed, state].filter(Boolean).join(" · ")}</span></p>
                  {each && grant?.disposition_required ? (
                    <EndingChoice app={app} id={rowId} name={rowId} legend={`What happens to the data from ${source}?`} lines={lines} retention={[]} statements={{ keep: grant.options.keep.statements, delete: grant.options.delete.statements }} onChange={(choice) => chooseOne(grant.grant_id, choice)} value={choices.get(grant.grant_id) ?? null} />
                  ) : null}
                </div>;
              })}
              {warnings(effect).map((warning) => <p className="rr-g-second" key={warning}>{warning}</p>)}
            </section>
          ) : null;
        })}
        {deleteKept && grants.length > 0 ? (
          <div className="rr-g-prose rr-g-second" data-ending-terms="delete">
            {[...new Set(grants.flatMap((grant) => grant.options.delete.statements))].map((statement) => <p key={statement}>{statement}</p>)}
          </div>
        ) : null}
        {required.length > 0 && !each ? (
          <EndingChoice app={app} id={`${id}-all`} name={`${id}-all`} lines={lines} retention={[]} statements={terms} onChange={chooseAll} value={all} />
        ) : null}
        {several ? <Button type="button" tone="outlined" aria-expanded={each} onClick={answerOtherWay}>{each ? "Use one answer for all" : "Choose for each one"}</Button> : null}
      </fieldset>
      <div className="rr-g-buttons">
        <Button data-ending-submit="" type="button" disabled={busy || !ready} tone="danger" onClick={() => void submit()}>{busy ? "Working…" : submitLabel}</Button>
        <Button type="button" tone="outlined" disabled={busy} onClick={cancel}>Cancel</Button>
      </div>
    </div>
  );
}
