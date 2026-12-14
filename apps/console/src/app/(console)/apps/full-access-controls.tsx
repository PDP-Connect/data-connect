"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { IcDialog, IcDialogBackdrop, IcDialogPopup, IcDialogPortal, IcDialogTitle } from "@pdpp/brand-react";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { usePersonDate } from "../history/person-date-context.tsx";
import { madeDate } from "../deployment/tokens/token-model.ts";
import { Button } from "../components/button.tsx";
import { Row, RowGroup } from "../components/row.tsx";
import { FULL_ACCESS, SCRIPT_OR_TOOL } from "./app-access-words.ts";
import { APP_ACCESS_REMOVAL_FAILED } from "./app-action-words.ts";
import type { FullAccessToken } from "./full-access.ts";
import { removeFullAccess } from "./remove-full-access.ts";

export function FullAccessControls({ name, tokens, returnToList = false }: {
  name: string;
  tokens: readonly FullAccessToken[];
  returnToList?: boolean;
}) {
  const { language, zone } = usePersonDate();
  const router = useRouter();
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function remove(token: FullAccessToken) {
    setBusy(true);
    setFailed(false);
    try {
      if (!(await removeFullAccess(token))) {
        setFailed(true);
        return;
      }
      setSelected(null);
      if (returnToList && tokens.length === 1) router.replace("/apps");
      else router.refresh();
    } finally {
      setBusy(false);
    }
  }
  return (
    <RowGroup label={FULL_ACCESS}>
      {tokens.map((token) => (
        <Row key={token.id} name={SCRIPT_OR_TOOL} second={madeDate(token.createdAt, zone, language)}
          action={<Button tone="outlined" onClick={() => { setFailed(false); setSelected(token.id); }}>Remove</Button>}>
          {selected === token.id ? (
            <IcDialog open onOpenChange={(open) => { if (!open && !busy) setSelected(null); }}>
              <IcDialogPortal>
                <IcDialogBackdrop />
                <IcDialogPopup presentation="sheet">
                  <IcDialogTitle>Remove this full access for {name}?</IcDialogTitle>
                  {failed ? <p role="alert">{APP_ACCESS_REMOVAL_FAILED}</p> : null}
                  <div className="rr-g-buttons">
                    <Button tone="danger" disabled={busy} onClick={() => void remove(token)}>Remove full access</Button>
                    <Button tone="outlined" disabled={busy} onClick={() => setSelected(null)}>Cancel</Button>
                  </div>
                </IcDialogPopup>
              </IcDialogPortal>
            </IcDialog>
          ) : null}
        </Row>
      ))}
    </RowGroup>
  );
}
