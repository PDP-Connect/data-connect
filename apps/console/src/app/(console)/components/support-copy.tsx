"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { useState } from "react";
import { Button } from "./button.tsx";
import { buildSupportClipboard } from "./support-details.ts";
export function SupportCopy({ details, tone = "outlined" }: { details: string; tone?: "outlined" | "quiet" }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try { await navigator.clipboard.writeText(buildSupportClipboard({ details, pathname: window.location.pathname })); setState("copied"); }
    catch { setState("failed"); }
  }
  return <div className="grid justify-items-start gap-1"><Button tone={tone} onClick={copy}>{state === "copied" ? "Copied" : "Copy details for support"}</Button>{state === "failed" ? <p role="status">Copying did not work. Allow clipboard access and try again.</p> : null}</div>;
}
