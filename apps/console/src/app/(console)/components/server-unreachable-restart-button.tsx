"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Button } from "./button.tsx";

export function ServerUnreachableRestartButton({ onRestart }: { onRestart: () => void }) {
  return (
    <Button className="mt-3" onClick={onRestart} tone="filled" type="button">
      Restart DataConnect
    </Button>
  );
}
