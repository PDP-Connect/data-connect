// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

/** What the picker (`consent-picker.tsx`) and the review (`consent-screen-client.tsx`) both draw and compute. */

import { type ComponentProps, useEffect, useState } from "react";
import {
  approvalAllowed,
  approvalBrowserZone,
  approvalHeadlineName,
  approvalLabels,
  approvalPurpose,
  approvalRefused,
  approvalSentenceName,
  approvalServerPlace,
  approvalSubmissionInterrupted,
  approvalTryAgainFromApp,
  connectionAccountLabels,
} from "@pdpp/display";
import { BrandMark, Monogram } from "@pdpp/brand-react";
import { ConnectorMark } from "@/app/(console)/components/connector-mark.tsx";
import { TaskPage } from "@/app/(console)/components/page-kinds.tsx";
import { buttonClass } from "../../app/(console)/components/button.tsx";
import { PendingButton } from "../../app/(console)/components/pending-button.tsx";
import type { ConsentScreenModel, ConsentSourceModel, ConsentStreamModel } from "./consent-screen-model.ts";
import { plainCopy } from "./consent-screen-model.ts";
import styles from "./consent-screen.module.css";

export interface SelectionState {
  [sourceId: string]: {
    [streamName: string]: boolean;
  };
}

/**
 * The server decides what starts checked (`stream.selected`), so a future
 * change to that policy is a server change, not a client one. Today it sends
 * nothing pre-selected: consent is an affirmative act, never a default the
 * owner has to notice and undo.
 */
export function initialSelection(sources: readonly ConsentSourceModel[]): SelectionState {
  const state: SelectionState = {};
  for (const source of sources) {
    const streamState: Record<string, boolean> = {};
    for (const stream of source.streams) {
      streamState[stream.name] = stream.selected;
    }
    state[source.id] = streamState;
  }
  return state;
}

/** The sources with at least one chosen type of data, each with those types; the review counts them this way. */
export function chosenFrom(sources: readonly ConsentSourceModel[], selection: SelectionState) {
  return sources.flatMap(source => {
    const streams = source.streams.filter(stream => selection[source.id]?.[stream.name]);
    return streams.length ? [{ source, streams }] : [];
  });
}

function humanFieldName(name: string): string {
  return name
    .replace(/[_-]+/gu, " ")
    .replace(/\bid\b/giu, "identifier")
    .replace(/\b\w/gu, (letter) => letter.toLocaleUpperCase());
}

export function fieldDisplayLabel(field: ConsentStreamModel["fields"][number]): string {
  return plainCopy(field.label || humanFieldName(field.name));
}

/** A search as it is compared: a date's non-breaking space is typed as a plain space. */
export function searchQueryFor(search: string): string {
  return search.trim().toLowerCase().replace(/\s+/g, " ");
}

/** The sources a search leaves showing: by name, account, type of data or field. */
export function matchingSources(sources: readonly ConsentSourceModel[], accounts: ReadonlyMap<string, string>, query: string): readonly ConsentSourceModel[] {
  if (!query) {
    return sources;
  }
  return sources.filter((source) => {
    const text = [source.name, source.presentationName, accounts.get(source.connectionId || source.id), source.archiveNote, ...source.streams.flatMap((stream) => [stream.label, stream.name, ...stream.fields.map(fieldDisplayLabel)])]
      .join(" ")
      .toLowerCase()
      .replace(/\s+/g, " ");
    return text.includes(query);
  });
}

/**
 * How far a search has to open a source it left showing: not at all when its name or account is what matched, to
 * its types when one of those did, and to the limits only when nothing but a field's name matched.
 */
export function searchDepth(source: ConsentSourceModel, account: string, query: string): "source" | "types" | "fields" {
  const has = (text: string | undefined) => Boolean(text && searchQueryFor(text).includes(query));
  if (has(source.name) || has(source.presentationName)) return "source";
  if (source.streams.some(stream => has(stream.label) || has(stream.name))) return "types";
  if (has(account) || has(source.archiveNote)) return "source";
  return source.streams.some(stream => stream.fields.some(field => has(fieldDisplayLabel(field)))) ? "fields" : "types";
}

export function displayedAccounts(sources: readonly ConsentSourceModel[]): Map<string, string> {
  const labels = connectionAccountLabels(sources.filter(source => source.accountLabel === undefined).map(source => ({
    id: source.connectionId || source.id,
    displayName: source.account,
    service: source.connectorId || source.name,
    serviceName: source.name,
  })));
  for (const source of sources) {
    if (source.accountLabel !== undefined) labels.set(source.connectionId || source.id, source.accountLabel);
  }
  return labels;
}

export function ApprovalSourceMark({ source }: { source: ConsentSourceModel }) {
  return <ConnectorMark sourceId={source.connectorId ?? ""} icon={source.icon} name={source.name} />;
}

/** The app's mark: its approved logo, or a monogram tile. The tile has no colour here: chance could make it the red of a warning. */
export function ClientMark({ client }: { client: ConsentScreenModel["client"] }) {
  // A logo shows only when the AS approved it; otherwise the monogram tile, never a broken image for an
  // unverified client or a logo fetch the AS could not approve.
  return client.logo ? (
    <img alt="" className={styles.clientLogo} src={client.logo} />
  ) : (
    <Monogram name={client.name} />
  );
}

/** What this server vouches for about the app. The headline and the identity section both read this, and only this. */
export function clientTrustFacts(client: ConsentScreenModel["client"]) {
  return { setUpOnServer: client.trust === "verified", verifiedHost: client.trust === "domain" ? client.domain : null };
}

/** The name the headline may use: none unless this server vouches for the app. Sentences about what the app may do use the same answer. */
export function vouchedAppName(client: ConsentScreenModel["client"], checked: boolean): string | null {
  return approvalHeadlineName({ name: client.nameNotice ? null : client.name, ...clientTrustFacts(client), checked });
}

/**
 * What the app said the request is for, worded as its claim (`approvalPurpose`). Only a purpose the
 * app declared shows: a request that declared none (the hosted picker assigns its own default) shows nothing.
 */
export function purposeLine(model: ConsentScreenModel, vouchedName: string | null): string | undefined {
  const { purpose } = model;
  if (!purpose.declared) {
    return undefined;
  }
  return approvalPurpose(approvalSentenceName(vouchedName), purpose.description, purpose.code) || undefined;
}

/** The person's clock, read after hydration and again each minute and on return to the window. Null before then. */
export function usePersonClock() {
  const [clock, setClock] = useState<{ now: number; timeZone: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    const refreshClock = () => {
      setClock({ now: Date.now(), timeZone: approvalBrowserZone() });
    };
    queueMicrotask(() => {
      if (!cancelled) refreshClock();
    });
    const interval = window.setInterval(refreshClock, 60_000);
    window.addEventListener("focus", refreshClock);
    document.addEventListener("visibilitychange", refreshClock);
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshClock);
      document.removeEventListener("visibilitychange", refreshClock);
    };
  }, []);
  return [clock, setClock] as const;
}

export function ConsentInterrupted({ address, message = approvalSubmissionInterrupted }: {
  address?: string | undefined;
  message?: string;
}) {
  return (
    <main className={styles.page} data-approval-page>
      <DataConnectMark address={address} />
      <TaskPage
        title={message}
        intro={<span role="alert">{approvalTryAgainFromApp}</span>}
        submit={<BackToApps label="Back to Apps" />}
      />
    </main>
  );
}

export function BackToApps({ label = "Apps" }: { label?: string }) {
  return <a className={buttonClass({ tone: "outlined" })} href="/apps">{label}</a>;
}

/** `appName` is the name this server vouches for, or null: the page then says "this app" and repeats no claimed name. */
export function ConsentFinished({ appName, allowed, reopened }: {
  appName: string | null;
  allowed: boolean;
  reopened?: { refusedByOwner: boolean };
}) {
  const middle = approvalSentenceName(appName, "middle");
  const start = approvalSentenceName(appName);
  const title = allowed
    ? reopened ? approvalAllowed(middle) : `Done. ${start} can now read what you chose.`
    : approvalRefused(reopened?.refusedByOwner === true ? middle : start, reopened?.refusedByOwner === true);
  return (
    <main className={styles.page}>
      <DataConnectMark />
      <TaskPage
        intro={reopened ? undefined : allowed ? `You can close this page and go back to ${middle}.` : "You can close this page."}
        submit={reopened ? <BackToApps /> : undefined}
        title={title}
      />
    </main>
  );
}

/** The one filled action of an approval. Both kinds of page draw this one, so a page has a single primary button. */
export function AllowButton(props: Omit<ComponentProps<typeof PendingButton>, "pendingLabel" | "size" | "tone">) {
  return (
    <PendingButton data-approval-action="allow" pendingLabel="Working…" size="large" tone="filled" {...props}>
      {props.children ?? approvalLabels.allow}
    </PendingButton>
  );
}

export function DataConnectMark({ address }: { address?: string | undefined }) {
  // An address that cannot be read is left out, not shown as given.
  const place = address ? approvalServerPlace(address) : "";
  return (
    <header className={styles.railFooter} data-approval-brand>
      <a className={styles.railFooter} href="/">
        <BrandMark />
        <span>DataConnect</span>
      </a>
      {place ? <span className={styles.caption}>{place}</span> : null}
    </header>
  );
}
