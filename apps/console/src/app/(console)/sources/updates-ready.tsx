// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import Link from "next/link";
import { use } from "react";
import { buttonClass } from "../components/button.tsx";
import { Row } from "../components/row.tsx";
import { packagesCopy } from "../settings/packages/package-rows-model.ts";
import type { UpdatesReadyModel } from "./updates-ready-model.ts";

type UpdateRead = Promise<UpdatesReadyModel | null | "unavailable">;

export function UpdatesReadySlot({
  demoModel,
  updates,
}: {
  demoModel?: UpdatesReadyModel | null;
  updates?: UpdateRead;
}) {
  if (demoModel) return <UpdatesReady model={demoModel} />;
  return updates ? <ResolvedUpdates updates={updates} /> : null;
}

function ResolvedUpdates({ updates }: { updates: UpdateRead }) {
  const model = use(updates);
  if (model === "unavailable") return <p className="rr-s-update-read-failed" role="alert">{packagesCopy.readFailed} <Link className="rr-g-inline" href="/settings/data-source-updates">{packagesCopy.viewUpdates}</Link></p>;
  return model ? <UpdatesReady model={model} /> : null;
}

function UpdatesReady({ model }: { model: UpdatesReadyModel }) {
  return (
    <Row
      className="rr-s-update-notice"
      action={<Link className={buttonClass()} href="/settings/data-source-updates">{packagesCopy.viewUpdates}</Link>}
      name={packagesCopy.heading}
      second={packagesCopy.availableFor(model.serviceCount)}
      testId="updates-ready"
    />
  );
}
