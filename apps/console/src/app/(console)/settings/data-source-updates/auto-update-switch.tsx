"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState, useTransition } from "react";
import { Row, RowGroup } from "../../components/row.tsx";
import { Switch } from "../../components/switch.tsx";
import {
  AUTO_UPDATE_SWITCH_FAILED,
  AUTO_UPDATE_SWITCH_HINT,
  AUTO_UPDATE_SWITCH_LABEL,
} from "../../lib/connector-auto-update-words.ts";
import { setAutoUpdateAction } from "../../sources/add/connector-install-actions.ts";

/** "Install updates on their own": on for a new install, and for an existing one that never set it. */
export function AutoUpdateSwitch({ enabled: initial }: { enabled: boolean }) {
  const [enabled, setEnabled] = useState(initial);
  const [failed, setFailed] = useState(false);
  const [pending, startTransition] = useTransition();
  return (
    <RowGroup>
      <div data-testid="auto-update-switch">
        <Row
          control={
            <Switch
              checked={enabled}
              disabled={pending}
              label={AUTO_UPDATE_SWITCH_LABEL}
              onChange={(next) => {
                setFailed(false);
                startTransition(async () => {
                  const result = await setAutoUpdateAction(next);
                  if (result.ok) setEnabled(result.enabled);
                  else setFailed(true);
                });
              }}
            />
          }
          name={AUTO_UPDATE_SWITCH_LABEL}
        >
          <p>{AUTO_UPDATE_SWITCH_HINT}</p>
          {failed ? <p role="alert">{AUTO_UPDATE_SWITCH_FAILED}</p> : null}
        </Row>
      </div>
    </RowGroup>
  );
}
