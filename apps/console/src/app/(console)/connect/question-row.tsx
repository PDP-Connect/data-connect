// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
"use client";
import { Row } from "../components/row.tsx";
import { Button } from "../components/button.tsx";
import { useCopyAddress } from "./use-copy-address.ts";
export function QuestionRow({ question }: { question: string }) {
  const { copied, error, copy } = useCopyAddress(question);
  return (
    <Row
      name={question}
      second={error ? "Copy did not work. Select the question and copy it." : undefined}
      action={
        <Button tone="outlined" onClick={() => void copy()}>
          {copied ? "Copied" : "Copy"}
        </Button>
      }
    />
  );
}
