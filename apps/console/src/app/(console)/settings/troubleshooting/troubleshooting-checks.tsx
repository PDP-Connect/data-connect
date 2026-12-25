// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { type ReactNode, useState } from "react";
import type { ServerInputs } from "../../components/deployment-readiness-rows.ts";
import { CheckPage, type Crumb } from "../../components/page-kinds.tsx";
import { RowGroup } from "../../components/row.tsx";
import { ServerChecks } from "../../deployment/server-checks.tsx";
import type { DesktopRestartOffer } from "../desktop-restart.ts";
import { RemoteAccessSetting, type RemoteAccessCheckStatus } from "../remote-access-setting.tsx";

export function TroubleshootingChecks({ appVersion, desktop, inputs, restart, trail, before, support, children }: {
  appVersion: string;
  desktop: boolean;
  /** Null when the server's checks could not be read. */
  inputs: ServerInputs | null;
  restart: DesktopRestartOffer;
  trail: readonly Crumb[];
  /** What happened before these checks: a failed load, or the answer to an action. */
  before?: ReactNode;
  /** "Copy details for support", under the headline. */
  support?: ReactNode;
  /** The closed "Technical details": what a person never needs in order to act. */
  children: ReactNode;
}) {
  // It has not answered yet, so the headline must not say that everything works.
  const [remoteAccessCheck, setRemoteAccessCheck] = useState<RemoteAccessCheckStatus>("checking");
  const [details, setDetails] = useState<HTMLDivElement | null>(null);
  return (
    <CheckPage technicalFold={<><div className="rr-g-group" ref={setDetails} />{children}</>} title="Troubleshooting" trail={trail}>
      {before}
      {/* The result comes first. Remote access reports its own check up to it, so it can sit below. */}
      {inputs ? <ServerChecks desktop={desktop} inputs={inputs} remoteAccessCheck={remoteAccessCheck} underHeadline={support} /> : support}
      {/* Only what went wrong is said here; a group with nothing to say is not drawn (grammar.css). */}
      <RowGroup id="troubleshooting-remote-access" label="Remote access">
        <RemoteAccessSetting appVersion={appVersion} detailsTarget={details} onCheckStatus={setRemoteAccessCheck} restart={restart} technical />
      </RowGroup>
    </CheckPage>
  );
}
