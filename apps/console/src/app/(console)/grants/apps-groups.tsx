"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { IcButton, IcInput, Text } from "@pdpp/brand-react";
import { StateMark } from "../components/state-mark.tsx";
import { Row, RowGroup } from "../components/row.tsx";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { AppAccess } from "./app-access.ts";
import { AppAccessList } from "./app-access-list.tsx";
import { removeAppAction } from "./remove-app-action.ts";
import { appSourceCount, removeUnusedApps, unusedApps } from "./unused-apps.ts";
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: The three access states share one filter and one removal state; keeping the composition together makes their boundaries visible.
export function AppsGroups({
  apps,
  demo,
  waiting,
}: {
  apps: AppAccess[];
  demo?: string;
  waiting?: { name: string; place: string; node: React.ReactNode }[];
}) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string[]>([]);
  const [removed, setRemoved] = useState<string[]>([]);
  const reading = apps.filter((app) => app.state === "reading" && !removed.includes(app.hrefId));
  const unused = unusedApps(reading);
  const chosen = unused.filter(app => selected.includes(app.hrefId)).sort((a,b) => (a.since || "").localeCompare(b.since || ""));
  const recent = reading.filter((app) => !unused.includes(app));
  const matches = (app: AppAccess) => `${app.name} ${app.place}`.toLowerCase().includes(query.trim().toLowerCase());
  const stopped = apps
    .filter((app) => app.state === "stopped" || removed.includes(app.hrefId))
    .sort((a, b) => (b.stoppedAt || "").localeCompare(a.stoppedAt || ""));
  async function remove() {
    setBusy(true);
    setFailed([]);
    try {
      const result = await removeUnusedApps(chosen, demo ? () => Promise.resolve({ ok: true, message: null }) : removeAppAction);
      setFailed(result.failedNames);
      if (result.ok) {
        setConfirm(false);
        setRemoved((previous) => [...previous, ...chosen.map((app) => app.hrefId)]);
      }
      if (!demo) {
        router.refresh();
      }
    } catch {
      setFailed(chosen.map((app) => app.name));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      {apps.length > 10 ? (
        <IcInput
          aria-label="Find an app"
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Find an app"
          value={query}
        />
      ) : null}
      {waiting?.length ? (
        <RowGroup id="pending-approvals" label="Waiting for you">
          {waiting
            .filter((row) => `${row.name} ${row.place}`.toLowerCase().includes(query.trim().toLowerCase()))
            .map((row, index) => (
              <div key={index}>{row.node}</div>
            ))}
        </RowGroup>
      ) : null}
      {reading.length ? (
        <>
        <RowGroup label={`Can read your data${reading.length > 5 ? ` · ${reading.length}` : ""}`}>
          {recent.length ? <AppAccessList apps={recent} demo={demo} query={query} /> : null}
        </RowGroup>
          {unused.length ? (
            <RowGroup
              label={`Not used in the last 30 days · ${unused.length}`}
              note="Don't recognise an app, or no longer use it? Remove its access. It keeps anything it already read."
            >
              {choosing ? <div className="rr-g-buttons">
                <IcButton onClick={() => setSelected(unused.map(app=>app.hrefId))} variant="ghost">Tick all</IcButton>
                <IcButton onClick={() => {setChoosing(false);setSelected([]);setConfirm(false);}} variant="ghost">Cancel</IcButton>
                <IcButton disabled={!chosen.length || busy || confirm} onClick={() => setConfirm(true)} variant="destructive">Remove access for {chosen.length} apps</IcButton>
              </div> : <IcButton onClick={() => { setChoosing(true); setSelected([]); }} variant="ghost">Choose apps to remove</IcButton>}
              {confirm ? (
                <div
                  aria-label="Remove unused apps"
                  className="rr-g-stack"
                  role="alertdialog"
                >
                  <Text as="p">Remove access for {chosen.length} apps?</Text>
                  <ul>{chosen.map(app=><li key={app.hrefId}>{app.name}{app.place && app.place !== "no address given" ? ` · ${app.place}` : ""} · {appSourceCount(app)} data source{appSourceCount(app)===1?"":"s"}</li>)}</ul>
                  <Text as="p">They keep anything they already read.</Text>
                  <IcButton disabled={busy} onClick={remove} variant="destructive">
                    Remove access for {chosen.length} apps
                  </IcButton>
                  <IcButton disabled={busy} onClick={() => setConfirm(false)} variant="ghost">
                    Cancel
                  </IcButton>
                </div>
              ) : null}
              {failed.length ? (
                <div className="rr-g-stack" role="alert">
                  <StateMark tone="attention">Access could not be removed for {failed.join(", ")}.</StateMark>
                  <IcButton disabled={busy} onClick={() => setConfirm(true)} variant="ghost">
                    Try again
                  </IcButton>
                </div>
              ) : null}
              {choosing ? unused.filter(matches).map(app=><Row control={<input aria-label={`Remove ${app.name}`} checked={selected.includes(app.hrefId)} id={`remove-${app.hrefId}`} onChange={event=>setSelected(previous=>event.target.checked?[...previous,app.hrefId]:previous.filter(id=>id!==app.hrefId))} type="checkbox" value={app.hrefId} />} htmlFor={`remove-${app.hrefId}`} key={app.hrefId} name={`${app.name}${app.place && app.place !== "no address given" ? ` · ${app.place}` : ""}`} />) : <AppAccessList apps={showAll ? unused.filter(matches) : unused.filter(matches).slice(0, 5)} demo={demo} />}
              {!(choosing || showAll ) && unused.filter(matches).length > 5 ? (
                <Row name={`Show all ${unused.filter(matches).length}`} onClick={() => setShowAll(true)} />
              ) : null}
            </RowGroup>
          ) : null}
        </>
      ) : (
        <RowGroup label={`No app can read your data ${stopped.length ? "now" : "yet"}.`}>
          <p>Use the button above to let one read it.</p>
        </RowGroup>
      )}
      {stopped.length ? (
        <RowGroup label="No longer have access">
          <AppAccessList apps={stopped} demo={demo} query={query} stopped />
        </RowGroup>
      ) : null}
    </>
  );
}
