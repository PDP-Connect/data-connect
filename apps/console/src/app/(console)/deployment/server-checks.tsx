"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { usePersonDate } from "../history/person-date-context.tsx";
import { Section } from "@pdpp/operator-ui/components/primitives";
import { CHECKING_DATACONNECT, checksHeadline, checkWord, observedServerAddress, plainServerChecks, type PlainCheck } from "./plain-checks.ts";
import { Row, RowGroup } from "../components/row.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import {
  embeddingCacheRow,
  ownerPasswordRow,
  type ReadinessRow,
  referenceOriginRow,
  refreshTokenRow,
  type RefreshTokenProbe,
  type ServerInputs,
  storageBackendRow,
} from "../components/deployment-readiness-rows.ts";
import { BoundedLoading } from "../components/bounded-loading.tsx";
import { Button } from "../components/button.tsx";
import type { RemoteAccessCheckStatus } from "../settings/remote-access-setting.tsx";

type PlainServerChecksProps = {
  inputs: ServerInputs;
  desktop?: boolean;
  practice?: { address: string | null; probe: RefreshTokenProbe };
  remoteAccessCheck?: RemoteAccessCheckStatus;
  /** What stands between the headline and the checks. */
  underHeadline?: ReactNode;
};

export function ServerChecks({ technical = false, ...plain }: PlainServerChecksProps & { technical?: boolean }) {
  if (technical) return <TechnicalServerChecks inputs={plain.inputs} />;
  return <PlainServerChecks {...plain} />;
}
function PlainServerChecks({ inputs, practice, desktop = false, remoteAccessCheck, underHeadline }: PlainServerChecksProps) {
  const { language } = usePersonDate();
  const address = useBrowserOrigin();
  const probe = useRefreshTokenProbe(Boolean(practice));
  return <ServerChecksView remoteAccessCheck={remoteAccessCheck} underHeadline={underHeadline} rows={plainServerChecks(inputs, practice ? practice.address : address, practice ? practice.probe : probe, desktop, language)} />;
}
export function ServerChecksView({ rows, remoteAccessCheck, underHeadline }: { rows: PlainCheck[]; remoteAccessCheck?: RemoteAccessCheckStatus; underHeadline?: ReactNode }) {
  const { language } = usePersonDate();
  const [restart, setRestart] = useState(false);
  const headline = checksHeadline(rows, language, { otherCheckStatus: remoteAccessCheck });
  const checking = headline === CHECKING_DATACONNECT;
  const waitingForPageChecks = checking && remoteAccessCheck !== "checking";
  // What failed, then what could not run, then the rest: the headline counts them, so the list shows them first.
  const rank = (row: PlainCheck) => row.couldNotRun ? 1 : row.status === "error" || row.status === "warn" ? 0 : 2;
  const ordered = [...rows].sort((a, b) => rank(a) - rank(b));
  return (
    <>
      <p className="rr-g-verdict" role="status">
        {waitingForPageChecks ? <BoundedLoading inline>{headline}</BoundedLoading> : headline}
      </p>
      {underHeadline}
      <RowGroup label="Checks">
        {ordered.map((row) => {
          if (row.status === "unknown") {
            return <Row key={row.id ?? row.name} label="check" name={row.name} second={
              checking ? undefined : <BoundedLoading inline><span role="status">{row.sentence}</span></BoundedLoading>
            } />;
          }
          const needsYou = row.status === "error" || row.status === "warn";
          const second = needsYou ? <StateMark tone="attention">{row.sentence}</StateMark> : row.sentence;
          const word = checkWord(row);
          // GRAMMAR.md 3: a check's fix is the row itself (a link to where it is done, or the
          // instruction it opens), never a button on a line of its own.
          if (row.action && row.href) return <Row href={row.href} key={row.id ?? row.name} label="check" name={row.name} second={second} time={word} />;
          if (row.action === "Restart DataConnect.") {
            return (
              <Row expanded={restart} key={row.id ?? row.name} label="check" name={row.name} onClick={() => setRestart(!restart)} second={second} time={word}>
                {restart ? <p role="status">On the computer that runs DataConnect, quit and reopen the app. If it runs as a service, restart that service.</p> : null}
              </Row>
            );
          }
          return (
            <Row key={row.id ?? row.name} label="check" name={row.name} second={second} time={word}>
              {row.action ? <p className="rr-g-second">{row.action}</p> : null}
            </Row>
          );
        })}
      </RowGroup>
    </>
  );
}

function TechnicalServerChecks({ inputs }: { inputs: ServerInputs }) {
  const browserOrigin = useBrowserOrigin();
  const refreshProbe = useRefreshTokenProbe();
  const [originAction, setOriginAction] = useState<"idle" | "copied" | "failed">("idle");

  const copyOrigin = () => {
    if (!browserOrigin || !navigator.clipboard?.writeText) {
      setOriginAction("failed");
      return;
    }
    void navigator.clipboard
      .writeText(`PDPP_REFERENCE_ORIGIN=${browserOrigin}`)
      .then(() => setOriginAction("copied"))
      .catch(() => setOriginAction("failed"));
  };

  const originRow = referenceOriginRow(
    inputs,
    browserOrigin,
    browserOrigin
      ? { label: originAction === "copied" ? "Origin copied" : "Use this origin", onClick: copyOrigin }
      : undefined
  );
  const rows: ReadinessRow[] = [
    ownerPasswordRow(inputs),
    originRow,
    storageBackendRow(inputs),
    embeddingCacheRow(inputs),
    refreshTokenRow(refreshProbe),
  ];

  return (
    <>
      <Section title="Checks">
        <ul className="divide-y divide-border/70 border-y border-border/70">
          {rows.map((row) => (
            <ReadinessRowItem key={row.check} row={row} />
          ))}
        </ul>
        <details className="mt-3">
          <summary className="rr-g-text-small min-h-11 cursor-pointer text-muted-foreground">Details</summary>
          <p className="rr-g-text-small text-muted-foreground">Raw check details are shown above.</p>
        </details>
      </Section>
    </>
  );
}

export function serverAddressHeadline(row: ReadinessRow): string {
  switch (row.status) {
    case "ok": return "The server is reachable.";
    case "warn": return "The server address needs attention.";
    case "error": return "The server address is blocked.";
    case "info": return "The server address is not checked.";
    case "unknown": return "The server address is unknown.";
  }
}

function ReadinessRowItem({ row }: { row: ReadinessRow }) {
  const label = displayCheckName(row.check);
  const state = statusWords(row.status);

  return (
    <li className="grid min-w-0 gap-1 py-3 sm:grid-cols-[minmax(9rem,1fr)_minmax(0,2fr)_auto] sm:items-center sm:gap-4">
      <span className="rr-g-text-body text-foreground">{label}</span>
      <p className="rr-g-text-small text-muted-foreground">{state.sentence}</p>
      <span className={`rr-g-text-small ${state.tone}`}>{state.label}</span>
      {row.action ? (
        <div className="sm:col-start-2">
          <Button className="w-fit" tone="outlined" onClick={row.action.onClick} type="button">
            {row.action.label}
          </Button>
        </div>
      ) : null}
      <details className="sm:col-start-2">
        <summary className="rr-g-text-small min-h-11 cursor-pointer text-muted-foreground">Details</summary>
        <p className="rr-g-text-small break-words text-muted-foreground">{row.detail}</p>
        {row.hint ? <p className="rr-g-text-small break-words text-muted-foreground">{row.hint}</p> : null}
      </details>
    </li>
  );
}

function displayCheckName(check: string): string {
  switch (check) {
    case "Owner password gate": return "Sign-in";
    case "Reference origin alignment": return "Server address";
    case "Storage backend": return "Storage";
    case "Embedding cache": return "Search setup";
    case "MCP refresh-token advertisement": return "App sign-in";
    default: return check;
  }
}

function statusWords(status: ReadinessRow["status"]): { label: string; sentence: string; tone: string } {
  switch (status) {
    case "ok": return { label: "Ready", sentence: "This check is ready.", tone: "text-foreground" };
    case "warn": return { label: "Needs attention", sentence: "This check needs attention.", tone: "text-attention" };
    case "error": return { label: "Blocked", sentence: "This check is blocked.", tone: "text-destructive" };
    case "info": return { label: "Info", sentence: "This is not a problem by itself.", tone: "text-muted-foreground" };
    case "unknown": return { label: "Checking", sentence: "This check is still loading.", tone: "text-muted-foreground" };
  }
}

const subscribeToAddress = () => () => {};
function useBrowserOrigin(): string | null {
  return useSyncExternalStore(
    subscribeToAddress,
    () => observedServerAddress(window.location.protocol.slice(0, -1), window.location.host),
    () => null,
  );
}

function useRefreshTokenProbe(skip = false): RefreshTokenProbe {
  const [probe, setProbe] = useState<RefreshTokenProbe>({ state: "loading" });
  useEffect(() => {
    if (skip) return;
    let cancelled = false;
    void fetch("/.well-known/oauth-authorization-server", { cache: "no-store", credentials: "omit" })
      .then(async (response) => {
        if (!response.ok) {
          if (!cancelled) setProbe({ state: "unreachable" });
          return;
        }
        const body = (await response.json()) as { grant_types_supported?: unknown };
        const supported = Array.isArray(body.grant_types_supported) && body.grant_types_supported.includes("refresh_token");
        if (!cancelled) setProbe({ refreshTokenSupported: supported, state: "loaded" });
      })
      .catch(() => {
        if (!cancelled) setProbe({ state: "unreachable" });
      });
    return () => {
      cancelled = true;
    };
  }, [skip]);
  return probe;
}
