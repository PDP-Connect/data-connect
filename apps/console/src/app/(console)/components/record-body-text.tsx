// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import Markdown from "react-markdown";

// Use the same CommonMark parser as Ask. Do not render source HTML, embedded
// images, or source-supplied link destinations in a record.
const displayed = [
  "a", "blockquote", "br", "code", "em",
  "li", "ol", "p", "pre", "strong", "ul",
];

const components = {
  a: ({ children }: { children?: ReactNode }) => <>{children}</>,
  // Markdown converts fence info into a class. Record text neither labels
  // code nor highlights it based on arbitrary connector-supplied info.
  code: ({ children }: { children?: ReactNode }) => <code>{children}</code>,
};

export function RecordBodyText({ text }: { text: string }) {
  // Plain imported text keeps its original line breaks and punctuation.
  if (!text.includes("*") && !text.includes("_") && !text.includes("`") && !text.includes("~~~")) {
    return <p className="rr-g-record-text">{text}</p>;
  }
  return (
    <div className="rr-g-record-text">
      <Markdown allowedElements={displayed} components={components} unwrapDisallowed>
        {text}
      </Markdown>
    </div>
  );
}
