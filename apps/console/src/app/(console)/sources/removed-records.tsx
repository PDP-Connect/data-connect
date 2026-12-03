// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

/**
 * Records that stayed stored after the person removed their connection.
 *
 * Explore lists live connections only, so these records are on no list. This
 * block says so, per service, and offers the three things a person can do:
 * look at them, keep them, or delete them. Delete asks first, in the same
 * inline confirmation the page uses for removing a data source.
 */

import Link from "next/link";
import { useActionState, useState } from "react";
import { Button, buttonClass } from "../components/button.tsx";
import { PendingButton } from "../components/pending-button.tsx";
import {
  countWord,
  type RemovedConnectionService,
  removedRecordsLine,
  removedRecordsPhrase,
} from "../lib/removed-connection-records-model.ts";
import {
  deleteRemovedRecordsAction,
  keepRemovedRecordsAction,
  type RemovedRecordsResult,
} from "./removed-records-actions.ts";

export const REMOVED_LOOK_LABEL = "Look at them";
export const REMOVED_KEEP_LABEL = "Keep";
export const REMOVED_DELETE_LABEL = "Delete";

/** Where "Look at them" goes: the records view for that service's removed connections. */
export function removedRecordsHref(connectorId: string): string {
  return `/explore/removed?service=${encodeURIComponent(connectorId)}`;
}

export function RemovedRecords({ services, interactive = true }: { services: readonly RemovedConnectionService[]; interactive?: boolean }) {
  if (services.length === 0) return null;
  return (
    <section aria-label="Records from connections you removed" className="rr-s-removed" data-testid="removed-records">
      {services.map((service) => (
        <RemovedRecordsLine interactive={interactive} key={service.connectorId} service={service} />
      ))}
    </section>
  );
}

function RemovedRecordsLine({ service, interactive }: { service: RemovedConnectionService; interactive: boolean }) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [keepResult, keep] = useActionState<RemovedRecordsResult | undefined, FormData>(keepRemovedRecordsAction, undefined);
  return (
    <div className="rr-s-removed__service" data-kept={service.kept ? "true" : "false"} data-testid="removed-records-line">
      <p className="rr-s-removed__line">{removedRecordsLine(service)}</p>
      <div className="rr-s-removed__actions">
        <Link className={buttonClass({ tone: "outlined" })} href={removedRecordsHref(service.connectorId)}>{REMOVED_LOOK_LABEL}</Link>
        {service.kept ? null : (
          <form action={keep}>
            <input name="connector_id" type="hidden" value={service.connectorId} />
            <PendingButton disabled={!interactive} pendingLabel="Saving…" tone="outlined" type="submit">{REMOVED_KEEP_LABEL}</PendingButton>
          </form>
        )}
        <Button disabled={!interactive} onClick={() => setConfirmingDelete(true)} tone="danger" type="button">{REMOVED_DELETE_LABEL}</Button>
      </div>
      {keepResult?.ok === false ? <p role="alert">Could not save the choice. Nothing was changed.</p> : null}
      {confirmingDelete ? <DeleteCeremony onCancel={() => setConfirmingDelete(false)} service={service} /> : null}
    </div>
  );
}

function DeleteCeremony({ service, onCancel }: { service: RemovedConnectionService; onCancel: () => void }) {
  const [confirmed, setConfirmed] = useState(false);
  const [result, submit] = useActionState<RemovedRecordsResult | undefined, FormData>(deleteRemovedRecordsAction, undefined);
  return (
    <form action={submit} aria-label="Confirm delete" className="rr-s-confirm" data-testid="removed-records-delete-ceremony">
      <input name="connector_id" type="hidden" value={service.connectorId} />
      <p>This deletes {removedRecordsPhrase(service)} for good. Your live data sources and their records are not touched.</p>
      <label>
        <input checked={confirmed} name="confirm_delete" onChange={(event) => setConfirmed(event.currentTarget.checked)} type="checkbox" value="yes" /> Delete these records for good.
      </label>
      {result?.ok === false ? <p role="alert">Could not delete the records. Nothing was deleted.</p> : null}
      <div className="rr-s-confirm__actions">
        <Button onClick={onCancel} tone="outlined" type="button">Cancel</Button>
        <PendingButton disabled={!confirmed} pendingLabel="Deleting…" tone="danger" type="submit">{result?.ok === false ? "Try again" : `Delete ${countWord(service.recordCount, "record", "records")}`}</PendingButton>
      </div>
    </form>
  );
}
