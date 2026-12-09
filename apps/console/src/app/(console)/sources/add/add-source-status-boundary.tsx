// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { type ComponentProps, Suspense, use, useEffect, useState } from "react";
import { ADD_SOURCE_COPY } from "./add-source-list-model.ts";
import { AddSourceList, AddSourceLoadFailed } from "./add-source-list.tsx";

type ListProps = ComponentProps<typeof AddSourceList>;
export type AddSourceStatusModel =
  | { kind: "ready"; model: ListProps["model"] }
  | { kind: "unavailable" }
  | { kind: "read-failed" };

type CompleteModel = Promise<AddSourceStatusModel>;

function StatusDelivery({ complete, apply }: { complete: CompleteModel; apply: (value: AddSourceStatusModel) => void }) {
  // Only this sibling suspends. Real framework redirects still reach Next's normal boundary.
  const value = use(complete);
  useEffect(() => { apply(value); }, [value, apply]);
  return null;
}

/** Apply the optional status result without remounting the authorized list or resetting its search. */
export function AddSourceStatusBoundary({ completeModel, model, pendingModel, ...props }: ListProps & {
  completeModel?: CompleteModel;
  pendingModel: ListProps["model"] | null;
}) {
  const [resolved, setResolved] = useState<{ read: CompleteModel; value: AddSourceStatusModel }>();
  const result = completeModel !== undefined && resolved?.read === completeModel ? resolved.value : undefined;
  const shown = result ? result.kind === "ready" ? result.model : model : pendingModel ?? model;
  if (result?.kind === "read-failed") return <AddSourceLoadFailed retryToken={props.retryToken} />;
  return <>
    {pendingModel && !result && !shown.catalogLoading && !shown.catalogTransientlyUnavailable
      ? <p className="rr-g-second" role="status">{ADD_SOURCE_COPY.catalogLoading}</p> : null}
    <AddSourceList {...props} model={shown} />
    {completeModel && !result ? (
      <Suspense fallback={null}>
        <StatusDelivery complete={completeModel} apply={(value) => setResolved({ read: completeModel, value })} />
      </Suspense>
    ) : null}
  </>;
}
