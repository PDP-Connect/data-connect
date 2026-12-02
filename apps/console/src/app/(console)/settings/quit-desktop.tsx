"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Button } from "../components/button.tsx";
import { Row } from "../components/row.tsx";

export function quitDataConnect() {
  window.location.assign(new URL("/__desktop/quit", window.location.origin).toString());
}

export function QuitDesktop({ quit = quitDataConnect }: { quit?: () => void }) {
  return (
    <Row
      action={<Button onClick={quit} tone="outlined" type="button">Quit DataConnect</Button>}
      name="DataConnect keeps running when you close this window, so syncs and your assistant keep working."
    />
  );
}
