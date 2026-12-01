"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Button } from "../components/button.tsx";


/** Apps segment error boundary. Keep this client component free of server-only imports. */

export default function GrantsError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <div className="grid gap-3 py-8">
      <p className="rr-g-text-body text-foreground">Apps could not be loaded.</p>
      <Button tone="outlined" onClick={reset} type="button">Try again</Button>
    </div>
  );
}
