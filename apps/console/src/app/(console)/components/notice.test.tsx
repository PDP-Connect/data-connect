// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { Notice } from "./notice.tsx";

test("warning preserves the rejected-records box; it adds a polite status role", () => {
  // app/(console)/syncs/[runId]/rejected-records-section.tsx:41–46; no role at the source.
  const content = <div><h3 className="pdpp-eyebrow">Rejected records</h3></div>;
  const handBuilt = renderToStaticMarkup(
    <section className="mb-8 rounded-md border border-[color:var(--warning)]/35 bg-[color:var(--warning-wash)]/45 px-4 py-3 shadow-[inset_3px_0_0_0_var(--warning)]">{content}</section>,
  );
  const notice = renderToStaticMarkup(<Notice tone="warning">{content}</Notice>);
  assert.equal(notice, handBuilt.replace(/^<section[^>]*>/, (opening) => opening.slice(0, -1) + ' role="status">'));
});

test("danger preserves the failure diagnosis box; it adds the urgent alert role", () => {
  // app/(console)/syncs/[runId]/technical-page.tsx:890–894; no role at the source.
  const title = (
    <header className="mb-2 flex items-baseline justify-between gap-4">
      <h3 className="pdpp-eyebrow">Failure diagnosis</h3>
      <span className="pdpp-caption text-muted-foreground">Runtime message</span>
    </header>
  );
  const content = <p>Details</p>;
  const handBuilt = renderToStaticMarkup(
    <section className="mb-8 rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 shadow-[inset_3px_0_0_0_color-mix(in_oklab,var(--destructive)_60%,transparent)]">{title}{content}</section>,
  );
  const notice = renderToStaticMarkup(<Notice tone="danger" title={title}>{content}</Notice>);
  assert.equal(notice, handBuilt.replace(/^<section[^>]*>/, (opening) => opening.slice(0, -1) + ' role="alert">'));
});

test("neutral preserves the startup box, status role and content/action order", () => {
  // app/(console)/components/server-starting.tsx:19–30; poller emits no box markup.
  const title = <h2 className="pdpp-title">Starting up</h2>;
  const content = <p className="pdpp-body mt-1 text-muted-foreground">The data service is warming up.</p>;
  const action = (
    <button className="pdpp-caption mt-3 inline-block underline underline-offset-2 hover:text-foreground" type="button">Reload</button>
  );
  const handBuilt = renderToStaticMarkup(
    <div className="rounded-r-md border border-l-4 border-l-border px-4 py-3" role="status">{title}{content}{action}</div>,
  );
  assert.equal(renderToStaticMarkup(<Notice tone="neutral" title={title} action={action}>{content}</Notice>), handBuilt);
  assert.equal(
    renderToStaticMarkup(<Notice tone="neutral" className="mt-4" title={title} action={action}>{content}</Notice>),
    handBuilt.replace('py-3"', 'py-3 mt-4"'),
  );
});
