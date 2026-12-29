"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useActionState } from "react";
import { Button } from "../../components/button.tsx";
import { answerRequestedDeletionsAction } from "./requested-deletions-action.ts";

export function RequestedDeletionsAnswer({ connectionId, decisionId }: { connectionId: string; decisionId: string }) {
  const [error, submit, pending] = useActionState(answerRequestedDeletionsAction, null);
  return (
    <form action={submit}>
      <input name="connection_id" type="hidden" value={connectionId} />
      <input name="decision_id" type="hidden" value={decisionId} />
      <div className="rr-g-buttons">
        <Button disabled={pending} name="answer" tone="outlined" type="submit" value="keep">Keep them</Button>
        <Button disabled={pending} name="answer" tone="outlined" type="submit" value="remove">Remove them</Button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
    </form>
  );
}
