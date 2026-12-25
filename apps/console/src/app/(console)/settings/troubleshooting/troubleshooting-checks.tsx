// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { type ReactNode, useState } from "react";
import type { ServerInputs } from "../../components/deployment-readiness-rows.ts";
import { RowGroup } from "../../components/row.tsx";
import { ServerChecks } from "../../deployment/server-checks.tsx";
import type { DesktopRestartOffer } from "../desktop-restart.ts";
import { RemoteAccessSetting, type RemoteAccessCheckStatus } from "../remote-access-setting.tsx";

export function TroubleshootingChecks({ appVersion, children, desktop, inputs, restart }: {
  appVersion: string;
  children: ReactNode;
  desktop: boolean;
  inputs: ServerInputs;
  restart: DesktopRestartOffer;
}) {
  const [remoteAccessCheck, setRemoteAccessCheck] = useState<RemoteAccessCheckStatus>();
  return (
    <>
      {/* The result comes first. Remote access reports its own check up to it, so it can sit below. */}
      <ServerChecks desktop={desktop} inputs={inputs} remoteAccessCheck={remoteAccessCheck} />
      <RowGroup label="Remote access">
        <RemoteAccessSetting appVersion={appVersion} onCheckStatus={setRemoteAccessCheck} restart={restart} technical />
      </RowGroup>
      {children}
    </>
  );
}
