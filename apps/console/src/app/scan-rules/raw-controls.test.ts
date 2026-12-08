// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { defineScanRule } from "../../lib/source-scan.ts";
import { rule } from "./raw-controls.rule.ts";

const path = "apps/console/src/app/example.tsx";
defineScanRule(rule);

test("source: raw controls report real JSX and direct external navigation", () => {
  for (const sample of [
    "<button>Save</button>",
    "<input />",
    "<input type='search' />",
    "<input type={'password'} />",
    "<input type={kind} />",
    "<textarea />",
    "<select><option>One</option></select>",
    "<a href='http://example.com'>Help</a>",
    "<a href={'https://example.com'}>Help</a>",
    "<a href={`https://${host}`}>Help</a>",
    "<a target={'_blank'} href={href}>Help</a>",
  ]) {
    assert.equal(rule.violations(sample, path).length, 1, sample);
  }
});

test("source: shared controls, local anchors, comments, and native hidden and choice inputs remain valid", () => {
  for (const sample of [
    "<Button />",
    "<TextInput type='search' />",
    "<SelectInput />",
    "<Textarea />",
    "<OpenExternalLink href='https://example.com' />",
    "<input type='hidden' />",
    "<input type={'radio'} />",
    "<input type='checkbox' />",
    "<a href='/settings'>Settings</a>",
    "<main>{/* <button>Save</button> */}</main>",
    "const example = '<input />';",
  ]) {
    assert.deepEqual(rule.violations(sample, path), [], sample);
  }
});
