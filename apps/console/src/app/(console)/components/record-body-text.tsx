// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";
import Markdown from "react-markdown";
import { recordWebUrl } from "@pdpp/display";
import { RecordWebLink } from "./record-web-link.tsx";

// Use the same CommonMark parser as Ask. Do not render source HTML, embedded
// images, or link destinations inside Markdown.
const displayed = [
  "a", "blockquote", "br", "code", "em", "h1", "h2", "h3", "h4", "h5", "h6",
  "li", "ol", "p", "pre", "strong", "ul",
];

const components = {
  h1: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  a: ({ children }: { children?: ReactNode }) => <>{children}</>,
  // Markdown converts fence info into a class. Record text neither labels
  // code nor highlights it based on arbitrary connector-supplied info.
  code: ({ children }: { children?: ReactNode }) => <code>{children}</code>,
  // A long line scrolls inside its block (grammar.css), so the block takes focus: arrow keys reach the
  // rest of the line, as a swipe does.
  pre: ({ children }: { children?: ReactNode }) => <pre tabIndex={0}>{children}</pre>,
};

export function RecordBodyText({ text, markdown }: { text: string; markdown?: boolean | undefined }) {
  const url = recordWebUrl(text);
  if (url) {
    return <p className="rr-g-record-text"><RecordWebLink href={url.href} host={url.host} /></p>;
  }
  // Plain imported text keeps its original line breaks and punctuation.
  if (!markdown) {
    return <p dir="auto" className="rr-g-record-text">{text}</p>;
  }
  return (
    <div dir="auto" className="rr-g-record-text">
      <Markdown allowedElements={displayed} components={components} unwrapDisallowed>
        {text}
      </Markdown>
    </div>
  );
}
