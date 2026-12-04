// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeConnectorResult } = require('./runner-compat.cjs');

function reportedClass(error) {
  const result = normalizeConnectorResult({ success: false, error }, { requestedScopes: ['example.records'] });
  return result.errors[0].errorClass;
}

test('a selector failure with a longer numeric item ID is not rate limited', () => {
  assert.equal(reportedClass('selector failed for item 14290'), 'selector_error');
});
test('status 429 and textual rate-limit descriptions still ask for backoff', () => {
  assert.equal(reportedClass('HTTP 429: retry later'), 'rate_limited');
  assert.equal(reportedClass('too many requests'), 'rate_limited');
});
