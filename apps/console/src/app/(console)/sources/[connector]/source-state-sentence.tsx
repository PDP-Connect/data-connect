// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { recordsKept } from "@pdpp/display/standing-words";
import { LiveRunStatus } from "../../components/live-run-status.tsx";
import { SourceStatusText } from "@/app/(console)/components/source-status-text.tsx";
import type { SourceStateSentence, SourceStatusWords } from "../../lib/source-status-words.ts";

export function SourceStateSentenceText({
  connectionId,
  sentence,
  status,
}: {
  connectionId: string;
  sentence: SourceStateSentence;
  status: SourceStatusWords;
}) {
  const [statusSentence, secondText] = status.row === 8
    ? splitAfterFirstSentence(sentence.text)
    : [sentence.text, null];
  return (
    <p
      data-source-id={connectionId}
      data-status-row={status.row}
      data-source-words={status.words}
      data-source-action={status.action?.label ?? ""}
      data-testid="source-state-sentence"
    >
      <LiveRunStatus active={status.row === 11}>
        <SourceStatusText className={status.tone === "attention" ? "" : "!text-foreground"} textSize="body" status={{ ...status, words: statusSentence }} />
      </LiveRunStatus>
      {secondText ? <><span> </span><span className="block pdpp-body text-muted-foreground">{secondText}</span></> : null}
      {sentence.slot === "what_is_kept_and_what_set_up_again_does" ? (
        <span className="block pdpp-body text-muted-foreground">
          Future syncing stops. {recordsKept("en-US")} Set up again starts a new setup for this data source.
        </span>
      ) : null}
    </p>
  );
}

function splitAfterFirstSentence(value: string): [string, string | null] {
  const end = value.indexOf(". ");
  return end < 0 ? [value, null] : [value.slice(0, end + 1), value.slice(end + 2)];
}
