"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useEffect, useState } from "react";

const SLOW_LOAD_MS = 8000;

export function SlowLoadNotice() {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), SLOW_LOAD_MS);
    return () => clearTimeout(timer);
  }, []);

  return (
    <p className={slow ? "pdpp-body text-muted-foreground" : "sr-only"} role="status">
      {slow ? "This is taking longer than usual." : null}
    </p>
  );
}
