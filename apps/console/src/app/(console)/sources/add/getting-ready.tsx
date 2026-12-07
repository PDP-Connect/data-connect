"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { Button } from "../../components/button.tsx";
import { addSourceHref } from "./add-source-list-model.ts";
import { gettingReadyCopy, installFailureCopy } from "./connect-copy.ts";
import { ConnectWorkingMark } from "./connect-parts.tsx";
import { installConnectorAction } from "./connector-install-actions.ts";
import { type GettingReadyOutcome, getServiceReady, type InstallTarget } from "./getting-ready.ts";
import { serviceReadinessAction } from "./service-ready-actions.ts";

export type GettingReadyView =
  | { readonly kind: "idle" | "installing" | "checking" }
  | Exclude<GettingReadyOutcome, { kind: "ready" | "blocked" }>;

export function GettingReadyBody({ name, onRetry, view }: {
  name: string;
  onRetry: () => void;
  view: GettingReadyView;
}) {
  if (view.kind === "idle") {
    return <Button onClick={onRetry} tone="filled" type="button">{gettingReadyCopy.add(name)}</Button>;
  }
  if (view.kind !== "installing" && view.kind !== "checking") {
    return (
      <div className="grid max-w-xl gap-3" data-testid="getting-ready-failed" role="alert">
        <p className="text-foreground">{gettingReadyCopy.failure[view.kind](name)}</p>
        {view.kind === "download-failed" ? <p className="text-muted-foreground">{installFailureCopy.download}</p> : null}
        {view.kind === "unconfirmed" ? <p className="text-muted-foreground">{gettingReadyCopy.stillUnconfirmed}</p> : null}
        <div>
          <Button tone="filled" onClick={onRetry} type="button">
            {view.kind === "unconfirmed" ? gettingReadyCopy.checkAgain : gettingReadyCopy.retry}
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div data-testid="getting-ready" role="status">
      <ConnectWorkingMark label={view.kind === "installing" ? "Installing" : "Checking"} />
      <p className="text-foreground">{view.kind === "installing" ? gettingReadyCopy.installing(name) : gettingReadyCopy.checking(name)}</p>
      {view.kind === "installing" ? <p>{gettingReadyCopy.installingNext}</p> : null}
    </div>
  );
}

export function GettingReady({ connectorKey, install, name }: {
  connectorKey: string;
  install: InstallTarget | null;
  name: string;
}) {
  const router = useRouter();
  const [view, setView] = useState<GettingReadyView>({ kind: "checking" });
  const [attempt, setAttempt] = useState(0);
  const started = useRef<number | null>(null);

  useEffect(() => {
    // Opening an add page permits reads, not an install. The first click starts it.
    if (install && attempt === 0) return;
    // One run per attempt; strict mode mounts twice and must not install twice.
    if (started.current === attempt) return;
    started.current = attempt;
    setView({ kind: install && attempt === 1 ? "installing" : "checking" });
    let showAddAfterCheck = false;
    void getServiceReady({
      check: async () => {
        const result = await serviceReadinessAction(connectorKey);
        // If an installed service now needs installing, refresh to show Add
        // instead of letting a readiness check grant permission to install.
        if (!install && result.state === "install") {
          showAddAfterCheck = true;
          return { state: "blocked" };
        }
        return result;
      },
      checkFirst: attempt > (install ? 1 : 0),
      install: (latestTarget) => {
        const target = latestTarget ?? install;
        if (!target) return Promise.resolve({ ok: false });
        setView({ kind: "installing" });
        return installConnectorAction(target.connectorId, target.digest);
      },
      needsInstall: install !== null,
      onChecking: () => setView({ kind: "checking" }),
    }).then((outcome: GettingReadyOutcome) => {
      if (outcome.kind === "blocked") {
        if (showAddAfterCheck) {
          started.current = 0;
          setAttempt(0);
        }
        router.refresh();
      } else if (outcome.kind === "ready") {
        if (outcome.href === addSourceHref(connectorKey)) router.refresh();
        else router.replace(outcome.href);
      } else setView(outcome);
    });
  }, [attempt, connectorKey, install, router]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return <GettingReadyBody name={name} onRetry={retry} view={install && attempt === 0 ? { kind: "idle" } : view} />;
}
