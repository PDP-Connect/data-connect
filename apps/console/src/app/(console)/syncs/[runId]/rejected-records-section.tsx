// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Caption, Eyebrow } from "@pdpp/brand-react";
import { countWords, formatCount } from "@pdpp/display/plain-words";
import { Callout } from "@pdpp/operator-ui/components/primitives";
import type { RecordRejectionReceiptPage, RunRecordOutcomes } from "../../lib/ref-client.ts";

const REJECTION_SENTENCES: Readonly<Record<string, string>> = {
  record_rejection_payload_too_large: "The record was too large for the server to accept.",
};

export function rejectionSentence(code: string): string {
  return REJECTION_SENTENCES[code] ?? "";
}

/**
 * Records the server rejected for good, and records the connector could not
 * account for. It shows the server's whole-run totals and one page of the run's
 * receipts; it computes nothing. `receipts` is null when the list was not read
 * or the read failed. A total the server did not report is not shown as zero.
 */
export function RejectedRecordsSection({
  language = "en-US",
  moreReceiptsHref,
  outcomes,
  receipts,
}: {
  language?: string;
  moreReceiptsHref: string | null;
  outcomes: RunRecordOutcomes | null;
  receipts: RecordRejectionReceiptPage | null;
}) {
  const rejected = outcomes?.permanently_rejected ?? null;
  const unaccounted = Object.entries(outcomes?.unaccounted_by_stream ?? {});
  const listedReceipts = receipts?.receipts ?? [];
  const showRejected = (rejected ?? 0) > 0 || listedReceipts.length > 0;
  if (!(showRejected || unaccounted.length > 0)) {
    return null;
  }
  return (
    <Callout className="mb-8" tone="warning">
      {showRejected ? (
        <div>
          <Eyebrow as="h3">Rejected records</Eyebrow>
          {rejected === null ? null : (
            <Caption as="p" className="text-muted-foreground">
              The server permanently rejected {countWords(rejected, { one: "record", other: "records" }, language)} in this run.
            </Caption>
          )}
          {receipts === null ? (
            <Caption as="p" className="mt-2 text-muted-foreground">The list of rejected records is unavailable.</Caption>
          ) : null}
          {listedReceipts.length > 0 ? (
            <ul className="mt-2 space-y-2">
              {listedReceipts.map((receipt) => (
                <li className="rounded-md border border-border/70 bg-background/70 px-3 py-2" key={receipt.receiptId}>
                  <Caption as="div" className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                    <span className="text-muted-foreground">Type of data:</span>
                    <code>{receipt.stream}</code>
                    {rejectionSentence(receipt.reasonCode) ? <span>{rejectionSentence(receipt.reasonCode)}</span> : null}
                    <span className="text-muted-foreground">Code:</span>
                    <code>{receipt.reasonCode}</code>
                    {receipt.firstInputIndex === null ? null : (
                      <>
                        <span className="text-muted-foreground">Place in the upload:</span>
                        <code>{receipt.firstInputIndex}</code>
                      </>
                    )}
                    {receipt.payloadBytes === null ? null : (
                      <>
                        <span className="text-muted-foreground">size</span>
                        <code>{formatCount(receipt.payloadBytes, language)} bytes</code>
                      </>
                    )}
                  </Caption>
                </li>
              ))}
            </ul>
          ) : null}
          {moreReceiptsHref ? (
            <Caption as="p" className="mt-2">
              <a className="text-muted-foreground underline underline-offset-2" href={moreReceiptsHref}>
                show more receipts →
              </a>
            </Caption>
          ) : null}
        </div>
      ) : null}
      {unaccounted.length > 0 ? (
        <div className={showRejected ? "mt-4" : undefined}>
          <Eyebrow as="h3">Unaccounted records</Eyebrow>
          <Caption as="p" className="text-muted-foreground">
            The connector reported records it could not account for. It reports counts only, so which records is not
            known.
          </Caption>
          <ul className="mt-2 space-y-2">
            {unaccounted.map(([stream, count]) => (
              <li className="rounded-md border border-border/70 bg-background/70 px-3 py-2" key={stream}>
                <Caption as="div" className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                  <span className="text-muted-foreground">Type of data:</span>
                  <code>{stream}</code>
                  <span className="text-foreground">{countWords(count, { one: "unaccounted record", other: "unaccounted records" }, language)}</span>
                </Caption>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </Callout>
  );
}
