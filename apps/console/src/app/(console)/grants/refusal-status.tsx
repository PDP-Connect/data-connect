// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";

import { approvalRefused } from "@pdpp/display";
import { useEffect } from "react";

export function RefusalStatus({ approvalId, name, refusedByOwner }: {
  approvalId: string;
  name: string;
  refusedByOwner: boolean;
}) {
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.pathname !== "/grants" || url.searchParams.get("refused_request") !== approvalId) return;
    url.searchParams.delete("refused_request");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }, [approvalId]);

  return <span className="wrap-anywhere" role="status">{approvalRefused(name, refusedByOwner)}</span>;
}
