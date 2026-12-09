// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { Row } from "../components/row.tsx";
import { Button } from "../components/button.tsx";
import { useCopyFeedback } from "../components/copy-field.tsx";
export function QuestionRow({ question }: { question: string }) {
  const { buttonLabel, failure, copy } = useCopyFeedback(question);
  return (
    <Row
      name={question}
      second={failure ? <span role="status">{failure}</span> : undefined}
      action={
        <Button aria-label={`${buttonLabel}: ${question}`} tone="outlined" onClick={() => void copy()}>
          {buttonLabel}
        </Button>
      }
    />
  );
}
