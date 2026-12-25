// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
const assert = require('node:assert/strict');

const { classifyConnectorResult } = require('./result-classifier.cjs');
const {
  normalizeConnectorResult,
  resolveHeadlessResumeUrl,
} = require('./runner-compat.cjs');

function makeLegacyPayload(overrides = {}) {
  return {
    timestamp: '2026-04-21T18:00:00.000Z',
    version: '1.0.0-playwright',
    platform: 'linkedin',
    exportSummary: {
      count: 1,
      label: 'items',
    },
    'linkedin.profile': {
      headline: 'Builder',
    },
    ...overrides,
  };
}

function run() {
  assert.equal(
    resolveHeadlessResumeUrl({
      resumeUrl: 'https://github.com/settings/profile',
      currentUrl: 'https://github.com/',
    }),
    'https://github.com/settings/profile',
  );

  assert.equal(
    resolveHeadlessResumeUrl({
      resumeUrl: 'about:blank',
      currentUrl: 'https://www.instagram.com/example/',
    }),
    'https://www.instagram.com/example/',
  );

  assert.equal(
    resolveHeadlessResumeUrl({
      currentUrl: 'chrome://settings',
    }),
    'about:blank',
  );

  const normalizedWrappedSuccess = normalizeConnectorResult(
    {
      success: true,
      data: makeLegacyPayload(),
    },
    {
      requestedScopes: ['linkedin.profile'],
    },
  );
  assert.deepEqual(normalizedWrappedSuccess.requestedScopes, ['linkedin.profile']);
  assert.deepEqual(normalizedWrappedSuccess.errors, []);
  assert.equal(
    classifyConnectorResult(normalizedWrappedSuccess, {
      expectedRequestedScopes: ['linkedin.profile'],
    }).outcome,
    'success',
  );

  const normalizedStringDetails = normalizeConnectorResult(
    makeLegacyPayload({
      exportSummary: {
        count: 1,
        label: 'items',
        details: 'x',
      },
    }),
    {
      requestedScopes: ['linkedin.profile'],
    },
  );
  assert.deepEqual(normalizedStringDetails.requestedScopes, ['linkedin.profile']);
  assert.deepEqual(normalizedStringDetails.errors, []);
  assert.equal(
    classifyConnectorResult(normalizedStringDetails, {
      expectedRequestedScopes: ['linkedin.profile'],
    }).outcome,
    'success',
  );
  assert.deepEqual(normalizedStringDetails.exportSummary.details, { text: 'x' });

  const normalizedArrayDetails = normalizeConnectorResult(
    makeLegacyPayload({
      exportSummary: {
        count: 2,
        label: 'items',
        details: ['2 orders', '1 refund'],
      },
    }),
    {
      requestedScopes: ['linkedin.profile'],
    },
  );
  assert.deepEqual(normalizedArrayDetails.exportSummary.details, {
    items: ['2 orders', '1 refund'],
  });
  assert.equal(
    classifyConnectorResult(normalizedArrayDetails, {
      expectedRequestedScopes: ['linkedin.profile'],
    }).outcome,
    'success',
  );

  const normalizedFailure = normalizeConnectorResult(
    {
      success: false,
      error: 'Login requires a headed browser or requestInput support.',
    },
    {
      requestedScopes: ['instagram.profile'],
    },
  );
  const failureClassification = classifyConnectorResult(normalizedFailure, {
    expectedRequestedScopes: ['instagram.profile'],
  });
  assert.equal(failureClassification.outcome, 'failure');
  assert.equal(failureClassification.errorClass, 'auth_failed');

  const legacyErrorClass = (error) => {
    const normalized = normalizeConnectorResult(
      { success: false, error },
      { requestedScopes: ['github.profile'] },
    );
    return classifyConnectorResult(normalized, {
      expectedRequestedScopes: ['github.profile'],
    }).errorClass;
  };
  for (const error of [
    'authorization failed',
    'please authorize',
    'login_required',
    'auth_expired',
    'needs_login',
    'Sign in to continue',
    'wrong password',
    '2FA code',
  ]) {
    assert.equal(legacyErrorClass(error), 'auth_failed', `expected auth_failed for ${JSON.stringify(error)}`);
  }
  for (const error of ['author name missing', 'authored by', 'authority unavailable']) {
    assert.notEqual(legacyErrorClass(error), 'auth_failed', `expected no auth_failed for ${JSON.stringify(error)}`);
  }
  assert.equal(legacyErrorClass('log ingestion rate limit'), 'rate_limited', 'a word that only starts with "log in" is not a sign-in failure');
  assert.equal(legacyErrorClass('Log in to continue'), 'auth_failed');
  for (const error of ['HTTP 429', 'status_429', 'request failed (429)', '429: slow down', 'Too Many Requests']) {
    assert.equal(legacyErrorClass(error), 'rate_limited', `expected rate_limited for ${JSON.stringify(error)}`);
  }
  assert.equal(legacyErrorClass('selector failed for item sku429b'), 'selector_error', '429 inside a name is not a status');
  assert.equal(legacyErrorClass('timed out opening order 1429077'), 'timeout', '429 inside a number is not a status');

  const malformedLegacySuccess = normalizeConnectorResult(
    {
      success: true,
      data: null,
    },
    {
      requestedScopes: ['github.profile'],
    },
  );
  const malformedClassification = classifyConnectorResult(malformedLegacySuccess, {
    expectedRequestedScopes: ['github.profile'],
  });
  assert.equal(malformedClassification.outcome, 'failure');
  assert.equal(malformedClassification.errorClass, 'runtime_error');
}

run();
console.log('runner-compat tests passed');
