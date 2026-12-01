"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { Button } from "../../components/button.tsx";
import { gettingReadyCopy } from "./connect-copy.ts";

/** Refresh the server-rendered setup plan after an unavailable read. */
export function RetrySourceSetup({
  label = gettingReadyCopy.checkAgain,
  tone = "outlined",
}: {
  label?: string;
  tone?: "outlined" | "plain";
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const refresh = () => startTransition(() => router.refresh());
  if (tone === "plain") {
    return (
      <button className="inline-flex min-h-11 items-center rr-g-second text-primary underline-offset-4 hover:underline" disabled={pending} onClick={refresh} type="button">
        {pending ? "Checking…" : label}
      </button>
    );
  }
  return (
    <Button tone="outlined" disabled={pending} onClick={refresh} type="button">
      {pending ? "Checking…" : label}
    </Button>
  );
}
