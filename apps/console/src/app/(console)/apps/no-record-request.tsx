// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "../components/pending-button.tsx";
import { TaskPage } from "../components/page-kinds.tsx";
import { NO_RECORD_REQUEST_LINE, NO_RECORD_REQUEST_REMOVE } from "./no-record-request-words.ts";

/**
 * What a person sees after pressing Allow on a request from an app this server has no record of. There is nothing to
 * allow, so the one choice is to remove the request. What the server answered goes under Technical details, as it came.
 */
export function NoRecordRequestPage({
  approvalId,
  denyAction,
  serverAnswer,
}: {
  approvalId: string;
  denyAction: (formData: FormData) => void | Promise<void>;
  serverAnswer: string;
}) {
  return (
    <TaskPage
      submit={
        <form action={denyAction}>
          <input name="approval_id" type="hidden" value={approvalId} />
          <input name="kind" type="hidden" value="consent" />
          <input name="deny_confirmation" type="hidden" value="yes" />
          <PendingButton tone="outlined" size="large" type="submit" pendingLabel="Working…">
            {NO_RECORD_REQUEST_REMOVE}
          </PendingButton>
        </form>
      }
      technicalFold={<p><bdi>{serverAnswer}</bdi></p>}
      title="This request can’t be approved"
    >
      <p role="alert">{NO_RECORD_REQUEST_LINE}</p>
    </TaskPage>
  );
}
