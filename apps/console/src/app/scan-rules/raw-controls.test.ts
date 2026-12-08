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
    "<a href={'https://' + host}>Help</a>",
    "<a href={('https://' + host)}>Help</a>",
    "<a href={\"http\" + \"s://example.com\"}>Help</a>",
    "<a {...{ target: '_blank' }} href={href}>Help</a>",
    "<a {...{ target: '_blank' }}>Help</a>",
    "<a href='/x' {...{ ['target']: '_blank' }}>Help</a>",
    "<a target={'_' + 'blank'} href={href}>Help</a>",
    "<input type='hidden' {...{ type: 'search' }} />",
    "<input type='hidden' type={kind} />",
    "<input type='hidden' {...{ type }} />",
    "<input type={prefix + 'hidden'} />",
  ]) {
    assert.equal(rule.violations(sample, path).length, 1, sample);
  }
});

test("source: shared controls, local anchors, comments, and native hidden and choice inputs remain valid", () => {
  for (const sample of [
    "<Button />",
    "<Input type='search' />",
    "<Select />",
    "<Textarea />",
    "<OpenExternalLink href='https://example.com' />",
    "<input type='hidden' />",
    "<input type={'radio'} />",
    "<input type='checkbox' />",
    "<a href='/settings'>Settings</a>",
    "<a href={'/' + page}>Settings</a>",
    "<a href='/x' {...{ target: '_self' }}>Settings</a>",
    "<a target='_blank' {...{ target: '_self' }} href='/x'>Settings</a>",
    "<input type='search' {...{ type: 'hidden' }} />",
    "<input {...{ type: 'checkbox' }} />",
    "<input type={'hid' + 'den'} />",
    "<main>{/* <button>Save</button> */}</main>",
    "const example = '<input />';",
  ]) {
    assert.deepEqual(rule.violations(sample, path), [], sample);
  }
});

test("source: the raw-control homes are the existing Input and Select", () => {
  assert.ok(rule.exempt?.["reference-implementation/vendor/operator-ui/src/ui/input.tsx"]);
  assert.ok(rule.exempt?.["apps/console/src/components/ui/select.tsx"]);
  assert.ok(!Object.keys(rule.exempt ?? {}).some(file => /\/(?:text|select)-input\.tsx$/u.test(file)));
});
