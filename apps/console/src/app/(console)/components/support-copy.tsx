"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { DATACONNECT_PRODUCT_IDENTITY } from "@pdpp/brand-react/product-identity";
import { useState } from "react";
import { Button } from "./button.tsx";
import { type SupportKind, buildSupportClipboard } from "./support-details.ts";
/** Takes a kind and an error id, never text: see support-details.ts. */
export function SupportCopy({ kind, digest, tone = "outlined" }: { kind: SupportKind; digest?: string | undefined; tone?: "outlined" | "quiet" }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  async function copy() {
    try { await navigator.clipboard.writeText(buildSupportClipboard({ kind, digest, pathname: window.location.pathname, version: DATACONNECT_PRODUCT_IDENTITY.version })); setState("copied"); }
    catch { setState("failed"); }
  }
  return <div className="grid justify-items-start gap-1"><Button tone={tone} onClick={copy}>{state === "copied" ? "Copied" : "Copy details for support"}</Button>{state === "failed" ? <p role="status">Copying did not work. Allow clipboard access and try again.</p> : null}</div>;
}
