// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { Text } from "@pdpp/brand-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { use, useState, useTransition } from "react";
import { runUpdatesSequentially } from "./updates-ready-action.ts";
import { formatUpdateResult, type UpdatesReadyModel } from "./updates-ready-model.ts";
import { Button } from "../components/button.tsx";

export function UpdatesReadySlot({
  demoModel,
  initialResult,
  interactive,
  updates,
}: {
  demoModel?: UpdatesReadyModel | null;
  initialResult?: string | null;
  interactive: boolean;
  updates?: Promise<UpdatesReadyModel | null | "unavailable">;
}) {
  if (demoModel) {
    return <UpdatesReady initialResult={initialResult} interactive={interactive} model={demoModel} />;
  }
  if (!updates) return null;
  return <ResolvedUpdates initialResult={initialResult} interactive={interactive} updates={updates} />;
}

function ResolvedUpdates({
  initialResult,
  interactive,
  updates,
}: {
  initialResult?: string | null;
  interactive: boolean;
  updates: Promise<UpdatesReadyModel | null | "unavailable">;
}) {
  const model = use(updates);
  if (model === "unavailable") return <p role="alert">Could not check for data source updates. Reload this page to try again.</p>;
  return model ? <UpdatesReady initialResult={initialResult} interactive={interactive} model={model} /> : null;
}

function UpdatesReady({
  initialResult,
  interactive,
  model,
}: {
  initialResult?: string | null;
  interactive: boolean;
  model: UpdatesReadyModel;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<{ failed: boolean; text: string } | null>(
    initialResult ? { failed: true, text: initialResult } : null
  );

  function updateAll() {
    setResult(null);
    startTransition(async () => {
      const { updateConnectorAction } = await import("./add/connector-install-actions.ts");
      const outcomes = await runUpdatesSequentially(model.kinds, updateConnectorAction);
      setResult({ failed: outcomes.some((outcome) => !outcome.ok), text: formatUpdateResult(outcomes) });
      router.refresh();
    });
  }

  return (
    <aside className="rr-s-updates-ready" data-testid="updates-ready" role="status">
      <Text as="p"><strong>Updates are ready</strong> for {model.namesText}. <Link href={model.seeChangesHref}>See what changes</Link></Text>
      {model.counted ? (
        <details className="group text-[13px]">
          <summary className="min-h-11 cursor-pointer text-muted-foreground underline decoration-dotted underline-offset-4">
            <span className="group-open:hidden">Show them</span>
            <span className="hidden group-open:inline">Hide them</span>
          </summary>
          <ul className="mt-1 grid gap-1">
            {model.names.map((name) => <li key={name}>{name}</li>)}
          </ul>
        </details>
      ) : null}
      <div className="rr-s-updates-ready__action">
        {/* Lead decision (list-pictures 6): the page's only filled button is "Add a data source". */}
        <Button tone="outlined" disabled={!interactive || pending} onClick={updateAll} type="button">
          {pending ? "Updating…" : model.buttonLabel}
        </Button>
        {result ? (
          <span aria-live="polite" className={result.failed ? "text-destructive" : "text-muted-foreground"} role={result.failed ? "alert" : "status"}>
            {result.text}
          </span>
        ) : null}
      </div>
    </aside>
  );
}
