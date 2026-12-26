"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { BoundedLoading } from "../../components/bounded-loading.tsx";
import { Button } from "../../components/button.tsx";
import { addSourceHref } from "./add-source-list-model.ts";
import { chooseToAdd, wasChosenToAdd } from "./chosen-to-add.ts";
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
  if (view.kind === "installing" || view.kind === "checking") {
    const progress = (
      <div data-testid="getting-ready" role="status">
        <ConnectWorkingMark label={view.kind === "installing" ? "Installing" : "Checking"} />
        <p className="text-foreground">{view.kind === "installing" ? gettingReadyCopy.installing(name) : gettingReadyCopy.checking(name)}</p>
        {view.kind === "installing" ? <p>{gettingReadyCopy.installingNext}</p> : null}
      </div>
    );
    return view.kind === "checking" ? <BoundedLoading>{progress}</BoundedLoading> : progress;
  }
  // One action at a time: Add before the press, then Try again or Check again after a failure.
  const label = view.kind === "idle" ? gettingReadyCopy.add(name) : view.kind === "unconfirmed" ? gettingReadyCopy.checkAgain : gettingReadyCopy.retry;
  const action = <Button onClick={onRetry} tone="filled" type="button">{label}</Button>;
  const message = view.kind === "idle" ? gettingReadyCopy.needsAdding(name) : gettingReadyCopy.failure[view.kind](name);
  return (
    <div className="grid max-w-xl gap-3" data-testid={view.kind === "idle" ? undefined : "getting-ready-failed"} role={view.kind === "idle" ? undefined : "alert"}>
      <p className="text-foreground">{message}</p>
      {view.kind === "download-failed" ? <p className="text-muted-foreground">{installFailureCopy.download}</p> : null}
      {view.kind === "download-refused" ? <p className="text-muted-foreground">{view.reason}</p> : null}
      {view.kind === "unconfirmed" ? <p className="text-muted-foreground">{gettingReadyCopy.stillUnconfirmed}</p> : null}
      <div>{action}</div>
    </div>
  );
}

export function GettingReady({ connectorKey, install, name }: {
  connectorKey: string;
  install: InstallTarget | null;
  name: string;
}) {
  const router = useRouter();
  // Whether the person has pressed Add, on this page or by choosing the row in the list. Opening the page or a
  // refresh never installs.
  const [added, setAdded] = useState(() => install !== null && wasChosenToAdd(connectorKey));
  const [view, setView] = useState<GettingReadyView>({ kind: added ? "installing" : "checking" });
  // Each press starts one run. Add installs at once; "Try again" after a failed install may install if
  // the check still needs it; "Check again" only checks, and a check that finds an install needed shows Add.
  const [run, setRun] = useState<{ n: number; install: "now" | "if-needed" | "never" }>({ n: 0, install: added ? "now" : "never" });
  const started = useRef<number | null>(null);

  // One press in the list counts once.
  useEffect(() => chooseToAdd(null), []);
  useEffect(() => {
    if (install && !added) return;
    // One run per press; strict mode mounts twice and must not install twice.
    if (started.current === run.n) return;
    started.current = run.n;
    const allowInstall = run.install !== "never";
    setView({ kind: run.install === "now" ? "installing" : "checking" });
    void getServiceReady({
      check: async () => {
        const result = await serviceReadinessAction(connectorKey);
        return result.state === "install" && !allowInstall ? { state: "blocked" } : result;
      },
      checkFirst: run.install !== "now",
      install: (latestTarget) => {
        const target = latestTarget ?? install;
        if (!target) return Promise.resolve({ ok: false });
        setView({ kind: "installing" });
        return installConnectorAction(target.connectorId, target.digest);
      },
      needsInstall: run.install === "now" && install !== null,
      onChecking: () => setView({ kind: "checking" }),
    }).then((outcome: GettingReadyOutcome) => {
      if (outcome.kind === "blocked") {
        // Back to the page's own state: if support must be installed, the refresh offers Add again;
        // otherwise the person can check again rather than wait on a page that never changes.
        setAdded(false);
        setView({ kind: "unconfirmed" });
        router.refresh();
      } else if (outcome.kind === "ready") {
        if (outcome.href === addSourceHref(connectorKey)) router.refresh();
        else router.replace(outcome.href);
      } else setView(outcome);
    });
  }, [added, connectorKey, install, router, run]);

  const retry = useCallback(
    () => setRun({ n: run.n + 1, install: view.kind === "unconfirmed" ? "never" : "if-needed" }),
    [run.n, view.kind],
  );
  const add = useCallback(() => {
    setAdded(true);
    setRun({ n: run.n + 1, install: "now" });
  }, [run.n]);
  const idle = install !== null && !added;
  return <GettingReadyBody name={name} onRetry={idle ? add : retry} view={idle ? { kind: "idle" } : view} />;
}
