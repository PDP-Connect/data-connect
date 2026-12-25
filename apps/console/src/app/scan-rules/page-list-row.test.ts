// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./page-list-row.rule.ts";

defineScanRule(rule);

const count = (source: string) => rule.violations(source, "apps/console/src/example.tsx").length;

test("source: page-list-row finds a divided list, a table and a raw list item", () => {
  assert.equal(count(`<ul className="divide-y"><Row /></ul>`), 1);
  assert.equal(count(`<table><tbody /></table>`), 1);
  // The question before removing access for several apps: app names in a plain list.
  assert.equal(count(`<ul>{chosen.map(app => <li key={app.id}>{app.name} · {app.place}</li>)}</ul>`), 1);
  // Reading view: keyed step groups and record entries are still entity rows.
  assert.equal(count(`<ol>{items.map(item => item.steps ? <li key={item.id}>{item.steps.map(step => <p key={step.id}>{step.text}</p>)}</li> : <li key={item.id} id={\`record-\${item.id}\`}>{item.text}</li>)}</ol>`), 2);
  assert.equal(count(`<ul>{rows.map(row => <li>{row.name}</li>)}</ul>`), 1);
  assert.equal(count(`<ul>{rows.map(row => <li><a href={row.href}>Open item</a></li>)}</ul>`), 1);
});

test("source: page-list-row passes a Row, including one inside a semantic li", () => {
  assert.equal(count(`<Row><tablet /></Row>`), 0);
  assert.equal(count(`<ul>{apps.map(app => <li key={app.id}><Row name={app.name} /></li>)}</ul>`), 0);
  assert.equal(count(`<ul><li><div><RecordRow entry={entry} /></div></li></ul>`), 0);
  assert.equal(count("// <li>One</li> in a comment\n<div />"), 0);
});

test("source: page-list-row leaves an ordinary prose bullet or step list alone", () => {
  assert.equal(count(`<ul><li>One</li><li>Two</li></ul>`), 0);
  assert.equal(count(`<ol><li><strong>Open</strong> Settings.</li><li><p>Choose <a href="/sources">Data sources</a>.</p><ul><li>Use the existing account.</li></ul></li></ol>`), 0);
});

test("source: page-list-row allows an explicitly marked list of disclosure sentences", () => {
  const items = `{sentences.map(sentence => <li key={sentence}>{sentence}</li>)}`;
  assert.equal(count(`<ul data-prose="">${items}</ul>`), 0);
  assert.equal(count(`<ul>${items}</ul>`), 1);
  assert.equal(count(`<ul data-prose=""><li>{row.name}</li></ul>`), 1);
});

test("source: page-list-row exempts only the exact authored Connect steps, not entities or divided wrappers", () => {
  const connect = "apps/console/src/app/(console)/connect/connect-page.tsx";
  const steps = `
<ol className="rr-g-steps">
  {assistant.steps.map((step) => (
    <li key={step}>{step.replace("address above", "address below")}</li>
  ))}
</ol>`;
  assert.deepEqual(rule.violations(steps, connect), []);
  assert.equal(count(steps), 1);
  assert.equal(rule.violations(steps.replace("key={step}", "key={row.id}"), connect).length, 1);
  assert.equal(rule.violations(`<>${steps}${steps}\n</>`, connect).length, 2);
  assert.equal(rule.violations(`<>${steps}\n<ul>{apps.map(app => <li key={app.id}>{app.name}</li>)}</ul>\n</>`, connect).length, 1);
  assert.equal(rule.violations(`<>${steps}\n<ul className="divide-y"><Row /></ul>\n</>`, connect).length, 1);
});
