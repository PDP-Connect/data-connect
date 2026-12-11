// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, describe } from "node:test";
import { fileURLToPath } from "node:url";
import { RECOVERY_ACTIONS } from "../runtime/connector-gap-bounding.ts";
import { startServer } from "../server/index.ts";
import { TEST_PRE_REGISTERED_PUBLIC_CLIENTS } from "./fixtures/demo-clients.ts";
import {
  MINIMAL_MANIFEST,
  asRuntimeError,
  closeServer,
  createTestConnector,
  fetchJson,
  knownGapsOf,
  requireRunId,
  runTestConnector,
  setupConnector,
  startTestServer,
  closeTrackedTestServers,
  type RuntimeRunConnectorError,
  type TimelineBody,
} from "./collection-profile.fixture.ts";

// Module-scope so lint/performance/useTopLevelRegex is satisfied for the
// recovery_hint protocol-violation and spec-conformance assertions below —
// these are shared, not per-call-site literals.
const INVALID_RECOVERY_HINT_MESSAGE_PATTERN = /invalid DONE\.error\.recovery_hint/;

const SPEC_TYPESCRIPT_BLOCK_PATTERN = /```typescript\n([\s\S]*?)\n```/;

const SPEC_RECOVERY_ACTION_UNION_PATTERN = /type RecoveryAction =\s*([\s\S]*?);/;

const SPEC_QUOTED_ACTION_PATTERN = /'([a-z_]+)'/g;

const SPEC_SKIP_RESULT_MEMBER_PATTERN = /type:\s*'SKIP_RESULT';[\s\S]*?\}/;

const SPEC_SKIP_RESULT_RECOVERY_HINT_PATTERN = /recovery_hint\?:\s*RecoveryHint/;

const SPEC_DONE_MEMBER_PATTERN = /type:\s*'DONE';[\s\S]*?\}/;

const SPEC_DONE_RECOVERY_HINT_PATTERN = /error\?:\s*\{[^}]*recovery_hint\?:\s*RecoveryHint[^}]*\}/;

const SPEC_DONE_CODE_PATTERN = /error\?:\s*\{[^}]*code\?:\s*string[^}]*\}/;

const SPEC_CAUSE_VS_ACTION_PATTERN =
  /`code` and `recovery_hint` answer different questions[\s\S]{0,400}MUST NOT infer one from the other/;

const SPEC_FAIL_CLOSED_PATTERN = /MUST reject the enclosing message \(fail closed\)/;

// Matches the prose "Action vocabulary: `a`, `b`, ..." sentence (spec
// §Recovery hints) so it can be pinned against RECOVERY_ACTIONS independently
// of the TypeScript union — the spec states the vocabulary twice (prose +
// type) and both copies must agree with the runtime.
const SPEC_ACTION_VOCABULARY_PROSE_PATTERN = /Action vocabulary:\s*([^\n]+)/;

const SPEC_PROSE_ACTION_NAME_PATTERN = /`([a-z_]+)`/g;

// Strips `//`-style line comments before scanning a TS union for quoted
// members, so a commented-out ghost entry (e.g. `// deprecated: 'foo'`)
// cannot be counted as a live vocabulary member.
const TS_LINE_COMMENT_PATTERN = /\/\/.*$/gm;

describe("Collection Profile conformance", () => {
  after(closeTrackedTestServers);

  // Oracle: Collection Profile Section 5.11. The DONE.error.recovery_hint is a
  // connector claim. `refresh_credentials` never holds in this version, so the gap's
  // action is `unknown`. The connector's own message stays visible (Section 5.11,
  // last paragraph). Plausible defect caught: a connector hint becomes an owner
  // prompt or runtime action. Backend: memory profile, child process.
  test(
    "pre-progress ChatGPT failure keeps the connector message and gates its refresh_credentials hint to unknown",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, {
        ...MINIMAL_MANIFEST,
        connector_id: "chatgpt",
      });

      const { connectorPath, cleanup } = createTestConnector([
        {
          error: {
            code: "credential_rejected",
            message:
              "chatgpt_preprogress_failure: refresh_credentials: chatgpt_session_failed: apiFetch got 401 on GET /conversation/abc (auth - not retryable)",
            recovery_hint: "refresh_credentials",
            retryable: false,
          },
          records_emitted: 0,
          status: "failed",
          type: "DONE",
        },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "failed");
        assert.equal(result.records_emitted, 0);
        assert.notDeepEqual(result.known_gaps, [], "pre-progress failure must not persist empty known_gaps");
        assert.ok(result.known_gaps, "expected known_gaps on the terminal result");
        const runFailedGap = result.known_gaps.find((gap) => gap.kind === "run_failed");
        assert.ok(runFailedGap, `expected run_failed known gap, got ${JSON.stringify(result.known_gaps)}`);
        assert.equal(runFailedGap.reason, "connector_reported_failed");
        assert.equal(runFailedGap.recovery_hint?.action, "unknown");
        // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
        assert.match(runFailedGap.message ?? "", /chatgpt_preprogress_failure: refresh_credentials:/);

        const asUrl = `http://localhost:${asPort}`;
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected a failedEvent timeline event to be present");
        assert.equal(failedEvent.data.reason, "connector_reported_failed");
        const failedKnownGaps = knownGapsOf(failedEvent);
        assert.notDeepEqual(failedKnownGaps, [], "terminal timeline must include durable known gaps");
        assert.equal(failedKnownGaps[0]?.recovery_hint?.action, "unknown");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "recovery_hint is a provider-neutral channel: an arbitrary connector id is gated identically (manual_action_required -> unknown)",
    async () => {
      // Oracle: Section 5.11. `manual_action_required` never holds in this version,
      // so the gate yields `unknown` for any connector id. Provider neutrality is
      // still the property under test: a connector id ChatGPT's normalizer has never
      // seen ("acme-crm"), with a `code` and message sharing nothing with ChatGPT's,
      // must get the same gated result as ChatGPT's identical hint. Plausible defect
      // caught: a provider-specific allowlist letting one connector's hint through.
      const server = await startServer({
        asPort: 0,
        dbPath: ":memory:",
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: 0,
      });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, {
        ...MINIMAL_MANIFEST,
        connector_id: "acme-crm",
      });

      const { connectorPath, cleanup } = createTestConnector([
        {
          error: {
            code: "acme_verification_wall",
            message: "acme_crm_verification_wall: owner must complete an in-app verification step",
            recovery_hint: "manual_action_required",
            retryable: false,
          },
          records_emitted: 0,
          status: "failed",
          type: "DONE",
        },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "failed");
        const runFailedGap = result.known_gaps?.find((gap) => gap.kind === "run_failed");
        assert.ok(runFailedGap, `expected run_failed known gap, got ${JSON.stringify(result.known_gaps)}`);
        assert.equal(runFailedGap.recovery_hint?.action, "unknown");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test(
    "runtime rejects a malformed DONE.error.recovery_hint as a protocol violation (fail closed)",
    async () => {
      // An out-of-vocabulary recovery_hint is not silently dropped or trusted —
      // the whole DONE is rejected as a protocol violation, same as any other
      // malformed connector-declared field (see the sibling SKIP_RESULT test).
      const server = await startServer({
        asPort: 0,
        dbPath: ":memory:",
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: 0,
      });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, {
        ...MINIMAL_MANIFEST,
        connector_id: "acme-crm",
      });

      const { connectorPath, cleanup } = createTestConnector([
        {
          error: {
            message: "acme_crm_unexpected_shutdown: worker process exited",
            recovery_hint: "acme_totally_made_up_action",
            retryable: false,
          },
          records_emitted: 0,
          status: "failed",
          type: "DONE",
        },
      ]);

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.match(capturedError.message, INVALID_RECOVERY_HINT_MESSAGE_PATTERN);
            return true;
          }
        );
        assert.ok(capturedError, "expected a rejection carrying the protocol-violation error");
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test("spec-collection-profile.md's recovery_hint vocabulary and wire fields match the runtime", () => {
    // Pins spec-collection-profile.md's normative TypeScript types against the
    // real RECOVERY_ACTIONS vocabulary (connector-gap-bounding.ts) and the
    // real wire shape (DONE.error / SKIP_RESULT), so recovery_hint cannot
    // silently drift out of the docs — or out of the runtime — unnoticed.
    const specPath = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "spec-collection-profile.md");
    const specText = readFileSync(specPath, "utf8");

    function requiredMatch(text: string, pattern: RegExp, description: string): RegExpMatchArray {
      const matchResult = text.match(pattern);
      assert.ok(matchResult, description);
      return matchResult;
    }

    function requiredGroup(matchResult: RegExpMatchArray, groupIndex: number, description: string): string {
      const group = matchResult[groupIndex];
      assert.ok(group, description);
      return group;
    }

    const typesBlockMatch = requiredMatch(
      specText,
      SPEC_TYPESCRIPT_BLOCK_PATTERN,
      "expected a ```typescript code block in spec-collection-profile.md"
    );
    const typesBlock = requiredGroup(typesBlockMatch, 1, "expected a captured typescript block body");

    const actionUnionMatch = requiredMatch(
      typesBlock,
      SPEC_RECOVERY_ACTION_UNION_PATTERN,
      "expected a `type RecoveryAction = ...` union in the spec's TypeScript types"
    );
    const actionUnionText = requiredGroup(actionUnionMatch, 1, "expected a captured RecoveryAction union body");
    // Strip commented-out members before scanning: a ghost entry like
    // `// deprecated: 'foo'` must never be counted as live vocabulary.
    const liveActionUnionText = actionUnionText.replace(TS_LINE_COMMENT_PATTERN, "");
    const specActions = new Set(
      Array.from(liveActionUnionText.matchAll(SPEC_QUOTED_ACTION_PATTERN)).map((m) => m[1] as string)
    );
    assert.deepEqual(
      specActions,
      RECOVERY_ACTIONS,
      "spec-collection-profile.md's RecoveryAction union must list exactly the runtime's RECOVERY_ACTIONS vocabulary"
    );

    const [proseVocabularySentence] = requiredMatch(
      specText,
      SPEC_ACTION_VOCABULARY_PROSE_PATTERN,
      "expected an 'Action vocabulary: ...' sentence in spec-collection-profile.md's Recovery hints section"
    );
    const proseActions = new Set(
      Array.from(proseVocabularySentence.matchAll(SPEC_PROSE_ACTION_NAME_PATTERN)).map((m) => m[1] as string)
    );
    assert.deepEqual(
      proseActions,
      RECOVERY_ACTIONS,
      "spec-collection-profile.md's prose 'Action vocabulary' sentence must list exactly the runtime's RECOVERY_ACTIONS vocabulary (it must stay in sync with the TypeScript union, not just describe a stale copy)"
    );

    const [skipResultBlock] = requiredMatch(
      typesBlock,
      SPEC_SKIP_RESULT_MEMBER_PATTERN,
      "expected a SKIP_RESULT member in the spec's ConnectorMessage union"
    );
    assert.match(
      skipResultBlock,
      SPEC_SKIP_RESULT_RECOVERY_HINT_PATTERN,
      "spec-collection-profile.md's SKIP_RESULT type must declare recovery_hint"
    );

    const [doneBlock] = requiredMatch(
      typesBlock,
      SPEC_DONE_MEMBER_PATTERN,
      "expected a DONE member in the spec's ConnectorMessage union"
    );
    assert.match(
      doneBlock,
      SPEC_DONE_RECOVERY_HINT_PATTERN,
      "spec-collection-profile.md's DONE.error type must declare recovery_hint"
    );
    assert.match(doneBlock, SPEC_DONE_CODE_PATTERN, "spec-collection-profile.md's DONE.error type must declare code");

    assert.match(
      specText,
      SPEC_CAUSE_VS_ACTION_PATTERN,
      "spec-collection-profile.md must state code and recovery_hint are independent (cause vs. action)"
    );
    assert.match(
      specText,
      SPEC_FAIL_CLOSED_PATTERN,
      "spec-collection-profile.md must state an invalid recovery_hint is a protocol violation"
    );
  });

  // Oracle: Section 5.5 forbids inferring a connector-requested action from message
  // text, and Section 5.11 says a connector's retryable claim is not runtime retry
  // authority. This DONE.error is connector text ("Protocol error ... session
  // closed") with no runtime record behind it, so the runtime must not retry from it.
  // The runtime's own retry policy is covered by the structured-transport tests in
  // scheduler.test.ts (`scheduler retries runtime ...`). Plausible defect caught: a
  // substring match on connector text starting an automatic retry.
  test(
    "pre-progress browser profile attach race in connector text is not a runtime retry (Section 5.5, 5.11)",
    async () => {
      const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, {
        ...MINIMAL_MANIFEST,
        connector_id: "chatgpt",
      });

      const { connectorPath, cleanup } = createTestConnector([
        {
          error: {
            message:
              "chatgpt_preprogress_failure: runtime_exception: could not open browser profile: Protocol error (Network.setCacheDisabled): Internal server error, session closed.",
            retryable: false,
          },
          records_emitted: 0,
          status: "failed",
          type: "DONE",
        },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "failed");
        assert.ok(result.known_gaps, "expected known_gaps on the terminal result");
        const runFailedGap = result.known_gaps.find((gap) => gap.kind === "run_failed");
        assert.ok(runFailedGap, `expected run_failed known gap, got ${JSON.stringify(result.known_gaps)}`);
        assert.equal(runFailedGap.reason, "connector_reported_failed");
        assert.equal(runFailedGap.recovery_hint?.action, "unknown");
        assert.equal(runFailedGap.recovery_hint?.retryable, false);

        const asUrl = `http://localhost:${asPort}`;
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected a failedEvent timeline event to be present");
        const retryableKnownGaps = knownGapsOf(failedEvent);
        assert.equal(retryableKnownGaps[0]?.recovery_hint?.action, "unknown");
        assert.equal(retryableKnownGaps[0]?.recovery_hint?.retryable, false);
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  // Gate matrix for DONE.error.recovery_hint (Collection Profile Section 5.11). Oracle:
  // the spec's predicate table. In this version only `not_retriable` and `unknown`
  // hold, so every other hint, present or absent, gates to `unknown`. A connector's
  // `retryable` flag and its message text never authorize an action or a retry.
  // Plausible defects caught: (a) an explicit connector hint winning over the gate,
  // (b) connector CDP/session text restoring an infrastructure retry, (c) a connector
  // retryable flag starting an automatic retry. The runtime's own retry policy for
  // runtime-observed failures is tested elsewhere (scheduler.test.ts). Backend:
  // memory profile, child process per case.
  const SESSION_CLOSED_MESSAGE =
    "chatgpt_preprogress_failure: runtime_exception: could not open browser profile: Protocol error (Network.setCacheDisabled): Internal server error, session closed.";

  const RECOVERY_HINT_PRECEDENCE_CASES = [
    {
      connectorErrorOverrides: { recovery_hint: "manual_action_required" },
      expectedAction: "unknown",
      expectedRetryable: false,
      message: "acme_crm_login_expired: session revoked",
      name: "explicit manual_action_required hint is an unapproved suggestion and gates to unknown over benign message text",
    },
    {
      connectorErrorOverrides: { recovery_hint: "refresh_credentials" },
      expectedAction: "unknown",
      expectedRetryable: false,
      message: SESSION_CLOSED_MESSAGE,
      name: "explicit refresh_credentials hint is not authorized and gates to unknown even when the message matches the runtime's CDP/session-closed infrastructure text",
    },
    {
      connectorErrorOverrides: { recovery_hint: "manual_action_required" },
      expectedAction: "unknown",
      expectedRetryable: false,
      message: SESSION_CLOSED_MESSAGE,
      name: "explicit manual_action_required hint is an unapproved suggestion and gates to unknown even when the message matches the runtime's CDP/session-closed infrastructure text",
    },
    {
      connectorErrorOverrides: {},
      expectedAction: "unknown",
      expectedRetryable: false,
      message: SESSION_CLOSED_MESSAGE,
      name: "absent hint with the same CDP/session-closed text gates to unknown: connector text never restores a runtime retry",
    },
    {
      connectorErrorOverrides: {},
      expectedAction: "unknown",
      expectedRetryable: false,
      message: "acme_crm_unexpected_shutdown: worker process exited",
      name: "absent hint with a connector retryable:true claim gates to unknown: the claim never starts a retry",
      retryableFlag: true,
    },
    {
      // Absent hint, retryable:false, and a message that matches no infrastructure
      // text. The gate yields the non-retryable `unknown` action, never a retry.
      connectorErrorOverrides: {},
      expectedAction: "unknown",
      expectedRetryable: false,
      message: "acme_crm_worker_halted: subprocess ended before completion",
      name: "absent hint with a non-retryable, non-infrastructure failure falls through to the non-retryable unknown default",
    },
  ] as const;

  for (const testCase of RECOVERY_HINT_PRECEDENCE_CASES) {
    // biome-ignore lint/performance/noAwaitInLoops: Sequential test setup and assertion order is intentional.
    test(`recovery_hint gate: ${testCase.name}`, async () => {
      const server = await startServer({
        asPort: 0,
        dbPath: ":memory:",
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: 0,
      });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, {
        ...MINIMAL_MANIFEST,
        connector_id: "acme-crm",
      });

      const { connectorPath, cleanup } = createTestConnector([
        {
          error: {
            message: testCase.message,
            retryable: "retryableFlag" in testCase ? testCase.retryableFlag : false,
            ...testCase.connectorErrorOverrides,
          },
          records_emitted: 0,
          status: "failed",
          type: "DONE",
        },
      ]);

      try {
        const result = await runTestConnector({
          collectionMode: "full_refresh",
          connectorId,
          connectorPath,
          manifest: MINIMAL_MANIFEST,
          onInteraction: async () => ({}),
          ownerToken,
          persistState: true,
          rsUrl: `http://localhost:${rsPort}`,
          state: null,
        });

        assert.equal(result.status, "failed");
        assert.ok(result.known_gaps, "expected known_gaps on the terminal result");
        const runFailedGap = result.known_gaps.find((gap) => gap.kind === "run_failed");
        assert.ok(runFailedGap, `expected run_failed known gap, got ${JSON.stringify(result.known_gaps)}`);
        assert.equal(runFailedGap.recovery_hint?.action, testCase.expectedAction);
        if (testCase.expectedRetryable !== undefined) {
          assert.equal(runFailedGap.recovery_hint?.retryable, testCase.expectedRetryable);
        }

        const asUrl = `http://localhost:${asPort}`;
        const { body: runTimeline } = await fetchJson<TimelineBody>(
          `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
        );
        const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
        assert.ok(failedEvent, "expected a failedEvent timeline event to be present");
        const failedKnownGaps = knownGapsOf(failedEvent);
        assert.equal(failedKnownGaps[0]?.recovery_hint?.action, testCase.expectedAction);
      } finally {
        cleanup();
        await closeServer(server);
      }
    });
  }

  test(
    "recovery_hint precedence: malformed hint fails closed even when the message matches the runtime's infrastructure text",
    async () => {
      const server = await startServer({
        asPort: 0,
        dbPath: ":memory:",
        preRegisteredPublicClients: TEST_PRE_REGISTERED_PUBLIC_CLIENTS,
        quiet: true,
        rsPort: 0,
      });
      const { asPort, rsPort } = server;
      const { ownerToken, connectorId } = await setupConnector(server, asPort, {
        ...MINIMAL_MANIFEST,
        connector_id: "acme-crm",
      });

      const { connectorPath, cleanup } = createTestConnector([
        {
          error: {
            message: SESSION_CLOSED_MESSAGE,
            recovery_hint: "acme_totally_made_up_action",
            retryable: false,
          },
          records_emitted: 0,
          status: "failed",
          type: "DONE",
        },
      ]);

      try {
        let capturedError: RuntimeRunConnectorError | undefined;
        await assert.rejects(
          runTestConnector({
            collectionMode: "full_refresh",
            connectorId,
            connectorPath,
            manifest: MINIMAL_MANIFEST,
            onInteraction: async () => ({}),
            ownerToken,
            persistState: true,
            rsUrl: `http://localhost:${rsPort}`,
            state: null,
          }),
          (err) => {
            capturedError = asRuntimeError(err);
            assert.match(capturedError.message, INVALID_RECOVERY_HINT_MESSAGE_PATTERN);
            return true;
          }
        );
        assert.ok(
          capturedError,
          "expected a rejection carrying the protocol-violation error, not a silently retried run"
        );
      } finally {
        cleanup();
        await closeServer(server);
      }
    }
  );

  test("connector_error.code survives to connector_error_code on the terminal run.failed event", async () => {
    // Proves the DONE.error.code -> connector_error.code -> spine
    // connector_error_code wire is intact end-to-end. The managed-surface
    // lifecycle (reference-implementation-runtime capability) reads this
    // typed code — never connector_error.message — to decide whether a
    // managed dynamic surface needs recycling. This is a plain connector
    // DONE.error.code (not the browser-launch attach-race path, which is
    // exercised in packages/polyfill-connectors); it only proves the
    // runtime's generic code passthrough, independent of any specific code
    // value.
    const server = await startTestServer({ asPort: 0, dbPath: ":memory:", quiet: true, rsPort: 0 });
    const { asPort, rsPort } = server;
    const { ownerToken, connectorId } = await setupConnector(server, asPort, {
      ...MINIMAL_MANIFEST,
      connector_id: "chatgpt",
    });

    const { connectorPath, cleanup } = createTestConnector([
      {
        error: {
          code: "browser_surface_attach_exhausted",
          message: "could not open browser profile: attach-session race exhausted its retry budget",
          retryable: true,
        },
        records_emitted: 0,
        status: "failed",
        type: "DONE",
      },
    ]);

    try {
      const result = await runTestConnector({
        collectionMode: "full_refresh",
        connectorId,
        connectorPath,
        manifest: MINIMAL_MANIFEST,
        onInteraction: async () => ({}),
        ownerToken,
        persistState: true,
        rsUrl: `http://localhost:${rsPort}`,
        state: null,
      });

      assert.equal(result.status, "failed");
      assert.equal(result.connector_error?.code, "browser_surface_attach_exhausted");

      const asUrl = `http://localhost:${asPort}`;
      const { body: runTimeline } = await fetchJson<TimelineBody>(
        `${asUrl}/_ref/runs/${encodeURIComponent(requireRunId(result))}/timeline`
      );
      const failedEvent = (runTimeline.data || []).find((event) => event.event_type === "run.failed");
      assert.ok(failedEvent, "expected a failedEvent timeline event to be present");
      assert.equal(failedEvent.data.connector_error_code, "browser_surface_attach_exhausted");
    } finally {
      cleanup();
      await closeServer(server);
    }
  });
});
