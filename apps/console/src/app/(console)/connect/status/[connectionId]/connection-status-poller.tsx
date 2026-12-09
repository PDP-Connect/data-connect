// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { Button } from "../../../components/button.tsx";
import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";
import { type ConnectionPollDecision, nextConnectionPoll } from "./connect-status-poll.ts";

export function ConnectionStatusPoller({ decision }: { readonly decision: ConnectionPollDecision }) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [poll, setPoll] = useState({ failed: 0, tick: 0 });
  const next = nextConnectionPoll(decision, poll.failed);

  useEffect(() => {
    if (!next.refresh || isPending) {
      return;
    }
    const timer = window.setTimeout(() => {
      setPoll({ failed: next.failed, tick: poll.tick + 1 });
      startTransition(() => router.refresh());
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [isPending, next.failed, next.refresh, poll.tick, router, startTransition]);

  if (!decision.enabled || !decision.unavailable || next.refresh || isPending) {
    return null;
  }

  return (
    <div>
      <p role="status">We couldn’t check this sync. Automatic checks are paused.</p>
      <Button tone="link" type="button" onClick={() => {
        setPoll({ failed: 0, tick: poll.tick + 1 });
        startTransition(() => router.refresh());
      }}>Try again</Button>
    </div>
  );
}
