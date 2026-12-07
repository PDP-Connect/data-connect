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
  // The attempt started by the person's Add press. Only that press permits an install; opening the page,
  // a refresh or a "Check again" never does.
  const [consent, setConsent] = useState<number | null>(null);
  const started = useRef<number | null>(null);

  useEffect(() => {
    if (install && consent === null) return;
    // One run per attempt; strict mode mounts twice and must not install twice.
    if (started.current === attempt) return;
    started.current = attempt;
    const allowInstall = consent !== null;
    const freshPress = consent === attempt;
    setView({ kind: freshPress ? "installing" : "checking" });
    void getServiceReady({
      check: async () => {
        const result = await serviceReadinessAction(connectorKey);
        // A check that finds an install needed, without the person's press, refreshes to show Add.
        return result.state === "install" && !allowInstall ? { state: "blocked" } : result;
      },
      checkFirst: !freshPress,
      install: (latestTarget) => {
        const target = latestTarget ?? install;
        if (!target) return Promise.resolve({ ok: false });
        setView({ kind: "installing" });
        return installConnectorAction(target.connectorId, target.digest);
      },
      needsInstall: allowInstall && install !== null,
      onChecking: () => setView({ kind: "checking" }),
    }).then((outcome: GettingReadyOutcome) => {
      if (outcome.kind === "blocked") router.refresh();
      else if (outcome.kind === "ready") {
        if (outcome.href === addSourceHref(connectorKey)) router.refresh();
        else router.replace(outcome.href);
      } else setView(outcome);
    });
  }, [attempt, connectorKey, consent, install, router]);

  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const add = useCallback(() => {
    const next = attempt + 1;
    setConsent(next);
    setAttempt(next);
  }, [attempt]);
  const idle = install !== null && consent === null;
  return <GettingReadyBody name={name} onRetry={idle ? add : retry} view={idle ? { kind: "idle" } : view} />;
}
