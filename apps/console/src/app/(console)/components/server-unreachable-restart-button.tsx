"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Button } from "./button.tsx";
import { useEffect, useRef, useState, type ReactNode } from "react";

const RESTART_TIMEOUT_MS = 15_000;

export function ServerUnreachableActions({ children }: { children: ReactNode }) {
  return <div className="mt-3 flex flex-wrap items-center gap-3">{children}</div>;
}

export function ServerUnreachableRestartButton({ onRestart }: { onRestart: () => void }) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const deadline = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (deadline.current !== null) clearTimeout(deadline.current);
  }, []);

  function restart() {
    if (deadline.current !== null) return;
    setPending(true);
    setFailed(false);
    const restore = () => {
      if (deadline.current !== null) clearTimeout(deadline.current);
      deadline.current = null;
      setPending(false);
      setFailed(true);
    };
    deadline.current = setTimeout(restore, RESTART_TIMEOUT_MS);
    try {
      onRestart();
    } catch {
      restore();
    }
  }

  return (
    <div>
      <Button disabled={pending} onClick={restart} tone="filled" type="button">
        {pending ? "Restarting…" : "Restart DataConnect"}
      </Button>
      <span aria-live="polite" className="pdpp-caption ml-2" role="status">
        {pending ? "Restarting DataConnect" : failed ? "Restart did not complete. Try again or quit and reopen DataConnect." : ""}
      </span>
    </div>
  );
}
