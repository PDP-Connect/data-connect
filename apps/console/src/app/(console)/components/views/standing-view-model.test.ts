import { setupAttemptVisibility } from "../../lib/setup-attempt-visibility.ts";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime.js";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  DatasetSummary,
  GrantSummary,
  OwnerIssuedClient,
  PendingApproval,
  RefConnectionHealthSnapshot,
  RefConnectorSummary,
  RefRenderedVerdict,
  RefRequiredAction,
  TraceSummary,
} from "../../lib/ref-client.ts";
import { buildSyncsViewModel } from "../../syncs/syncs-model.ts";
import { sourceStatusWords } from "../../lib/source-status-words.ts";
import { sourceLastSyncAge } from "../../lib/schedule-words.ts";
import { toSourcesView } from "../../sources/sources-view-model.ts";
import { joinHuman } from "../../lib/join-human.ts";
import { buildDemoInputs, type DemoScenario } from "./standing-demo-data.ts";
import { homeActivityLine } from "./home-activity.ts";
import { newRecordsBadge } from "./home-copy.ts";
import { isRecentNeed, needingSince } from "./home-recent.ts";
import { NeedsBlock, StandingOverview } from "./standing-overview.tsx";
import {
  APPS_NOT_READ,
  buildHomeViewModel,
  grantReads,
  homeActivityApps,
  homeAppGroups,
  sourceNeedGroup,
  type HomeAppsReads,
  type HomeHrefs,
  type HomeInputs,
} from "./standing-view-model.ts";

const NOW = new Date("2026-11-24T12:00:00Z");
const SUCCESS = "2026-11-24T10:00:00.000Z";
/** The language and zone the Home tests word times in unless a test names its own. */
const PERSON = { language: "en-US", zone: 0 } as const;

const HREFS: HomeHrefs = {
  addSource: "/sources/add",
  approval: (id) => `/apps/approvals/${id}`,
  connect: "/connect",
  deployment: "/deployment",
  deploymentTokens: "/deployment/tokens",
  grant: (id) => `/apps/${id}`,
  grants: "/apps",
  source: (id) => `/sources/${id}`,
  sources: "/sources",
};

function health(overrides: Partial<RefConnectionHealthSnapshot> = {}): RefConnectionHealthSnapshot {
  return {
    axes: {
      attention: "none",
      coverage: "complete",
      freshness: "fresh",
      outbox: "idle",
    },
    badges: { stale: false, syncing: false },
    last_success_at: SUCCESS,
    next_action: null,
    next_attempt_at: null,
    reason_code: null,
    state: "healthy",
    unknown_reasons: [],
    ...overrides,
  };
}

function requiredAction(overrides: Partial<RefRequiredAction> = {}): RefRequiredAction {
  return {
    affects: [],
    audience: "owner",
    cta: "Finish this step",
    kind: "reauth",
    satisfied_when: { kind: "credential_present_and_unrejected" },
    surface: { kind: "provider_interaction" },
    target: { kind: "sync", run_id: "run-waiting" },
    terminal: false,
    urgency: "now",
    ...overrides,
  };
}

function verdict(
  label: RefRenderedVerdict["pill"]["label"] = "Healthy",
  actions: RefRequiredAction[] = [],
): RefRenderedVerdict {
  return {
    annotations: [],
    channel: "calm",
    detail: {},
    forward_statement: "The source is ready.",
    pill: {
      label,
      tone: label === "Healthy" || label === "Import complete" ? "green" : "amber",
    },
    progress: {
      gaps_drained_last_run: null,
      headline: "Current status.",
      last_refreshed_at: null,
      mode: "scheduled",
      records_committed_last_run: null,
      retained_records: null,
    },
    required_actions: actions,
    streams: [],
    trace: {},
  };
}

const HEALTHY_STATE = {
  evidence_as_of: SUCCESS,
  owner_of_state: "system" as const,
  posture: "observed" as const,
  resolver: "healthy" as const,
};

function statusSource(row: number, name: string, overrides: Partial<RefConnectorSummary> = {}): RefConnectorSummary {
  const sourceId = `source-${row}-${name.toLowerCase().replaceAll(" ", "-")}`;
  const base: RefConnectorSummary = {
    connection_health: health(),
    connection_id: sourceId,
    // Summaries carry the connector's own name; Home names rows by the shared rule.
    connector_display_name: name,
    connector_id: name.toLowerCase().replaceAll(" ", "-"),
    display_name: name,
    freshness: {},
    last_run: null,
    last_successful_run: null,
    manifest_version: null,
    next_action: null,
    owner_state: HEALTHY_STATE,
    rendered_verdict: verdict(),
    schedule: null,
    streams: [],
    total_records: 20,
  };
  const successfulRun = {
    event_count: 4,
    failure_reason: null,
    finished_at: SUCCESS,
    first_at: SUCCESS,
    last_at: SUCCESS,
    needs_input: false,
    object: "run_summary" as const,
    provider_id: null,
    run_id: `run-${sourceId}`,
    started_at: SUCCESS,
    status: "succeeded",
  };

  switch (row) {
    case 1:
      return {
        ...base,
        source_visibility: "archived",
        status: "paused",
        ...overrides,
      };
    case 2:
      return {
        ...base,
        revoked_at: SUCCESS,
        source_visibility: "setup_failed",
        ...overrides,
      };
    case 3:
      return {
        ...base,
        connector_implementation: {
          connector_id: base.connector_id,
          state: "not_installed",
        },
        status: "revoked",
        ...overrides,
      };
    case 4:
      return {
        ...base,
        connector_implementation: {
          connector_id: base.connector_id,
          state: "not_installed",
        },
        ...overrides,
      };
    case 5:
      return {
        ...base,
        terminal_setup_disposition: "unverified_missing_counts",
        ...overrides,
      };
    case 6:
      return {
        ...base,
        terminal_setup_disposition: "unverified_zero",
        ...overrides,
      };
    case 7:
      return {
        ...base,
        terminal_setup_disposition: "verified_empty",
        ...overrides,
      };
    case 8:
      return {
        ...base,
        owner_state: {
          ...HEALTHY_STATE,
          owner_of_state: "owner",
          resolver: "needs_owner",
        },
        rendered_verdict: verdict("Can’t collect", [requiredAction()]),
        ...overrides,
      };
    case 9:
      return {
        ...base,
        owner_state: {
          ...HEALTHY_STATE,
          owner_of_state: "owner",
          resolver: "setup_in_progress",
        },
        ...overrides,
      };
    case 10:
      return {
        ...base,
        owner_state: {
          ...HEALTHY_STATE,
          owner_of_state: "owner",
          resolver: "owner_paused",
        },
        status: "paused",
        ...overrides,
      };
    case 11:
      return {
        ...base,
        last_run: { ...successfulRun, finished_at: null, status: "started" },
        owner_state: { ...HEALTHY_STATE, resolver: "collecting" },
        ...overrides,
      };
    case 18:
      return {
        ...base,
        owner_state: { ...HEALTHY_STATE, resolver: "healthy" },
        rendered_verdict: verdict("Import complete"),
        ...overrides,
      };
    case 19:
      return {
        ...base,
        connection_health: health({ lateness: { state: "on_time" } }),
        ...overrides,
      };
    case 20:
      return {
        ...base,
        owner_state: { ...HEALTHY_STATE, posture: "frozen-since-last-run" },
        ...overrides,
      };
    case 21:
      return {
        ...base,
        last_successful_run: successfulRun,
        owner_state: { ...HEALTHY_STATE, resolver: "not_measured" },
        rendered_verdict: verdict("Collected, not independently checked"),
        ...overrides,
      };
    case 22:
      return {
        ...base,
        connection_health: health({ last_success_at: null }),
        last_successful_run: null,
        owner_state: { ...HEALTHY_STATE, resolver: "not_measured" },
        source_kind: "account",
        ...overrides,
      };
    case 23:
      return {
        ...base,
        owner_state: undefined,
        rendered_verdict: verdict("Healthy"),
        ...overrides,
      };
    default:
      return {
        ...base,
        connection_health: health({ last_success_at: null }),
        owner_state: undefined,
        rendered_verdict: null,
        status: undefined,
        source_visibility: undefined,
        ...overrides,
      };
  }
}

const SUMMARY: DatasetSummary = {
  blob_bytes: 0,
  connector_count: 4,
  earliest_ingested_at: null,
  earliest_record_time: null,
  latest_ingested_at: null,
  latest_record_time: null,
  object: "dataset_summary",
  projection: { state: "fresh" },
  record_changes_json_bytes: 0,
  record_count: 48_120,
  record_json_bytes: 0,
  stream_count: 8,
  top_connectors: [],
  total_retained_bytes: 0,
};

const APPS_READ_KEYS = ["projectedApps", "appRegistrations", "grantsFailed", "grantsHaveMore", "ownerClients", "ownerClientsFailed", "ownerClientsHaveMore", "traces", "tracesFailed", "tracesHaveMore"] as const;
/** Apps overrides are the reads' own fields; `grants` is shorthand for registrations derived from grant summaries. */
type BaseOverrides = Partial<Extract<HomeInputs, { summaryFailed: boolean }>> & Partial<HomeAppsReads> & { grants?: GrantSummary[] };

/** Inputs for a person whose apps were read and are none, with the given overrides; apps overrides are the reads' own fields. */
function base(overrides: BaseOverrides = {}): HomeInputs {
  const { apps, grants = [], ...rest } = overrides;
  const appsOverrides: Partial<HomeAppsReads> = {};
  for (const key of APPS_READ_KEYS) {
    if (key in rest) Object.assign(appsOverrides, { [key]: rest[key] });
    delete (rest as Record<string, unknown>)[key];
  }
  const reads: HomeAppsReads = {
    grantsFailed: false,
    grantsHaveMore: false,
    ownerClients: [],
    ownerClientsFailed: false,
    ownerClientsHaveMore: false,
    traces: [],
    tracesFailed: false,
    tracesHaveMore: false,
    ...appsOverrides,
    appRegistrations: appsOverrides.appRegistrations ?? grants.map((grant) => ({
      client_id: grant.client_id || grant.grant_id, client_name: grant.client?.client_name || grant.client_id || "", return_host: "assistant.example", returns_to_this_computer: false, domain_control_verified: true, reads_last_7_days: 0,
      sources: [{ source: { kind: grant.source?.kind || "connector", id: grant.source?.id || grant.connector_id || "unknown", connector_id: grant.source?.connector_id || (grant.source ? grant.source.id : grant.connector_id) || null, connection_id: grant.source?.connection_id || null }, kinds: grant.kinds, in_force: grant.status === "active" || grant.status === "issued", first_issued_at: grant.first_at, expires_at: null, stopped_at: null, stopped_reason: null, last_read_at: grant.last_at, grant_ids: [grant.grant_id], active_grant_ids: [grant.grant_id], package_ids: [] }],
    })),
  };
  return {
    approvals: [],
    approvalsFailed: false,
    approvalsHaveMore: false,
    hrefs: HREFS,
    now: NOW,
    reloadHref: "/?demo=calm",
    sourcePage: { hasMore: false, kind: "ok", sources: [] },
    summary: SUMMARY,
    summaryFailed: false,
    ...rest,
    apps: apps ?? { status: "read", reads },
  };
}

function appsReadsOf(inputs: HomeInputs): HomeAppsReads {
  assert.equal(inputs.apps.status, "read");
  return (inputs.apps as Extract<HomeInputs["apps"], { status: "read" }>).reads;
}

function withApps(inputs: HomeInputs, patch: Partial<HomeAppsReads>): HomeInputs {
  return { ...inputs, apps: { status: "read", reads: { ...appsReadsOf(inputs), ...patch } } };
}

function approval(id: string, clientId: string, createdAt: string): PendingApproval {
  return {
    approval_id: id,
    batch: false,
    client_id: clientId,
    created_at: createdAt,
    grant_preview: {
      streams: [{ name: "pay_statements" }, { name: "transactions" }],
    },
    kind: "consent",
    object: "approval",
  };
}

function grant(id: string, clientId: string, kinds: string[] = ["transactions"]): GrantSummary {
  return {
    client: {
      client_id: clientId,
      client_name: clientId,
      registration_mode: "dynamic",
    },
    client_id: clientId,
    connector_id: "plaid",
    event_count: 1,
    failure: null,
    first_at: SUCCESS,
    grant_id: id,
    kinds,
    last_at: SUCCESS,
    object: "grant_summary",
    status: "active",
  };
}

function trace(
  clientId: string,
  status = "succeeded",
  lastAt = SUCCESS,
  failure: TraceSummary["failure"] = null,
): TraceSummary {
  return {
    actor_id: clientId,
    actor_type: "client",
    client_id: clientId,
    event_count: 3,
    failure,
    first_at: lastAt,
    grant_id: null,
    kinds: ["transactions"],
    last_at: lastAt,
    object: "trace_summary",
    request_id: null,
    run_id: null,
    status,
    trace_id: `trace-${clientId}-${status}`,
  };
}

test("Home source labels use shared names and preserve all sources", () => {
  // DIRECTION.md, Home § Apps that can read your data: include every data source name.
  assert.equal(joinHuman(["Spotify", "GitHub", "Gmail"]), "Spotify, GitHub, and Gmail");
  // DIRECTION.md, Home § Apps that can read your data: use the named data source, not an event kind.
  assert.equal(
    grantReads({ ...grant("one", "app", ["token.issued"]), source: { id: "spotify", kind: "connector" } }),
    "reads only Spotify",
  );
});

test("a damaged request still counts as a need and links to its page, which can dismiss it", () => {
  const damaged: PendingApproval = { approval_id: "a_damaged", batch: false, client_id: null, created_at: SUCCESS, damaged: true, grant_preview: { source: null, streams: [] }, kind: "consent", object: "approval" };
  const home = buildHomeViewModel({ ...(base({ approvals: [damaged, approval("a1", "Atlas Mortgage", SUCCESS)] })), language: "en-US" });
  assert.equal(home.needs.filter((need) => need.kind === "approval").length, 2);
  const row = home.needs.find((need) => need.id === "approval:a_damaged");
  assert.ok(row?.kind === "approval", "the damaged request is a Needs you row");
  assert.equal(row.href, row.actionHref);
  assert.match(row.href, /a_damaged/);
  assert.match(row.detail ?? "", /^This request is damaged, so it can’t be allowed\. You can dismiss it\./);
  assert.doesNotMatch(row.detail ?? "", /Asks to read/);
});

// A recorded gap reason is DataConnect's own retry: Home and the Data sources list must not move the source into Needs you.
test("a source whose only issue is a retryable rate-limit gap with a recorded reason is not in Needs you, on Home or the list", () => {
  const gapSource = (withReason: boolean): RefConnectorSummary => {
    const healthy: Omit<RefConnectorSummary, "schedule"> & Partial<Pick<RefConnectorSummary, "schedule">> = statusSource(19, "Library");
    delete healthy.schedule;
    return {
      ...healthy,
      collection_report: [
        {
          checkpoint: "committed",
          collected: 2,
          considered: "unknown",
          coverage_condition: "retryable_gap",
          detail_gap_retry: "pending",
          forward_disposition: "resumable",
          pending_detail_gaps: 1,
          skipped: null,
          stream: "mail_stream",
        },
      ] as never,
      owner_state: { ...HEALTHY_STATE, resolver: "system_degraded" },
      rendered_verdict: {
        ...verdict("Missing data", [requiredAction({ audience: "none", kind: "wait", surface: { kind: "none" }, satisfied_when: { kind: "none" } })]),
        streams: [
          {
            action_ref: null,
            collected: 2,
            considered: null,
            coverage: "retryable_gap",
            disposition: "resumable",
            ...(withReason ? { gap_reason: "rate_limited" } : {}),
            statement: "The next run is expected to fill the rest.",
            stream_id: "mail_stream",
          },
        ],
      },
      schedule: {
        active_run_id: null,
        automation_mode: "unattended",
        automation_summary: "Automatic",
        connector_id: "library",
        created_at: SUCCESS,
        effective_mode: "automatic",
        enabled: true,
        human_attention_needed: false,
        ineligibility_reason: null,
        interval_seconds: 3600,
        jitter_seconds: 0,
        last_error_code: null,
        last_finished_at: SUCCESS,
        last_started_at: SUCCESS,
        last_successful_at: SUCCESS,
        minimum_interval_warning: null,
        next_due_at: "2026-11-24T12:10:00.000Z",
        notification_posture: "none",
        object: "schedule",
        recommended_policy: null,
        scheduler_backoff: null,
        trigger_kind: "scheduled",
        updated_at: SUCCESS,
      },
    } as RefConnectorSummary;
  };
  const homeFor = (source: RefConnectorSummary) =>
    buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [source] } })), language: "en-US" });

  const reasoned = gapSource(true);
  const [listed] = toSourcesView([reasoned], { now: NOW });
  assert.equal(listed?.statusWords.needsYou, false, "the Data sources list does not mark it as needing you");
  const home = homeFor(reasoned);
  assert.deepEqual(home.needs, [], "Home’s Needs you is empty");
  const without = homeFor(gapSource(false));
  assert.equal(home.subtitle, without.subtitle);
  assert.deepEqual(home.needs, without.needs);
});

test("Home answers first run, one or many needs, and no need", () => {
  // DIRECTION.md, Home § First run: no configured data sources gets the first-run page, not a need.
  const empty = buildHomeViewModel({ ...(base()), language: "en-US" });
  assert.equal(empty.noSources || empty.firstRun, true);
  assert.equal(empty.needsVisible, false);

  const oneNeed = buildHomeViewModel({ ...(base({ approvals: [approval("a1", "Atlas Mortgage", SUCCESS)] })), language: "en-US" });
  assert.deepEqual(oneNeed.needs.map((need) => need.kind), ["approval"]);
  const oneSource = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [statusSource(4, "Library")] } })), language: "en-US" });
  assert.equal(oneSource.needs.length, 1);
  // DIRECTION.md, Home § Needs you: each need is a row.
  const multipleNeeds = buildHomeViewModel({ ...(base({
      approvals: [approval("a1", "Atlas Mortgage", SUCCESS)],
      sourcePage: {
        hasMore: false,
        kind: "ok",
        sources: [statusSource(4, "Amazon")],
      },
    })), language: "en-US" });
  assert.equal(multipleNeeds.needs.length, 2);

  // DIRECTION.md, Home: states with no action are not needs.
  for (const row of [19, 20]) {
    assert.equal(
      buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [statusSource(row, "Oura")] } })), language: "en-US" }).needsVisible,
      false,
    );
  }
});

test("Home Data sources uses the Data sources row's last-sync age at three ages", () => {
  for (const [elapsed, expected] of [
    [10_000, "Last synced just now"],
    [2 * 3_600_000, "Last synced 2 hours ago"],
    [2 * 86_400_000, "Last synced 2 days ago"],
  ] as const) {
    const at = new Date(NOW.getTime() - elapsed).toISOString();
    const source = statusSource(20, "Existing fixture source", { connection_health: health({ last_success_at: at }), last_device_sync_at: at });
    const data = buildHomeViewModel({ ...base({ sourcePage: { kind: "ok", sources: [source], hasMore: false } }), language: "en-US" });
    const [row] = data.dataSources;
    assert.ok(row);
    const display = sourceLastSyncAge(at, NOW.getTime(), PERSON);
    assert.ok(display);
    assert.equal(row.status.words, display.text);
    assert.equal(row.status.words, expected);
  }
});

test("Home Data sources uses the Data sources age for an older date in a language whose dates have periods", () => {
  const at = new Date(NOW.getTime() - 40 * 86_400_000).toISOString();
  const source = statusSource(20, "Existing fixture source", { connection_health: health({ last_success_at: at }), last_device_sync_at: at });
  const data = buildHomeViewModel({ ...base({ sourcePage: { kind: "ok", sources: [source], hasMore: false } }), language: "de-DE" });
  const [row] = data.dataSources;
  assert.ok(row);
  assert.equal(row.status.words, sourceLastSyncAge(at, NOW.getTime(), { language: "de-DE", zone: 0 })?.text);
});

test("Home uses Data sources age words in the Up to date row", () => {
  const at = new Date(NOW.getTime() - 2 * 3_600_000).toISOString();
  const source = statusSource(19, "Fresh source fixture", { last_device_sync_at: at });
  const home = buildHomeViewModel({
    ...base({ sourcePage: { kind: "ok", sources: [source], hasMore: false } }),
    language: "en-US",
  });
  const [row] = home.dataSources;
  assert.equal(row?.status.row, 19);
  const [sourcesRow] = toSourcesView([source], { now: NOW });
  const sourcesAge = sourceLastSyncAge(sourcesRow?.listSync?.at, NOW.getTime(), PERSON);
  assert.equal(sourcesAge?.text, "Last synced 2 hours ago");
  assert.equal(row?.status.words, `Up to date · synced ${sourcesAge?.age}`);
});

test("a future last sync does not replace Home's action, problem or waiting states", () => {
  const at = new Date(NOW.getTime() + 2 * 3_600_000).toISOString();
  for (const [rowId, name] of [[4, "Install"], [8, "Problem"], [11, "Waiting"]] as const) {
    const source = statusSource(rowId, name, { last_device_sync_at: at });
    const expected = sourceStatusWords(source, { now: NOW });
    assert.notEqual(expected.row, 19);
    const home = buildHomeViewModel({
      ...base({ sourcePage: { kind: "ok", sources: [source], hasMore: false } }),
      language: "en-US",
    });
    const status = home.dataSources[0]?.status ?? (home.needs[0]?.kind === "group" ? undefined : home.needs[0]?.status);
    assert.ok(status, name);
    assert.equal(status.words, expected.words, name);
    assert.equal(status.action?.label, expected.action?.label, name);
  }
});

test("the row-22 never-synced state does not create an alarm on Home", () => {
  const neverSynced = statusSource(22, "Fitbit");
  // DIRECTION.md, Home: an ordinary never-synced source does not claim an owner action.
  assert.equal(sourceStatusWords(neverSynced, { now: NOW }).needsYou, false);
  // DIRECTION.md, Home: use the source status, not the server-wide alarm, for the heading.
  assert.equal(
    buildHomeViewModel({ ...(base({
        sourcePage: { hasMore: false, kind: "ok", sources: [neverSynced] },
      })), language: "en-US" }).needsVisible,
    false,
  );
});

test("the prior fleet alarm maps never-synced rows into an audit failure, while Home stays row-based", async () => {
  const fleetHealth = await readFile(
    new URL("../../../../../../../reference-implementation/server/fleet-health.ts", import.meta.url),
    "utf8",
  );
  // DIRECTION.md, Home: active source summaries enter the server answer's assessed scope.
  assert.match(fleetHealth, /assessed\.push\(ref\)/);
  // DIRECTION.md, Home: the server answer preserves the stream audit result in coverage_audit.
  assert.match(fleetHealth, /coverage_audit: input\.streamHealth\.status/);
  // DIRECTION.md, Home: unobserved can produce a failing stream audit and is not owner-caused.
  assert.match(fleetHealth, /const FAIL_PRODUCING_STREAM_HEALTH_CLASSES = \[[\s\S]*?"unobserved"/);
  const ownerClasses =
    fleetHealth.match(/const OWNER_CAUSED_STREAM_HEALTH_CLASSES = \[([\s\S]*?)\] as const/)?.[1] ?? "";
  // DIRECTION.md, Home: unobserved is excluded from the owner-caused class set.
  assert.doesNotMatch(ownerClasses, /"unobserved"/);
  // DIRECTION.md, Home: that system-caused fail reaches the global banner.
  assert.match(fleetHealth, /streamHealthFailIsSystemCaused\(input\.streamHealth\)/);

  const ids = ["never-synced-a", "never-synced-b"];
  const home = buildHomeViewModel({ ...(base({
      sourcePage: {
        hasMore: false,
        kind: "ok",
        sources: ids.map((id) => statusSource(22, id)),
      },
    })), language: "en-US" });
  // DIRECTION.md, Home: never-synced rows are not an alarm.
  assert.equal(home.needsVisible, false);
});

test("needs-you rows contain their source or request details and follow the required order", () => {
  const oldWaiting = statusSource(8, "Calendar", {
    owner_state: {
      ...HEALTHY_STATE,
      owner_of_state: "owner",
      resolver: "needs_owner",
      evidence_as_of: "2026-11-20T12:00:00Z",
    },
    last_run: {
      event_count: 0,
      failure_reason: null,
      finished_at: "2026-11-20T12:00:00Z",
      first_at: "2026-11-20T12:00:00Z",
      last_at: "2026-11-20T12:00:00Z",
      run_id: "run-calendar",
      started_at: "2026-11-20T12:00:00Z",
      status: "succeeded",
    },
  });
  const newerWaiting = statusSource(8, "Browser", {
    owner_state: {
      ...HEALTHY_STATE,
      owner_of_state: "owner",
      resolver: "needs_owner",
      evidence_as_of: "2026-11-22T12:00:00Z",
    },
  });
  const oldOther = statusSource(4, "Amazon", {
    owner_state: { ...HEALTHY_STATE, evidence_as_of: "2026-11-21T12:00:00Z" },
  });
  const newerOther = statusSource(6, "Gmail", {
    owner_state: { ...HEALTHY_STATE, evidence_as_of: "2026-11-23T12:00:00Z" },
  });
  const data = buildHomeViewModel({ ...(base({
      approvals: [
        approval("a2", "Northstar HR", "2026-11-23T11:00:00Z"),
        approval("a1", "Atlas Mortgage", "2026-11-23T10:00:00Z"),
      ],
      ownerClients: [
        { active_token_count: 0, client_id: "Atlas Mortgage", client_name: "Atlas Mortgage", created_at: SUCCESS },
        { active_token_count: 0, client_id: "Northstar HR", client_name: "Northstar HR", created_at: SUCCESS },
      ],
      sourcePage: {
        hasMore: false,
        kind: "ok",
        sources: [newerOther, newerWaiting, oldOther, oldWaiting],
      },
    })), language: "en-US" });

  // Home at scale groups the two waiting provider steps before the requests and repair work.
  assert.deepEqual(
    data.needs.map((need) => need.kind),
    ["group", "approval", "approval", "source"],
  );
  // DIRECTION.md, Home § Needs you: oldest items appear first inside each kind.
  assert.deepEqual(
    data.needs.map((need) => need.name),
    ["2 data sources are waiting for you to finish a step.", "Atlas Mortgage", "Northstar HR", "Amazon"],
  );
  assert.equal(data.moreSourceNeeds, "1 more data source needs you");
  assert.equal(data.needs[0]?.detail, "Browser and Calendar", "equal last syncs tie-break by name, not by when each step was observed");
  assert.equal(data.needs[0]?.syncNote, null);
  // Lead decision (home-pictures 1): status words sit on their own line, capital first, as the wording function gives them.
  assert.equal(data.needs.filter((need) => need.kind !== "group").find((need) => need.name === "Amazon")?.status?.words, "Amazon needs to be installed again before it can sync.");
  // Each waiting request opens its own review page, never the Apps list.
  assert.deepEqual(
    data.needs.flatMap((need) => need.kind === "approval" ? [need.actionHref] : []),
    [HREFS.approval("a1"), HREFS.approval("a2")],
  );
  // DIRECTION.md, Home § Needs you: source action links land on that source's detail page.
  assert.equal(data.needs.filter((need) => need.kind !== "group").find((need) => need.name === "Amazon")?.actionHref, HREFS.source(oldOther.connection_id));
});

test("a waiting request from an app that gave no name says who it is, and Review opens that request", () => {
  const nameless = {
    ...approval("a9", "cli_unknown", "2026-11-24T11:57:00Z"),
    client: {
      display_name: null,
      registered_at: "2026-11-24T11:57:00Z",
      return_host: "tools.example",
      verified_domain: null,
    },
  };
  const verified = {
    ...approval("a8", "https://claude.ai/client.json", "2026-11-24T11:58:00Z"),
    client: {
      display_name: null,
      registered_at: "2026-11-24T11:58:00Z",
      return_host: "claude.ai",
      verified_domain: "claude.ai",
    },
  };
  const named = {
    ...approval("a7", "cli_named", "2026-11-24T11:59:00Z"),
    client: { display_name: "Acme Notes", registered_at: null, return_host: null, verified_domain: null },
  };
  const rows = buildHomeViewModel({ ...(base({ approvals: [nameless, verified, named] })), language: "en-US" }).needs;
  const approvalRows = rows.filter((need) => need.kind !== "group");
  const byId = (id: string) => approvalRows.find((need) => need.id === `approval:${id}`);
  assert.equal(byId("a9")?.name, "An app that gave no name");
  assert.deepEqual(byId("a9")?.identity, { title: "An app that gave no name.", address: "After you approve, you go back to tools.example.", summary: "An app that gave no name. After you approve, you go back to tools.example.", warning: "Approve only if you started this yourself a moment ago." });
  assert.equal(byId("a9")?.href, "/apps/approvals/a9");
  assert.equal(byId("a8")?.name, "An app that gave no name");
  assert.deepEqual(byId("a8")?.identity, { title: "An app that gave no name · verified at claude.ai", address: "", summary: "An app that gave no name · verified at claude.ai.", warning: "" });
  assert.equal(byId("a7")?.name, "Acme Notes");
  assert.deepEqual(byId("a7")?.identity, { title: "Says it is Acme Notes.", address: "No address given.", summary: "Says it is Acme Notes. No address given.", warning: "Approve only if you started this yourself a moment ago." });
});

test("a request whose identity could not be read is not named from an earlier stand-in, and says it was not checked", () => {
  const unread = { ...approval("a4", "https://notes.example/client.json", "2026-11-24T11:57:00Z"), client: null };
  const reg = {
    client_id: "https://notes.example/client.json", client_name: "notes.example", client_name_source: "client_id" as const,
    return_host: "notes.example", return_host_from: "web_redirect" as const, returns_to_this_computer: false,
    domain_control_verified: false, reads_last_7_days: 0, sources: [],
  };
  const rows = buildHomeViewModel({ ...(base({ approvals: [unread], appRegistrations: [reg] })), language: "en-US" }).needs;
  const row = rows.filter((need) => need.kind !== "group").find((need) => need.id === "approval:a4");
  assert.equal(row?.name, "An app that gave no name");
  assert.equal(row?.identity?.title, "An app that gave no name.");
  assert.equal(row?.identity?.address, "DataConnect can’t tell where you go after you approve.");
  assert.doesNotMatch(row?.identity?.summary ?? "", /Could not check|notes\.example/);
});

test("a waiting request’s app name is shortened when very long and treated as missing when blank", () => {
  const long = { ...approval("a6", "cli_long", "2026-11-24T11:57:00Z"), client: { display_name: "A".repeat(500), registered_at: null, return_host: null, verified_domain: null } };
  const blank = { ...approval("a5", "cli_blank", "2026-11-24T11:58:00Z"), client: { display_name: "   ", registered_at: null, return_host: null, verified_domain: null } };
  const rows = buildHomeViewModel({ ...(base({ approvals: [long, blank] })), language: "en-US" }).needs;
  const name = (id: string) => rows.find((need) => need.id === `approval:${id}`)?.name ?? "";
  assert.equal(name("a6"), `${"A".repeat(59)}…`);
  assert.equal(name("a5"), "An app that gave no name");
});

test("Needs you lists sources with a current action and leaves out retired setup attempts", () => {
  const sources = [
    statusSource(2, "Setup shell"),
    statusSource(4, "Needs install"),
    statusSource(9, "Setting up"),
    statusSource(10, "Paused"),
    statusSource(11, "Syncing"),
    statusSource(20, "Healthy"),
  ];
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });
  assert.deepEqual(
    data.needs.map((need) => need.name).sort(),
    ["Needs install", "Setting up"],
  );
  assert.ok(data.needs.every((need) => need.kind === "group" || need.href !== HREFS.source(sources[0]!.connection_id)));

  for (const scenario of ["calm", "alarm", "decide"] as const) {
    const inputs = buildDemoInputs(scenario, HREFS);
    const demo = buildHomeViewModel({ ...(inputs), language: "en-US" });
    // Lead decision (home-pictures 5): the seeded samples obey the same rule.
    assert.deepEqual(
      demo.needingSources.map((source) => source.id).sort(),
      inputs.sourcePage.sources
        .filter((source) => setupAttemptVisibility(source) !== "hide" && sourceStatusWords(source, { now: inputs.now }).needsYou)
        .map((source) => source.connection_id)
        .sort(),
    );
  }
});

test("a needs-you row shows age only after seven days", () => {
  const synced = statusSource(4, "Amazon", { connection_health: health({ last_success_at: "2026-10-01T12:00:00Z" }) });
  const neverSynced = statusSource(9, "Notion", { connection_health: health({ last_success_at: null }) });
  const weekOld = statusSource(4, "Library", { connection_health: health({
    last_success_at: new Date(NOW.getTime() - 7 * 86_400_000).toISOString(),
  }) });
  const weekly = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [weekOld] } })), language: "en-US" });
  assert.equal(weekly.needs[0]?.syncNote, null);
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [synced, neverSynced] } })), language: "en-US" });

  // Lead decision (home-pictures 2): "last synced" appears only when the data source has a successful sync.
  assert.ok(data.needs.find((need) => need.name === "Amazon")?.syncNote?.startsWith("Last synced "));
  assert.equal(data.needs.find((need) => need.name === "Notion")?.syncNote, null);
  // Lead decision (home-pictures 1): the status words stay on the second line, capital first.
  assert.equal(data.needs.filter((need) => need.kind !== "group").find((need) => need.name === "Notion")?.status?.words, "Setup in progress");
});

test("Home names a waiting request from the app name in its grants read", () => {
  const clientId = "https://console.example/oauth/client-metadata/client-1";
  const data = buildHomeViewModel({ ...(base({
      approvals: [approval("approval-1", clientId, SUCCESS)],
      grants: [
        {
          ...grant("grant-1", clientId),
          client: { client_id: clientId, client_name: "Listening recap", registration_mode: "dynamic" },
        },
      ],
    })), language: "en-US" });

  // round5 item 1: Home uses the known app name from the data already read for Apps.
  assert.equal(data.needs.find((need) => need.kind === "approval")?.name, "Listening recap");
});

test("each seeded sample’s counts agree with its own rows", () => {
  for (const scenario of ["calm", "alarm", "decide"] as const) {
    const inputs = buildDemoInputs(scenario, HREFS);
    const rows = inputs.sourcePage.sources.filter((source) => setupAttemptVisibility(source) !== "hide");
    const records = rows.reduce((sum, source) => sum + (source.total_records ?? 0), 0);
    // Lead decision (home-pictures 6): "N data sources · N records" is made from the rows the sample shows.
    assert.equal(
      buildHomeViewModel({ ...(inputs), language: "en-US" }).subtitle,
      `${rows.length} data sources · ${records.toLocaleString("en-US")} records`,
    );
  }

  const calm = buildDemoInputs("calm", HREFS).sourcePage.sources;
  const words = calm.map((source) => sourceStatusWords(source, { now: NOW }));
  // Lead decision (home-pictures 6): calm lists at least six rows mixing up to date and imported.
  assert.ok(calm.length >= 6);
  assert.ok(words.some((status) => status.row === 19));
  assert.ok(words.some((status) => status.row === 18));
  // Calm shows the calm title, so no calm row syncs; "Syncing <name>" stays pinned by its own test.
  assert.ok(words.every((status) => status.row !== 11));
  assert.equal(buildHomeViewModel({ ...(buildDemoInputs("calm", HREFS)), language: "en-US" }).needsVisible, false);
  // A paused row would stop the calm title, so calm has none.
  assert.ok(words.every((status) => status.row !== 10));
  assert.ok(words.every((status) => !status.needsYou));
});

test("archived, disconnected, setup-failed and needs-you rows stay out of the data-source list", () => {
  const sources = [
    statusSource(1, "Archived"),
    statusSource(2, "Setup shell"),
    statusSource(3, "Disconnected"),
    statusSource(4, "Needs install"),
    statusSource(20, "Healthy"),
  ];
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });

  // DIRECTION.md, Home § Data sources: rows 1–3 and needs-you sources remain off this list.
  assert.deepEqual(
    data.dataSources.map((row) => row.name),
    ["Healthy"],
  );
  // DIRECTION.md, Home § Data sources: visible statuses come from the shared source status function.
  assert.equal(data.dataSources[0]?.status.row, sourceStatusWords(sources[4] as RefConnectorSummary, { now: NOW }).row);
  // DIRECTION.md, Home § Data sources: source row addresses use the existing route helper.
  assert.equal(data.dataSources[0]?.href, HREFS.source((sources[4] as RefConnectorSummary).connection_id));
});

test("an archived entry is not a connected data source in Home’s counts, but its records still count", () => {
  const healthy = statusSource(20, "Healthy");
  const archived = statusSource(1, "Removed data source");
  const home = (sources: RefConnectorSummary[]) =>
    buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });
  const live = home([healthy]);
  const withArchive = home([healthy, archived]);

  assert.equal(withArchive.dataSourceCount, live.dataSourceCount);
  assert.equal(withArchive.sourcesSummary, live.sourcesSummary);
  assert.equal(withArchive.sourcesSummary, "1 data source · 1 synced today");
  assert.notEqual(withArchive.recordCount, live.recordCount);

  // An archived entry alone is no connected data source: Home offers to add one.
  assert.equal(home([archived]).noSources, true);
});

test("bounded or failed source and approval reads cannot prove an all-clear", () => {
  const currentSources = [statusSource(18, "Pocket"), statusSource(19, "Spotify")];
  const paged = buildHomeViewModel({ ...(base({
      sourcePage: { hasMore: true, kind: "ok", sources: currentSources },
    })), language: "en-US" });
  // DIRECTION.md, Home § Data sources: the continuation is discoverable.
  assert.equal(paged.showMoreSources, true);

  const sourceFailed = buildHomeViewModel({ ...(base({
      sourcePage: {
        error: "private server detail",
        hasMore: false,
        kind: "error",
        sources: [],
      },
    })), language: "en-US" });
  // DIRECTION.md, Home: source failure gets a section-local error state.
  assert.equal(sourceFailed.dataSourceError, true);
  // DIRECTION.md, Home § First run: failed reads do not turn into the first-run page.
  assert.equal(sourceFailed.firstRun, false);

  const approvalFailed = buildHomeViewModel({ ...(base({
      approvalsFailed: true,
      sourcePage: { hasMore: false, kind: "ok", sources: currentSources },
    })), language: "en-US" });
  // DIRECTION.md, Home: the needs-you section reports the failed read.
  assert.equal(approvalFailed.needsError, true);
});

test("summary totals stay honest when the summary is stale, unknown, or failed", () => {
  const stale = buildHomeViewModel({ ...(base({ summary: { ...SUMMARY, projection: { state: "stale" } } })), language: "en-US" });
  // DIRECTION.md, Home: stale record totals are omitted.
  assert.equal(stale.recordCount, "0");
  // A stale total with no error is normal after a sync; nothing failed, so no warning.
  assert.equal(stale.warning, false);
  assert.equal(buildHomeViewModel({ ...(base({ summary: { ...SUMMARY, projection: { state: "stale", last_error: "rebuild stopped" } } })), language: "en-US" }).warning, true);
  assert.equal(buildHomeViewModel({ ...(base({ summary: { ...SUMMARY, projection: { state: "failed" } } })), language: "en-US" }).warning, true);
  // The connection count lives in the same projection as the record count, so a
  // stale summary's count is not trusted: a full source list is counted instead.
  assert.equal(stale.dataSourceCount, "0");
  const threeSources = { hasMore: false, kind: "ok" as const, sources: [statusSource(20, "GitHub"), statusSource(20, "Reddit"), statusSource(20, "Spotify")] };
  const staleZero = buildHomeViewModel({ ...(base({ sourcePage: threeSources, summary: { ...SUMMARY, connector_count: 0, projection: { state: "stale" } } })), language: "en-US" });
  assert.equal(staleZero.subtitle, "3 data sources · 60 records");
  const stalePaged = buildHomeViewModel({ ...(base({ sourcePage: { ...threeSources, hasMore: true }, summary: { ...SUMMARY, projection: { state: "stale" } } })), language: "en-US" });
  assert.equal(stalePaged.dataSourceCount, null);

  const unknown = buildHomeViewModel({ ...(base({ summary: { ...SUMMARY, projection: undefined } })), language: "en-US" });
  // DIRECTION.md, Home: unknown summary state does not prove a current record total.
  assert.equal(unknown.recordCount, "0");

  // An empty source list has no totals in Today.
  assert.equal(buildHomeViewModel({ ...(base()), language: "en-US" }).subtitle, null);
  assert.equal(
    buildHomeViewModel({ ...(base({ summary: { ...SUMMARY, connector_count: 1, record_count: 1 } })), language: "en-US" }).subtitle,
    null,
  );
  assert.equal(stale.subtitle, null);
  assert.equal(unknown.subtitle, null);

  const failed = buildHomeViewModel({ ...(base({ summary: null, summaryFailed: true })), language: "en-US" });
  // DIRECTION.md, Home: a failed summary has a local retry state.
  assert.equal(failed.summaryError, true);
});

test("Home avoids guessing a count from service-only permissions or event kinds", () => {
  const data = buildHomeViewModel({ ...(base({
    grants: [
      { ...grant("g1", "Listening recap", ["token.issued"]), source: { id: "spotify", kind: "connector" } },
      { ...grant("g2", "Listening recap", ["read.success"]), source: { id: "github", kind: "connector" } },
    ],
  })), language: "en-US" });
  assert.equal(data.apps[0]?.reads, "Data source count unavailable");
});

test("Home does not show the page warning for failures in section-local reads", () => {
  const data = buildHomeViewModel({ ...(base({
    approvalsFailed: true,
    grantsFailed: true,
    ownerClientsFailed: true,
    sourcePage: { hasMore: false, kind: "ok", sources: [statusSource(19, "Spotify")] },
    tracesFailed: true,
  })), language: "en-US" });
  // DIRECTION.md, Home: optional failed reads use their affected section, not the page warning.
  assert.equal(data.warning, false);
  // DIRECTION.md, Home: a failed approval read remains visible in Needs you.
  assert.equal(data.needsError, true);
  // DIRECTION.md, Home: failed app reads remain visible in the Apps section.
  assert.equal((data.appsState === "failed"), true);
});

test("each read that no longer raises the page warning never reads as an empty fact", () => {
  const healthy = { hasMore: false, kind: "ok" as const, sources: [statusSource(19, "Spotify")] };

  const approvals = buildHomeViewModel({ ...(base({ approvalsFailed: true, sourcePage: healthy })), language: "en-US" });
  // Intake round56 item 1: Needs you stays on screen and says it could not load.
  assert.equal(approvals.needsVisible, true);
  assert.equal(approvals.needsError, true);

  for (const failed of ["grantsFailed", "tracesFailed", "ownerClientsFailed"] as const) {
    const apps = buildHomeViewModel({ ...(base({ [failed]: true, sourcePage: healthy })), language: "en-US" });
    // Intake round56 item 1: a failed app read does not claim that no app can read the data.
    assert.equal((apps.appsState === "empty"), false, failed);
    // Intake round56 item 1: the Apps section says it could not load.
    assert.equal((apps.appsState === "failed"), true, failed);
    assert.equal(apps.firstRun, false, failed);
  }

  const sources = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "error", sources: [] } })), language: "en-US" });
  // Intake round56 item 1: a failed source read does not show first-run copy.
  assert.equal(sources.firstRun, false);
  assert.equal(sources.noSources, false);
  // Intake round56 item 1: the Data sources section says it could not load.
  assert.equal(sources.dataSourceError, true);
});

test("apps group active grants, say what can be read, and include only matching successful recent reads", () => {
  const clients: OwnerIssuedClient[] = [
    {
      active_token_count: 1,
      client_id: "Atlas",
      client_name: "Atlas",
      created_at: SUCCESS,
    },
  ];
  const data = buildHomeViewModel({ ...(base({
      grants: [
        { ...grant("g1", "Atlas", ["pay_statements"]), source: { id: "spotify", kind: "connector" } },
        { ...grant("g2", "Atlas", ["transactions"]), source: { id: "github", kind: "connector" } },
        { ...grant("revoked", "Retired"), status: "revoked" },
      ],
      ownerClients: clients,
      traces: [
        trace("Atlas", "denied", "2026-11-24T11:45:00Z", {
          event_type: "trace.denied",
          reason: "not allowed",
        }),
        trace("Atlas", "succeeded", "2026-11-24T10:00:00Z"),
        trace("Other app", "succeeded", "2026-11-24T11:00:00Z"),
      ],
    })), language: "en-US" });

  // DIRECTION.md, Home § Apps that can read your data: a client with multiple active permissions gets one row.
  assert.equal(data.apps.length, 1);
  assert.equal(data.apps[0]?.reads, "Data source count unavailable");
  // DIRECTION.md, Home § Apps that can read your data: grouped grants use the full access list address.
  assert.equal(data.apps[0]?.href, HREFS.grant("g1"));
  // The permission list supplies the last-read time. by the same app supplies last-read text.
  assert.match(data.apps[0]?.lastRead ?? "", /ago|today|yesterday/);
  // DIRECTION.md, Home § Apps that can read your data: token rows count active owner-made tokens directly.
  assert.equal(data.activeTokenCount, 1);
});

test("single app links, token links, and empty-state conditions are exact", () => {
  const singleGrant = buildHomeViewModel({ ...(base({ grants: [grant("g1", "Atlas")] })), language: "en-US" });
  // DIRECTION.md, Home § Apps that can read your data: one permission uses the matching access page.
  assert.equal(singleGrant.apps[0]?.href, HREFS.grant("g1"));

  const withTokens = buildHomeViewModel({ ...(base({
      ownerClients: [
        {
          active_token_count: 2,
          client_id: "owner",
          client_name: "Owner tool",
          created_at: SUCCESS,
        },
      ],
    })), language: "en-US" });
  // DIRECTION.md, Home § Apps that can read your data: access tokens have their own management address.
  assert.equal(withTokens.tokensHref, HREFS.deploymentTokens);
  // DIRECTION.md, Home § Apps that can read your data: an active owner token prevents the no-app empty state.
  assert.equal((withTokens.appsState === "empty"), false);

  const empty = buildHomeViewModel({ ...(base()), language: "en-US" });
  // DIRECTION.md, Home § Apps that can read your data: the no-app message appears only when both access reads are complete.
  assert.equal((empty.appsState === "empty"), true);
  const grantsIncomplete = buildHomeViewModel({ ...(base({ grantsHaveMore: true })), language: "en-US" });
  // DIRECTION.md, Home § Apps that can read your data: incomplete permission data cannot claim no app has access.
  assert.equal((grantsIncomplete.appsState === "empty"), false);
  // An incomplete read that listed no app is neither "some apps" nor "none": it has its own state.
  assert.equal(grantsIncomplete.appsState, "incomplete");
  assert.equal(grantsIncomplete.apps.length, 0);
  const clientsIncomplete = buildHomeViewModel({ ...(base({ ownerClientsHaveMore: true })), language: "en-US" });
  assert.equal(clientsIncomplete.appsState, "incomplete");
  const incompleteWithApp = buildHomeViewModel({ ...(base({ grants: [grant("g1", "Atlas")], grantsHaveMore: true })), language: "en-US" });
  assert.equal(incompleteWithApp.appsState, "some", "an app was listed, so it is some");
  const ownerClientsFailed = buildHomeViewModel({ ...(base({ ownerClientsFailed: true })), language: "en-US" });
  // DIRECTION.md, Home § Apps that can read your data: a failed token read cannot claim no app has access.
  assert.equal((ownerClientsFailed.appsState === "empty"), false);
  // DIRECTION.md, Home: affected app data carries a retry state.
  assert.equal((ownerClientsFailed.appsState === "failed"), true);
});

test("the apps section links to all apps at twelve permissions and suppresses false empty states", () => {
  const twelveGrants = Array.from({ length: 12 }, (_, index) => grant(`grant-${index}`, `App ${index}`));
  const exactLimit = buildHomeViewModel({ ...(base({ grants: twelveGrants })), language: "en-US" });
  // DIRECTION.md, Home § Apps that can read your data: reaching the permissions limit adds the all-apps link.
  assert.equal(exactLimit.allAppsLink, "All 12 apps");
  // DIRECTION.md, Home § Apps that can read your data: the all-apps link points to the full permissions page.
  assert.equal(exactLimit.allAppsHref, HREFS.grants);

  const tracesFailed = buildHomeViewModel({ ...(base({ tracesFailed: true })), language: "en-US" });
  // DIRECTION.md, Home § Apps that can read your data: incomplete reads suppress the no-app message.
  assert.equal((tracesFailed.appsState === "empty"), false);
  // DIRECTION.md, Home: failed reads remain visible as a soft error.
  assert.equal((tracesFailed.appsState === "failed"), true);
});

test("the seeded demos exercise every active status row through the shared status function", () => {
  const scenarios: DemoScenario[] = ["calm", "alarm", "decide"];
  const rows = scenarios.flatMap((scenario) =>
    buildDemoInputs(scenario, HREFS).sourcePage.sources.map((source) => sourceStatusWords(source, { now: NOW }).row),
  );
  // DIRECTION.md, PAGE-RULES 8 (seeded demos): every visible status row appears in at least one seeded scenario.
  assert.deepEqual(
    Array.from(new Set(rows)).sort((left, right) => left - right),
    Array.from({ length: 21 }, (_, index) => index + 4),
  );
});

test("every status fixture named after a row lands on that row", () => {
  // DIRECTION.md, "One status, from one place": each fixture is named by the row it must reach.
  for (const row of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 18, 19, 20, 21, 22, 23, 24]) {
    assert.equal(sourceStatusWords(statusSource(row, `Row ${row}`), { now: NOW }).row, row, `fixture for row ${row}`);
  }
});

test("a read with more than it returned is not a failure: show what was read and link to the full list", () => {
  const moreApprovals = buildHomeViewModel({ ...(base({
      approvals: [approval("a1", "Atlas Mortgage", SUCCESS)],
      approvalsHaveMore: true,
      sourcePage: { hasMore: false, kind: "ok", sources: [statusSource(19, "Spotify")] },
    })), language: "en-US" });
  // Lead decision (deputy-fixes-1 E4): `has_more` on app requests shows the rows read, no failure line.
  assert.equal(moreApprovals.needs.length, 1);
  assert.equal(moreApprovals.needsError, false);
  assert.equal(moreApprovals.needsMore, true);
  assert.equal(moreApprovals.warning, false);

  const moreClients = buildHomeViewModel({ ...(base({
      grants: [grant("g1", "Atlas")],
      ownerClients: [{ active_token_count: 2, client_id: "owner", client_name: "Owner tool", created_at: SUCCESS }],
      ownerClientsHaveMore: true,
    })), language: "en-US" });
  // Lead decision (deputy-fixes-1 E4): `has_more` on owner-made clients is not "This could not be loaded."
  assert.equal((moreClients.appsState === "failed"), false);
  assert.equal(moreClients.warning, false);
  // DIRECTION.md, Home: "No count is ever made by subtraction"; a short page gives a link, not a count.
  assert.equal(moreClients.activeTokenCount, null, "a short page of clients is not a count of tokens");
  assert.equal(moreClients.allTokensLink, true);
  assert.equal((moreClients.appsState === "empty"), false);
  assert.equal(moreClients.apps.length, 1);

  const failedClients = buildHomeViewModel({ ...(base({ ownerClientsFailed: true })), language: "en-US" });
  // A real failure still reports itself and gives no full-list link.
  assert.equal((failedClients.appsState === "failed"), true);
  assert.equal(failedClients.allTokensLink, false);
});

test("no data sources but an app: the top says so with the one filled button", () => {
  const data = buildHomeViewModel({ ...(base({ grants: [grant("g1", "Atlas")] })), language: "en-US" });
  // Lead decision (deputy-fixes-1 E5): not first run, and not "Nothing needs you".
  assert.equal(data.firstRun, false);
  assert.equal(data.noSources, true);

  const withRequest = buildHomeViewModel({ ...(base({ approvals: [approval("a1", "Atlas Mortgage", SUCCESS)], grants: [grant("g1", "Atlas")] })), language: "en-US" });
  // DIRECTION.md, Home: a thing that needs the person is a row of its own.
  assert.equal(withRequest.needs.length, 1);
  assert.equal(withRequest.noSources, false);
});

test("more than twelve data sources: a complete read names the total, a paged read keeps the paged wording", () => {
  const sources = Array.from({ length: 14 }, (_, index) =>
    statusSource(20, `Source ${String(index + 1).padStart(2, "0")}`),
  );
  const complete = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });
  // DIRECTION.md, Home § Data sources: "More than twelve: show twelve and 'All N data sources'."
  assert.equal(complete.sourceTotalLink, "All 14 data sources");

  const paged = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: true, kind: "ok", sources } })), language: "en-US" });
  // DIRECTION.md, Home: a read with more than it read names no total.
  assert.equal(paged.sourceTotalLink, null);
  assert.equal(paged.showMoreSources, true);
});

test("Today leaves out empty totals while the summary is refreshing or rebuilding", () => {
  // Today leaves out the totals while the source list is empty.
  assert.equal(
    buildHomeViewModel({ ...(base({ summary: { ...SUMMARY, projection: { state: "refreshing" } } })), language: "en-US" }).subtitle,
    null,
  );
  // DIRECTION.md, Home: "Leave out the record total when the server marks it stale or unknown."
  assert.equal(
    buildHomeViewModel({ ...(base({ summary: { ...SUMMARY, projection: { state: "rebuilding" } } })), language: "en-US" }).subtitle,
    // The source list is empty, so Today leaves out the totals.
    null,
  );
});

test("Home names a connection by the shared rule: a saved connector key is not a name", () => {
  // Round 3 brief item 2: one connection-name rule for the whole console.
  const keyNamed = statusSource(20, "Reddit", { connector_display_name: "Reddit", connector_id: "reddit", display_name: "reddit" });
  const syncing = statusSource(11, "GitHub", { connector_display_name: "GitHub", connector_id: "github", display_name: "GITHUB" });
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [keyNamed, syncing] } })), language: "en-US" });

  assert.deepEqual(data.dataSources.map((row) => row.name), ["GitHub", "Reddit"]);
});


test("Home counts the same Sources inventory as its All link", () => {
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: Array.from({ length: 13 }, (_, i) => statusSource(20, `Example ${i}`)) }, summary: { ...SUMMARY, connector_count: 66 } })), language: "en-US" });
  assert.match(data.subtitle ?? "", /^13 data sources/);
  assert.equal(data.sourceTotalLink, "All 13 data sources");
});

test("an owner-paused schedule is not in Needs you", () => {
  const off = statusSource(10, "Steam", { status: "active", owner_state: { ...HEALTHY_STATE, owner_of_state: "owner", resolver: "owner_paused" }, rendered_verdict: verdict("Healthy", [requiredAction({ cta: "Resume schedule", kind: "reattach_schedule", satisfied_when: { kind: "schedule_attached_and_enabled" }, surface: { kind: "schedule" }, target: undefined })]) });
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [off] } })), language: "en-US" });
  // Round 7 review B1: an owner-paused schedule offers an optional Resume, so it is not in Needs you.
  assert.equal(data.needs.find((need) => need.name === "Steam"), undefined);
});

test("a failed source in Needs you says what happens next, with the same cause sentence and button as the list", () => {
  const unavailable = { code: "upstream_unavailable", message: "Steam answered 503", origin: null, retryable: true };
  const failed = statusSource(20, "Steam", {
    last_run: { event_count: 0, failure_reason: null, finished_at: SUCCESS, first_at: SUCCESS, last_at: SUCCESS, run_id: "run-test", started_at: SUCCESS, status: "failed", terminal_reason: "connector_reported_failed", connector_error: unavailable } as never,
    owner_state: { ...HEALTHY_STATE, owner_of_state: "maintainer", resolver: "blocked_maintainer" },
    rendered_verdict: verdict("Can’t collect", [requiredAction({ audience: "maintainer", kind: "code_fix", surface: { kind: "maintainer" }, satisfied_when: { kind: "none" } })]),
  });
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [failed] } })), language: "en-US" });
  const need = data.needs[0];
  assert.ok(need && need.kind !== "group");
  assert.equal(need.status?.words, "Steam was not available.");
  assert.equal(need.actionLabel, "Try again");
  assert.equal(data.needs.length, 1);
  const noop = () => undefined;
  const router = { refresh: noop } as NonNullable<React.ContextType<typeof AppRouterContext>>;
  const html = renderToStaticMarkup(React.createElement(AppRouterContext.Provider, { value: router },
    React.createElement(NeedsBlock, { data })));
  const { document } = new JSDOM(html).window;
  assert.equal(document.querySelector('button[aria-label="Try again for Steam"]')?.textContent, "Try again");
  assert.ok(![...document.querySelectorAll("a")].some((link) => link.textContent?.trim() === "Try again"));
});

// Risk: Home offered Update to an invited member, whose press the server refuses (Dot, #1479; the design lead's ruling 13).
test("a stop only an update fixes is under Needs you with Update for an admin, and asks a member to get an admin", () => {
  const broke = { code: "selector_broke", message: "selector missing", origin: null, retryable: false, recovery_hint: { action: "update_selector" } };
  const stopped = statusSource(20, "Steam", {
    last_run: { event_count: 0, failure_reason: null, finished_at: SUCCESS, first_at: SUCCESS, last_at: SUCCESS, run_id: "run-test", started_at: SUCCESS, status: "failed", terminal_reason: "connector_reported_failed", connector_error: broke } as never,
  });
  const home = (viewerCanUpdateConnectors: boolean) => buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [stopped] } })), updateReadyFor: () => true, viewerCanUpdateConnectors, language: "en-US" });
  const admin = home(true).needs.find((need) => need.name === "Steam");
  assert.ok(admin && admin.kind !== "group");
  assert.equal(admin.actionLabel, "Update");
  const member = home(false);
  assert.equal(member.needs.find((need) => need.name === "Steam"), undefined, "not under Needs you for a member");
  assert.match(JSON.stringify(member.dataSources), /Ask an admin to update it\./);
  assert.doesNotMatch(JSON.stringify(member), /"actionLabel":"Update"/);
});

test("a source that is only waiting for a sync has no next-step line", () => {
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [statusSource(4, "Amazon")] } })), language: "en-US" });
  assert.equal(data.needs[0]?.syncNote, null);
});

test("the first-run logo row shows only services this install’s catalog offers, at most five", () => {
  const offered = ["amazon", "chase", "github", "steam", "venmo", "ynab"].map((key) => ({ connectorKey: key, displayName: key }));
  const data = buildHomeViewModel({ ...(base({ offeredSources: offered, sourcePage: { hasMore: false, kind: "ok", sources: [] } })), language: "en-US" });
  assert.deepEqual(data.offeredSources.map((entry) => entry.iconId), ["amazon", "chase", "github", "steam", "venmo"]);
  assert.deepEqual(buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [] } })), language: "en-US" }).offeredSources, []);
});

test("Home tracks a rejected summary separately from the source record count", () => {
  const complete = buildHomeViewModel({ ...(base({ summary: null, summaryFailed: true })), language: "en-US" });
  assert.equal(complete.recordCount, "0");
  assert.equal(complete.warning, false);
  assert.equal(complete.summaryError, true);
  const paged = buildHomeViewModel({ ...(base({ summary: null, summaryFailed: true, sourcePage: { hasMore: true, kind: "ok", sources: [] } })), language: "en-US" });
  assert.equal(paged.recordCount, null);
  assert.equal(paged.warning, false);
  assert.equal(paged.summaryError, true);
});

// Round 11 (F1): an empty Data sources list never contradicts the count or the Needs you rows.
test("the empty Data sources line agrees with what is listed above", async () => {
  const { sourcesEmptyLine } = await import("./standing-view-model.ts");
  assert.equal(sourcesEmptyLine({ needingSources: [], total: 0 }), "No active data sources.");
  assert.equal(sourcesEmptyLine({ needingSources: [{ name: "Steam" }], total: 1 }), "Steam is listed above under Needs you.");
  assert.equal(sourcesEmptyLine({ needingSources: [{ name: "A" }, { name: "B" }, { name: "C" }], total: 3 }), "All 3 are listed above under Needs you.");
  assert.equal(sourcesEmptyLine({ needingSources: [{ name: "Steam" }], total: 3 }), "The rest are not active.");
  assert.equal(sourcesEmptyLine({ needingSources: [], total: 1 }), "No active data sources.");
});

test("one-time imports alone or beside current sources are not needs", () => {
  for (const sources of [[statusSource(18, "Pocket")], [statusSource(18, "Pocket"), statusSource(19, "Spotify")]]) {
    assert.equal(buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" }).needsVisible, false);
    assert.match(sourceStatusWords(sources[0]!, { now: NOW }).words, /Imported/);
    assert.equal(sources[0]!.total_records, 20);
  }
});


test("Home uses the successful app-scoped read time and gives denied-only apps no last read", () => {
  const inputs = base({ grants: [grant("a", "Atlas"), grant("b", "Beacon")] });
  const registrations = appsReadsOf(inputs).appRegistrations!.map((app, index) => ({
    ...app,
    sources: app.sources.map((row) => ({ ...row, last_read_at: index === 0 ? SUCCESS : null })),
  }));
  const data = buildHomeViewModel({ ...(withApps(inputs, {
    appRegistrations: registrations,
    traces: [
      trace("Atlas", "succeeded", SUCCESS),
      trace("Atlas", "denied", "2026-11-24T11:59:00Z"),
      trace("Beacon", "denied", "2026-11-24T11:59:00Z"),
    ],
  })), language: "en-US" });
  assert.equal(data.apps.find((app) => app.name === "Atlas")?.lastRead, "2 hours ago");
  assert.equal(data.apps.find((app) => app.name === "Beacon")?.lastRead, null);
});
test("Home uses the same later client-attributed read as Apps even without a grant on that read", async () => {
  const { groupGrantAccessByApp, formatAppLastRead } = await import("../../apps/app-access.ts");
  const { applyAppReading } = await import("../../apps/app-reading.ts");
  const { appReadsPhrase } = await import("../../apps/app-rows.tsx");
  const inputs = base({grants:[grant("a","Atlas")]});
  const lastReads = [{client_id:"Atlas",last_at:"2026-11-24T11:30:00.000Z",looked_at:null,sources:[]}];
  const projectedApps = groupGrantAccessByApp(appsReadsOf(inputs).appRegistrations!,NOW.getTime()).map(app=>applyAppReading(app,lastReads));
  const app = projectedApps.find(row=>row.name==="Atlas")!;
  const home = buildHomeViewModel({ ...(withApps(inputs,{projectedApps})), language: "en-US" }).apps.find(row=>row.name==="Atlas")!;
  assert.equal(app.lastRead,lastReads[0]!.last_at);
  assert.equal(home.lastRead,formatAppLastRead(app.lastRead,NOW.getTime(),PERSON));
  assert.equal(home.reads,appReadsPhrase(app));
});
test("Home says an app looked at what it can read, and keeps 'never read' for an app that made no call", async () => {
  const { groupGrantAccessByApp } = await import("../../apps/app-access.ts");
  const { applyAppReading } = await import("../../apps/app-reading.ts");
  const { appHomeReadingLine } = await import("../../apps/app-access-words.ts");
  const inputs = base({grants:[grant("a","Atlas"),grant("b","Beacon")]});
  const lastReads = [{client_id:"Atlas",last_at:null,looked_at:"2026-11-24T11:30:00.000Z",sources:[]}];
  const projectedApps = groupGrantAccessByApp(appsReadsOf(inputs).appRegistrations!,NOW.getTime()).map(app=>applyAppReading(app,lastReads,NOW.getTime()));
  const apps = buildHomeViewModel({ ...(withApps(inputs,{projectedApps})), language: "en-US" }).apps;
  const atlas = apps.find(row=>row.name==="Atlas")!;
  const beacon = apps.find(row=>row.name==="Beacon")!;
  assert.equal(atlas.lastRead,null);
  assert.equal(atlas.lastLooked,"30 minutes ago");
  assert.equal(appHomeReadingLine(atlas.reads,atlas.lastRead,atlas.lastLooked ?? null),`${atlas.reads} · looked at what it can read 30 minutes ago · no records read yet`);
  assert.equal(beacon.lastLooked ?? null,null);
  assert.equal(appHomeReadingLine(beacon.reads,beacon.lastRead,beacon.lastLooked ?? null),`${beacon.reads} · has not read anything yet`);
});
test("Home counts apps the way Apps does: each verified document is an app, and a lookalike stays apart", async () => {
  const { groupGrantAccessByApp } = await import("../../apps/app-access.ts");
  const inputs = base({ grants: [grant("a", "Atlas")] });
  const [template] = appsReadsOf(inputs).appRegistrations!;
  const named = (client_id: string, client_name: string, verified: boolean) => ({
    ...template!, client_id, client_name, return_host: "chatgpt.com", domain_control_verified: verified,
    sources: template!.sources.map((row) => ({ ...row, grant_ids: [client_id], active_grant_ids: [client_id] })),
  });
  const appRegistrations = [
    named("https://chatgpt.com/metadata/a", "ChatGPT", true),
    named("https://chatgpt.com/metadata/b", "ChatGPT", true),
    named("https://chatgpt.com/metadata/c", "ChatGPT", true),
    named("cli_lookalike", "ChatGPT", false),
  ];
  const home = buildHomeViewModel({ ...(withApps(inputs, { appRegistrations })), language: "en-US" });
  const apps = groupGrantAccessByApp(appRegistrations, NOW.getTime()).filter((app) => app.state === "reading");
  assert.equal(apps.length, 4);
  assert.equal(home.apps.length, apps.length);
});
test("Home never names apps from opaque or URL identifiers and stopped access is not readable", () => {
  for (const id of ["client_8f7150a998", "https://untrusted.example/oauth/client"]) {
    const inputs = base({ grants: [grant("g", id)] });
    const registrations = appsReadsOf(inputs).appRegistrations!.map((app) => ({
      ...app,
      client_name: id,
      client_name_source: "client_id" as const,
      return_host: null,
    }));
    const data = buildHomeViewModel({ ...(withApps(inputs, { appRegistrations: registrations })), language: "en-US" });
    assert.ok(data.apps.every((app) => !app.name.includes(id)));
    assert.equal(
      buildHomeViewModel({ ...(withApps(inputs, {
        appRegistrations: registrations.map((app) => ({
          ...app,
          sources: app.sources.map((row) => ({ ...row, in_force: false, active_grant_ids: [] })),
        })),
      })), language: "en-US" }).apps.length,
      0,
    );
  }
});

test("Home formats the record total but omits the counts subtitle for one source", () => {
  const source = statusSource(19, "Library", { total_records: 12_345, total_records_state: "known", stream_records: [] });
  const data = buildHomeViewModel({
    ...base({ sourcePage: { kind: "ok", hasMore: false, sources: [source] } }),
    language: "de-DE",
  });
  assert.equal(data.recordCount, "12.345");
  assert.equal(data.subtitle, null);
});

test("pending Home records use available sizing counts without changing displayed facts", () => {
  for (const count of [0, 1, 3, 8, 20]) {
    const data = buildHomeViewModel({ ...(base({ summary: null, sourcePage: { kind: "ok", hasMore: false, sources: [statusSource(19, "Steam", { total_records: count, total_records_state: "known", stream_records: [] })] } })), language: "en-US" });
    assert.equal(data.recordPlaceholderRows, Math.min(8, count));
  }
  const unknown = statusSource(19, "Steam", { total_records: 0, total_records_state: "unknown", stream_records: [] });
  const sourcePage = { kind: "ok" as const, hasMore: false, sources: [unknown] };
  assert.equal(buildHomeViewModel({ ...(base({ sourcePage, summary: null })), language: "en-US" }).recordPlaceholderRows, 8);
  assert.equal(buildHomeViewModel({ ...(base({ sourcePage, summary: { ...SUMMARY, record_count: 3, projection: { state: "fresh" } } })), language: "en-US" }).recordPlaceholderRows, 3);
  assert.equal(buildHomeViewModel({ ...(base({ sourcePage, summary: { ...SUMMARY, record_count: 0, projection: { state: "stale" } } })), language: "en-US" }).recordPlaceholderRows, 8);
  assert.equal(buildHomeViewModel({ ...(base({ sourcePage, summary: { ...SUMMARY, record_count: 0, projection: { state: "refreshing" } } })), language: "en-US" }).recordPlaceholderRows, 8);
  const three = { ...sourcePage, sources: [statusSource(19, "Steam", { total_records: 3, total_records_state: "known" })] };
  assert.equal(buildHomeViewModel({ ...(base({ sourcePage: three, summary: { ...SUMMARY, record_count: 0, projection: { state: "fresh" } } })), language: "en-US" }).recordPlaceholderRows, 0);
});

test("stale summary and unobserved source counts are sizing hints only", () => {
  const sourcePage = { kind: "ok" as const, hasMore: false, sources: [statusSource(19, "Steam", { total_records: 3, total_records_state: "unobserved", stream_records: [] })] };
  for (const summary of [null, { ...SUMMARY, record_count: 3, projection: { state: "stale" as const } }, { ...SUMMARY, record_count: 0, projection: { state: "stale" as const } }]) {
    const data = buildHomeViewModel({ ...(base({ sourcePage, summary })), language: "en-US" });
    assert.equal(data.recordPlaceholderRows, 3);
    assert.equal(data.recordCount, null, "a sizing hint never becomes a displayed record total");
  }
});

test("Home and Data sources agree about stopped sources and explicit retry evidence", () => {
  const stopped = (name: string, schedule: RefConnectorSummary["schedule"]) => statusSource(20, name, {
    owner_state: { ...HEALTHY_STATE, owner_of_state: "maintainer", resolver: "blocked_maintainer" },
    last_run: {
      event_count: 0, failure_reason: null, first_at: SUCCESS, finished_at: SUCCESS,
      last_at: SUCCESS, run_id: "run-stopped", started_at: SUCCESS, status: "failed",
    },
    schedule,
  });
  const automatic = {
    enabled: true, effective_mode: "automatic", interval_seconds: 3600,
    ineligibility_reason: null, human_attention_needed: false, scheduler_backoff: null,
  } as NonNullable<RefConnectorSummary["schedule"]>;
  const waiting = { ...stopped("Unconfirmed retry", automatic), source_work: "needs_owner" as const };
  const retrying = { ...stopped("Retry in progress", {
    ...automatic,
    scheduler_backoff: {
      backoff_applied: true, consecutive_failures: 1, next_run_at: "2026-11-24T13:00:00Z",
      reason_class: "transient", recommended_health_state: "cooling_off",
    },
  }), source_work: "system_issue" as const };
  assert.ok(waiting.last_run);
  const review = statusSource(20, "Stopped without a next step", {
    last_run: { ...waiting.last_run, failure_reason: "connector_exit_without_done" },
  });
  const healthy = statusSource(20, "Healthy");
  const sources = [waiting, retrying, review, healthy];
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });

  assert.deepEqual(
    toSourcesView(sources, { now: NOW }).filter(row => row.statusWords.needsYou).map(row => row.displayName),
    ["Unconfirmed retry", "Stopped without a next step"],
  );
  assert.equal(data.needingSources.length, 2);
  assert.equal(data.dataSources.find(row => row.name === "Retry in progress")?.status.row, 16);
});

test("Home groups multiple sources with the same action and keeps links to each source", () => {
  const sources = [statusSource(4, "Ava’s messages"), statusSource(4, "Old books", {
    connection_health: health({ last_success_at: "2026-09-01T12:00:00Z" }),
  })];
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });
  assert.equal(data.needs.length, 1);
  assert.equal(data.needs[0]?.name, "2 data sources need installing again.");
  const [group] = data.needs;
  assert.ok(group?.kind === "group");
  assert.deepEqual(group.items.map((item) => item.actionHref), [
    HREFS.source(sources[1]!.connection_id), HREFS.source(sources[0]!.connection_id),
  ]);
  assert.equal(data.needs[0]?.detail, "Old books and Ava’s messages");
  assert.ok(data.needs[0]?.syncNote?.startsWith("Oldest: "));
});

test("Home caps Sources at five and orders syncing, retrying and last synced", () => {
  const sources = [
    statusSource(20, "A to Z", { connection_health: health({ last_success_at: "2026-11-18T12:00:00Z" }) }),
    statusSource(20, "Zulu"), statusSource(11, "Syncing"),
    ...["C", "D", "E", "F", "G"].map(name => statusSource(20, name, {
      connection_health: health({ last_success_at: "2026-11-18T12:00:00Z" }),
    })),
  ];
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });
  assert.deepEqual(data.dataSources.map(row => row.name), ["Syncing", "Zulu", "A to Z", "C", "D"]);
  assert.equal(data.sourceTotalLink, "All 8 data sources");
});

test("Home counts distinct readable data sources, including overlap with an all-accounts permission", () => {
  const sources = [statusSource(20, "Messenger work"), statusSource(20, "Messenger home")];
  const inputs = base({ grants: [grant("a", "Reader")], sourcePage: { hasMore: false, kind: "ok", sources } });
  const registration = appsReadsOf(inputs).appRegistrations?.[0];
  const source = registration?.sources[0];
  const [first] = sources;
  assert.ok(registration && source && first);
  registration.sources = [
    { ...source, source: { ...source.source, connection_id: first.connection_id } },
    { ...source, source: { ...source.source, connection_id: null }, all_accounts: true, connection_ids: sources.map(row => row.connection_id) },
  ];
  assert.equal(buildHomeViewModel({ ...(inputs), language: "en-US" }).apps[0]?.reads, "2 data sources");
  inputs.sourcePage.hasMore = true;
  assert.equal(buildHomeViewModel({ ...(inputs), language: "en-US" }).apps[0]?.reads, "2 data sources");
  registration.sources = [{ ...source, kinds: ["messages"], source: { ...source.source, connection_id: first.connection_id } }];
  inputs.sourcePage.hasMore = false;
  assert.match(buildHomeViewModel({ ...(inputs), language: "en-US" }).apps[0]?.reads ?? "", /messages/i);
});

test("Home uses the same app projection as Apps for counts and last read", async () => {
  const { buildAppPractice } = await import("../../apps/app-practice.ts");
  const { appReadsPhrase } = await import("../../apps/app-rows.tsx");
  const { formatAppLastRead } = await import("../../apps/app-access.ts");
  const app = buildAppPractice("five").apps[0]!;
  app.lastRead = "2026-11-21T00:00:00Z";
  const home = buildHomeViewModel({ ...(base({ projectedApps: [app] })), language: "en-US" });
  assert.equal(home.apps[0]?.reads, appReadsPhrase(app));
  assert.equal(home.apps[0]?.lastRead, formatAppLastRead(app.lastRead, NOW.getTime(), PERSON));
});


test("Home and Syncs agree on unknown failure attention", () => {
  for (const [name, count, scheduled, expected] of [["first", 1, true, 0], ["third", 3, true, 1], ["after success", 1, true, 0], ["manual", 0, false, 1]] as const) {
    const schedule = scheduled ? { enabled: true, effective_mode: "automatic", human_attention_needed: false, ineligibility_reason: null, next_due_at: "2026-11-24T13:00:00Z" } as RefConnectorSummary["schedule"] : null;
    const source = statusSource(19, "Example", {
      owner_state: { ...HEALTHY_STATE, resolver: "blocked_maintainer", owner_of_state: "maintainer" },
      last_run: { event_count: 0, failure_reason: "unclassified_failure", finished_at: SUCCESS, first_at: SUCCESS, last_at: SUCCESS, run_id: "failed", started_at: SUCCESS, status: "failed" },
      schedule, scheduled_failure_streak: count, source_work: expected ? "needs_owner" : "system_issue", streams: ["messages"],
    });
    const home = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [source] } })), language: "en-US" });
    const syncs = buildSyncsViewModel({ connectors: [source], runs: [] });
    assert.equal(home.needingSources.length, expected, `${name}: Home`);
    assert.equal(syncs.band.needYourHand, expected, `${name}: Syncs`);
  }
});

test("Home names the first two sources in a group, then how many more", () => {
  const sources = ["Ava’s messages", "Old books", "Library", "Photos"].map((name, index) =>
    statusSource(4, name, { connection_health: health({ last_success_at: `2026-09-0${index + 1}T12:00:00Z` }) }));
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });
  assert.equal(data.needs[0]?.detail, "Ava’s messages, Old books, and 2 more");
});

test("Home uses the viewer's added date to name a source with an off-page sibling", () => {
  const source = statusSource(4, "Gmail", {
    connection_added_at: "2026-11-24T02:00:00Z",
    connection_has_sibling: true,
  });
  const home = buildHomeViewModel({
    ...base({ sourcePage: { hasMore: true, kind: "ok", sources: [source] } }),
    language: "en-US",
    zone: "America/Chicago",
  });
  assert.equal(home.needs.find(need => need.kind === "source")?.name, "Gmail, added Nov\u00a023");
});

test("Home keeps the saved account name regardless of inventory size", () => {
  const office = statusSource(20, "Parcel service - Office", {
    connection_id: "parcel-office",
    connector_id: "parcel",
    connector_display_name: "Parcel service",
    status: "active",
  });
  const other = { ...office, connection_id: "parcel-home", display_name: "Parcel service - Home" };
  const model = (sources: RefConnectorSummary[], hasMore: boolean) => buildHomeViewModel(
    { ...base({ sourcePage: { hasMore, kind: "ok", sources } }), language: "en-US" },
  );
  assert.equal(model([office], false).dataSources[0]?.name, "Parcel service · Office");
  assert.equal(model([office], true).dataSources[0]?.name, "Parcel service · Office");
  assert.deepEqual(new Set(model([office, other], false).dataSources.map(row => row.name)),
    new Set(["Parcel service · Home", "Parcel service · Office"]));
});

test("Home distinguishes collector accounts in the same Needs you group", () => {
  const sources = ["Parcel service - Laptop", "Parcel service - Office"].map((name, index) =>
    statusSource(8, name, {
      connection_id: `parcel-${index}`,
      connector_id: "parcel",
      connector_display_name: "Parcel service",
      source_kind: "local_device",
    }));
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });
  assert.match(data.needs.find((need) => need.kind === "group")?.detail ?? "", /Parcel service · Laptop and Parcel service · Office|Parcel service · Office and Parcel service · Laptop/);
});

test("Home keeps device names and the oldest last-synced date, from the Data sources derivation", () => {
  const collector = (name: string, lastDeviceSyncAt: string, lastIngestAt: string) =>
    statusSource(8, name, {
      connection_health: health({ last_success_at: lastDeviceSyncAt }),
      last_device_sync_at: lastDeviceSyncAt,
      local_device_progress: {
        last_heartbeat_at: SUCCESS,
        last_heartbeat_status: "blocked",
        last_ingest_at: lastIngestAt,
        records_pending: 1,
        source_count: 1,
      },
      source_kind: "local_device",
    });
  // A newer accepted copy (last_ingest_at) does not move the date: Home reads the
  // same last-successful-sync fact as the Data sources row.
  const laptop = collector("Travel laptop", "2026-11-09T12:00:00Z", SUCCESS);
  const office = collector("Office computer", "2026-11-10T12:00:00Z", SUCCESS);
  const home = collector("Home computer", SUCCESS, SUCCESS);
  const model = (sources: RefConnectorSummary[]) => buildHomeViewModel({
    ...base({ sourcePage: { hasMore: false, kind: "ok", sources } }),
    language: "en-US",
  }).needs.find((need) => need.kind === "group");

  for (const sources of [[home, office, laptop], [collector("Travel laptop", "2026-11-09T12:00:00Z", "2026-11-20T12:00:00Z"), home, office]]) {
    const group = model(sources);
    assert.ok(group?.kind === "group");
    assert.deepEqual(group.items.map((item) => item.name), ["Travel laptop", "Office computer", "Home computer"]);
    assert.equal(group.syncNote, "Oldest: Nov 9");
    assert.equal(group.items[0]?.syncNote, "Last synced Nov 9");
  }
});

// Known regression, tracked in home-recent.ts: a collector need carries no stored
// blocked-since fact, so it is undated and never folds out of Home's Needs you,
// however old the heartbeat or last sync is. Dating it by either would be wrong
// (see needingSince). Intended behaviour once a stored blocked-since fact exists
// on the summary: needingSince returns it, and a collector blocked longer than
// RECENT_NEED_MS folds like any other old need. Update this test to read the real
// fact when it lands; until then it pins both halves so neither is lost.
test("a collector need has no date to fold by until a stored blocked-since fact exists", () => {
  const blockedLongAgo = statusSource(8, "Retired laptop", {
    last_device_sync_at: "2026-08-24T12:00:00Z",
    local_device_progress: {
      last_heartbeat_at: "2026-08-24T12:00:00Z",
      last_heartbeat_status: "blocked",
      last_ingest_at: "2026-08-24T12:00:00Z",
      records_pending: 1,
      source_count: 1,
    },
    source_kind: "local_device",
  });
  // Today: undated, so shown as recent even months later (the regression).
  assert.equal(needingSince(blockedLongAgo, "collector"), null);
  assert.equal(isRecentNeed(needingSince(blockedLongAgo, "collector"), NOW.getTime()), true);
  // Generic isRecentNeed expiry only (not the collector fold): a date older
  // than a week is not recent. This does not pin needingSince returning a
  // blocked-since fact, because no such fact exists yet; when it lands, drive
  // this assertion through needingSince(source, "collector") instead of a
  // literal date, so a heartbeat/last-sync date cannot pass it.
  assert.equal(isRecentNeed("2026-08-24T12:00:00Z", NOW.getTime()), false);
  assert.equal(isRecentNeed("2026-11-23T12:00:00Z", NOW.getTime()), true);
});

test("an old failed run does not date the Home waiting group", () => {
  const failedAt = "2026-10-25T12:00:00Z";
  const healthyAt = "2026-11-01T12:00:00Z";
  const never = statusSource(8, "Never synced", {
    connection_id: "waiting-failed",
    connection_health: health({ last_success_at: null }),
    last_device_sync_at: null, last_successful_run: null,
    last_run: { run_id: "failed", event_count: 0, started_at: failedAt,
      finished_at: failedAt, first_at: failedAt, last_at: failedAt,
      status: "failed", failure_reason: "unclassified_failure" },
  });
  const synced = statusSource(8, "Synced", {
    connection_id: "waiting-synced",
    connection_health: health({ last_success_at: healthyAt }),
    last_device_sync_at: healthyAt, last_run: null,
  });
  const rows = [synced, never].map(source => ({
    id: source.connection_id, source, name: source.connector_display_name ?? "Source",
    href: HREFS.source(source.connection_id), actionSurface: null, sortAt: healthyAt,
    status: sourceStatusWords(source, { now: NOW }),
  }));
  const [group] = sourceNeedGroup("waiting", rows, NOW, PERSON);
  assert.ok(group?.kind === "group");
  assert.equal(group.items[0]?.id, "waiting-failed");
  assert.equal(group.syncNote, null, "an old failure is not a successful sync");
});

test("never-synced waiting sources order by name, not by their failed-run times", () => {
  const neverSynced = (name: string, failedAt: string) => {
    const source = statusSource(8, name, {
      connection_id: `waiting-${name.toLowerCase()}`,
      connection_health: health({ last_success_at: null }),
      last_device_sync_at: null, last_successful_run: null,
      last_run: { run_id: `failed-${name}`, event_count: 0, started_at: failedAt,
        finished_at: failedAt, first_at: failedAt, last_at: failedAt,
        status: "failed", failure_reason: "unclassified_failure" },
      owner_state: { ...HEALTHY_STATE, evidence_as_of: failedAt },
    });
    return { id: source.connection_id, source, name, href: HREFS.source(source.connection_id),
      actionSurface: null, sortAt: failedAt, status: sourceStatusWords(source, { now: NOW }) };
  };
  // Swapping which source failed earlier must not swap the order.
  for (const [alphaFailed, betaFailed] of [["2026-10-01T12:00:00Z", "2026-11-20T12:00:00Z"],
    ["2026-11-20T12:00:00Z", "2026-10-01T12:00:00Z"]] as const) {
    const rows = [neverSynced("Beta", betaFailed), neverSynced("Alpha", alphaFailed)];
    const [group] = sourceNeedGroup("waiting", rows, NOW, PERSON);
    assert.ok(group?.kind === "group");
    assert.deepEqual(group.items.map((item) => item.name), ["Alpha", "Beta"]);
    assert.equal(group.syncNote, null, "neither source has a successful sync to date the group by");
  }
});

test("only waiting and collector groups put never-synced first and omit the Oldest date", () => {
  const syncedAt = "2026-09-24T12:00:00Z";
  const row = (name: string, lastSuccess: string | null) => {
    const source = statusSource(8, name, {
      connection_id: `stopped-${name.toLowerCase()}`,
      connection_health: health({ last_success_at: lastSuccess }),
      last_device_sync_at: lastSuccess, last_run: null,
      last_successful_run: null,
    });
    return { id: source.connection_id, source, name, href: HREFS.source(source.connection_id),
      actionSurface: null, sortAt: lastSuccess, status: sourceStatusWords(source, { now: NOW }) };
  };
  const rows = [row("Never", null), row("Synced", syncedAt)];
  for (const kind of ["sign_in", "install", "stopped"] as const) {
    const [group] = sourceNeedGroup(kind, rows, NOW, PERSON);
    assert.ok(group?.kind === "group");
    assert.deepEqual(group.items.map((item) => item.name), ["Synced", "Never"]);
    assert.equal(group.syncNote, "Oldest: Sep\u00a024");
  }
  for (const kind of ["waiting", "collector"] as const) {
    const [group] = sourceNeedGroup(kind, rows, NOW, PERSON);
    assert.ok(group?.kind === "group");
    assert.deepEqual(group.items.map((item) => item.name), ["Never", "Synced"]);
    assert.equal(group.syncNote, null);
  }

  const alpha = { ...row("Alpha", syncedAt), sortAt: "2026-11-20T12:00:00Z" };
  const beta = { ...row("Beta", syncedAt), sortAt: "2026-10-01T12:00:00Z" };
  const [tied] = sourceNeedGroup("waiting", [beta, alpha], NOW, PERSON);
  assert.ok(tied?.kind === "group");
  assert.deepEqual(tied.items.map((item) => item.name), ["Alpha", "Beta"]);
  assert.equal(tied.syncNote, "Oldest: Sep\u00a024");
});

test("missing, empty and invalid sync dates sort with never-synced sources", () => {
  const row = (name: string, at: string | null) => {
    const source = statusSource(8, name, {
      connection_id: `time-${name}`,
      connection_health: health({ last_success_at: at }),
      last_device_sync_at: at, last_successful_run: null, last_run: null,
    });
    return { id: source.connection_id, source, name, href: HREFS.source(source.connection_id),
      actionSurface: null, sortAt: at, status: sourceStatusWords(source, { now: NOW }) };
  };
  const rows = [row("Zulu", null), row("Recent", "2026-11-02T12:00:00Z"), row("Alpha", "not-a-date"),
    row("Empty", ""), row("Early", "2026-10-01T12:00:00Z")];
  for (const ordered of [rows, [...rows].reverse(), [...rows.slice(2), ...rows.slice(0, 2)]]) {
    const [waiting] = sourceNeedGroup("waiting", ordered, NOW, PERSON);
    assert.ok(waiting?.kind === "group");
    assert.deepEqual(waiting.items.map((item) => item.name), ["Alpha", "Empty", "Zulu", "Early", "Recent"]);
    assert.equal(waiting.syncNote, null);
    const [stopped] = sourceNeedGroup("stopped", ordered, NOW, PERSON);
    assert.ok(stopped?.kind === "group");
    assert.deepEqual(stopped.items.map((item) => item.name), ["Early", "Recent", "Alpha", "Empty", "Zulu"]);
    assert.ok(stopped.syncNote?.startsWith("Oldest: "));
  }
});

test("Home and the Data sources row name the same last synced date", () => {
  const earlierSuccess = "2026-11-01T12:00:00Z";
  const failedAt = "2026-11-23T12:00:00Z";
  const run = (at: string, status: "failed" | "succeeded") => ({
    event_count: 0,
    failure_reason: status === "failed" ? "unclassified_failure" : null,
    finished_at: at,
    first_at: at,
    last_at: at,
    run_id: `run-${status}`,
    started_at: at,
    status,
  });
  const account = (name: string, syncedAt: string | null) => statusSource(8, name, {
    connection_health: health({ last_success_at: syncedAt }),
    last_device_sync_at: syncedAt,
    last_run: run(failedAt, "failed"),
    last_successful_run: syncedAt ? run(syncedAt, "succeeded") : null,
    local_device_progress: {
      last_heartbeat_at: failedAt,
      last_heartbeat_status: "blocked",
      last_ingest_at: "2026-11-20T12:00:00Z",
      records_pending: 1,
      source_count: 1,
    },
    source_kind: "local_device",
  });
  const homeNote = (source: RefConnectorSummary) => buildHomeViewModel({
    ...base({ sourcePage: { hasMore: false, kind: "ok", sources: [source] } }),
    language: "en-US",
  }).needs[0]?.syncNote ?? null;

  // The latest run failed after an earlier success: both surfaces keep the earlier
  // successful date, not the failed run's or the accepted copy's date.
  const failedAfterSuccess = account("Travel laptop", earlierSuccess);
  assert.match(homeNote(failedAfterSuccess) ?? "", /^Last synced Nov\s1$/);
  assert.equal(toSourcesView([failedAfterSuccess], { now: NOW })[0]?.listSync?.at, earlierSuccess);

  // No successful run yet: neither surface names a last synced date.
  const neverSynced = account("Office computer", null);
  assert.equal(homeNote(neverSynced), null);
  assert.equal(toSourcesView([neverSynced], { now: NOW })[0]?.listSync?.at, null);

  const failedWithoutSuccess = { ...neverSynced, last_run: run(earlierSuccess, "failed") };
  const group = buildHomeViewModel({
    ...base({ sourcePage: { hasMore: false, kind: "ok", sources: [failedAfterSuccess, failedWithoutSuccess] } }),
    language: "en-US",
  }).needs.find(need => need.kind === "group");
  assert.ok(group?.kind === "group");
  assert.equal(group.items[0]?.name, "Office computer");
  assert.equal(group.syncNote, null, "a failed run is not the group’s oldest successful sync");
});

test("the sources summary counts only what was read, and drops what it cannot back", () => {
  const sources = [statusSource(20, "A"), statusSource(20, "B")];
  const complete = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });
  assert.match(complete.sourcesSummary ?? "", /^2 data sources( · \d+ synced today)?$/);
  const partial = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: true, kind: "ok", sources } })), language: "en-US" });
  assert.equal(partial.sourcesSummary, null);
  const failed = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "error", sources: [] } })), language: "en-US" });
  assert.equal(failed.sourcesSummary, null);
});

test("homeSourcesSummary says synced today only when some synced today", async () => {
  const { homeSourcesSummary } = await import("./home-copy.ts");
  assert.equal(homeSourcesSummary(34, 22), "34 data sources · 22 synced today");
  assert.equal(homeSourcesSummary(1, 0), "1 data source");
});

test("a source that needs you on a later page of the read is in Needs you, not left out", async () => {
  const { loadHomeSourcePages } = await import("../../lib/home-source-pages.ts");
  const pages: Record<string, { object: "list"; data: RefConnectorSummary[]; has_more: boolean; next_cursor?: string }> = {
    first: { object: "list", data: [statusSource(20, "Fine one")], has_more: true, next_cursor: "two" },
    two: { object: "list", data: [statusSource(4, "Late one")], has_more: false },
  };
  const read = await loadHomeSourcePages<RefConnectorSummary>({ cursor: undefined }, async ({ cursor }) => pages[cursor ?? "first"]!);
  assert.equal(read.kind, "ok");
  if (read.kind !== "ok") return;
  const data = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: read.hasMore, kind: "ok", sources: [...read.items] } })), language: "en-US" });
  assert.equal(data.needsVisible, true);
  assert.equal(data.needs[0]?.name, "Late one");
  // The count comes from every source the fold read, not from the first page's length.
  assert.equal(data.needingSources.length, 1);
  assert.equal(data.needingSources[0]?.name, "Late one");
  assert.match(data.sourcesSummary ?? "", /^2 data sources/);
  assert.equal(data.dataSourceCount, "2");
});


test("Home and Apps show active service access and omit removed connections", async () => {
  const { groupGrantAccessByApp } = await import("../../apps/app-access.ts");
  const { appReadsPhrase, appRowData } = await import("../../apps/app-rows.tsx");
  const { appSourceCount } = await import("../../apps/unused-apps.ts");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const inputs = base({ grants: [grant("a", "Atlas")] });
  const [registration] = appsReadsOf(inputs).appRegistrations ?? [];
  assert.ok(registration);
  const [source] = registration.sources;
  assert.ok(source);
  const service = { ...source, source: { ...source.source, connection_id: null }, all_accounts: false, last_read_at: SUCCESS };
  const removed = { ...source, source: { ...source.source, connection_id: "removed" } };
  const inventory = new Map([["mail", "Mail"], ["mail2", "Mail 2"]]);
  for (const sources of [[service], [service, removed]]) {
    const projectedApps = groupGrantAccessByApp([{ ...registration, sources }], NOW.getTime(), [], inventory);
    const [app] = projectedApps;
    const [home] = buildHomeViewModel({ ...(withApps(inputs, { projectedApps })), language: "en-US" }).apps;
    assert.ok(app && home);
    assert.equal(home.reads, appReadsPhrase(app));
    const second = appRowData(app, { language: "en-US", now: NOW.getTime(), zone: PERSON.zone }).second;
    assert.ok((typeof second === "string" ? second : renderToStaticMarkup(second as never)).includes(home.reads));
    assert.equal(home.lastRead, "2 hours ago");
    assert.equal(app.sourceAccess.length, 1);
    assert.equal(appSourceCount(app), 1);
    assert.equal(app.lastRead, SUCCESS);
  }
  const projectedApps = groupGrantAccessByApp([{ ...registration, sources: [removed] }], NOW.getTime(), [], inventory);
  assert.equal(projectedApps[0]?.status, "Removed");
  assert.equal(buildHomeViewModel({ ...(withApps(inputs, { projectedApps })), language: "en-US" }).apps.length, 0);
});

test("Home waits for the apps reads only when the source read succeeded and shows no data source", () => {
  const some = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [statusSource(20, "Fine one")] } })), language: "en-US" });
  assert.equal(some.needsApps, false);
  assert.equal(some.firstRun, false);
  assert.equal(some.noSources, false);
  assert.equal(buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [] } })), language: "en-US" }).needsApps, true);
  // A failed source read rules setup out by itself, so Home does not wait on the apps for it.
  assert.equal(buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "error", sources: [] } })), language: "en-US" }).needsApps, false);
});

test("the stand-in for unread apps changes nothing Home says about sources, needs or its subtitle", () => {
  const sources = [statusSource(20, "Fine one"), statusSource(4, "Late one")];
  const read = buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources }, grants: [grant("a", "Atlas")] })), language: "en-US" });
  const standIn = buildHomeViewModel({ ...(base({ apps: APPS_NOT_READ, sourcePage: { hasMore: false, kind: "ok", sources } })), language: "en-US" });
  for (const key of ["subtitle", "needs", "dataSources", "sourcesSummary", "firstRun", "noSources", "needsVisible", "recordCount"] as const) {
    assert.deepEqual(standIn[key], read[key], key);
  }
});

test("unread apps are not read-and-empty: three distinct states, and unread apps state nothing", () => {
  const sources = [statusSource(20, "Fine one")];
  const sourcePage = { hasMore: false, kind: "ok" as const, sources };
  const unread = buildHomeViewModel({ ...(base({ apps: APPS_NOT_READ, sourcePage })), language: "en-US" });
  const empty = buildHomeViewModel({ ...(base({ sourcePage })), language: "en-US" });
  const failed = buildHomeViewModel({ ...(base({ sourcePage, grantsFailed: true })), language: "en-US" });
  assert.deepEqual([unread.appsState, empty.appsState, failed.appsState], ["not-read", "empty", "failed"]);
  assert.deepEqual(unread.apps, []);
  // Unread is not zero: a count Home has not read must not look like "no tokens".
  assert.equal(unread.activeTokenCount, null);
  assert.equal(empty.activeTokenCount, 0, "a read that found none is zero");
  assert.equal(unread.allAppsLink, null);
  assert.equal(unread.allTokensLink, false);
  // With no source and the apps unread, Home cannot call this a first run: first run says no app has ever read.
  const noSource = buildHomeViewModel({ ...(base({ apps: APPS_NOT_READ })), language: "en-US" });
  assert.equal(noSource.firstRun, false);
  assert.equal(noSource.appsState, "not-read");
});

// ─── Home opens on what the product just did (design pass 1204, item 5) ───────────────────────────────

Object.assign(globalThis, { React });
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

/** A source that needs installing again, whose need is dated `at` by the failed run that surfaced it. */
function needSince(at: string, name: string, overrides: Partial<RefConnectorSummary> = {}): RefConnectorSummary {
  const source = statusSource(4, name);
  return {
    ...source,
    last_run: { ...source.last_run!, finished_at: at, last_at: at, started_at: at, status: "failed" },
    owner_state: { ...HEALTHY_STATE, evidence_as_of: at, posture: "frozen-since-last-run" },
    ...overrides,
  };
}

const homeOf = (sources: RefConnectorSummary[], extra: Partial<HomeInputs> = {}) =>
  buildHomeViewModel({ ...{ ...base({ sourcePage: { hasMore: false, kind: "ok", sources } }), ...extra } as HomeInputs, language: "en-US" });

test("a need from 3 days ago leads Home as a row, and the quiet line stays away", () => {
  const home = homeOf([needSince(ago(3), "Library")]);
  assert.deepEqual(home.needs.map((need) => need.name), ["Library"]);
  assert.equal(home.needsVisible, true);
  assert.equal(home.olderNeeds, null);
});

test("older reinstall needs link to the Data sources group and count recent members too", () => {
  const home = homeOf([needSince(ago(3), "Library"), needSince(ago(20), "Orders"), needSince(ago(95), "Photos")]);
  assert.deepEqual(home.needs.map((need) => need.name), ["Library"], "only this week’s need is a row");
  assert.deepEqual(home.olderNeeds, [{ href: "/sources?need=install#older-source-needs", line: "3 data sources need installing again." }]);

  const onlyOld = homeOf([needSince(ago(95), "Photos")]);
  assert.equal(onlyOld.needsVisible, false, "no recent need: Needs you is not shown");
  assert.equal(onlyOld.olderNeeds?.[0]?.line, "1 data source has been waiting more than a week");
  assert.equal(onlyOld.needingSources.length, 1, "the full group stays counted for the Data sources list");
});

test("a just-reinstalled source that is syncing normally is not in Needs you or the reinstall total", () => {
  const lastRun = {
    event_count: 4, failure_reason: null, finished_at: null, first_at: ago(0.01), last_at: ago(0.01),
    needs_input: false, object: "run_summary" as const, provider_id: null,
    run_id: "run-library-reinstall", started_at: ago(0.01), status: "started" as const,
  };
  const syncing = needSince(ago(0.01), "Library", {
    last_run: lastRun,
    owner_state: { ...HEALTHY_STATE, evidence_as_of: ago(0.01), posture: "observed", resolver: "collecting" },
  });
  const home = homeOf([syncing, needSince(ago(20), "Orders"), needSince(ago(95), "Photos")]);
  assert.deepEqual(home.needs.map((need) => need.name), [], "a syncing source needs nothing from the person");
  assert.deepEqual(home.olderNeeds, [{ href: "/sources?need=install#older-source-needs", line: "2 data sources need installing again." }]);
  assert.ok(home.dataSources.some((row) => row.name === "Library"), "the syncing source is listed with the data sources");
});

test("a reinstall run does not hide a live owner-input or pending requirement", () => {
  const at = ago(0.005);
  const fixture = needSince(at, "Library");
  const run = { ...fixture.last_run!, started_at: at, finished_at: null, status: "started" as const };
  for (const source of [
    { ...fixture, last_run: { ...run, needs_input: false }, owner_state: { ...HEALTHY_STATE, resolver: "needs_owner" as const } },
    { ...fixture, last_run: { ...run, needs_input: true }, owner_state: { ...HEALTHY_STATE, resolver: "collecting" as const } },
    { ...fixture, last_run: { ...run, status: "pending" as const, needs_input: false }, owner_state: { ...HEALTHY_STATE, resolver: "collecting" as const } },
  ]) {
    assert.ok(homeOf([source]).needingSources.some(row => row.name === "Library"));
  }
});

test("the reinstall heading counts only sources that belong to the destination group", () => {
  const active = [needSince(ago(20), "Orders"), needSince(ago(95), "Photos")];
  const unfinished = needSince(ago(25), "Library", { total_records: 0, total_records_state: "known_zero" });
  const home = homeOf([...active, unfinished]);

  assert.equal(home.needingSources.length, 3, "Home can see the unfinished source");
  assert.deepEqual(home.olderNeeds, [
    { href: "/sources?need=install#older-source-needs", line: "2 data sources need installing again." },
    { href: "/sources#older-source-needs", line: "1 data source has been waiting more than a week" },
  ]);
  assert.deepEqual(homeOf([active[0]!, unfinished]).olderNeeds, [
    { href: "/sources#older-source-needs", line: "2 data sources have been waiting more than a week" },
  ], "a single eligible source cannot open a group");
});

test("a need is recent for exactly seven days, and a request is dated by when it was made", () => {
  assert.equal(homeOf([needSince(new Date(NOW.getTime() - 7 * DAY).toISOString(), "Edge")]).olderNeeds, null);
  assert.ok(homeOf([needSince(new Date(NOW.getTime() - 7 * DAY - 60_000).toISOString(), "Edge")]).olderNeeds);
  const home = homeOf([needSince(ago(20), "Orders")], { approvals: [approval("a-new", "Atlas", ago(1)), approval("a-old", "Northstar", ago(10))] });
  assert.deepEqual(home.needs.map((need) => need.kind), ["approval"]);
  assert.deepEqual(home.olderNeeds, [
    { href: "/sources#older-source-needs", line: "1 data source has been waiting more than a week" },
    { href: "/apps", line: "1 request has been waiting more than a week" },
  ], "one line per kind, each linking to the page that lists that kind, so the request can be reached");
  const requestOnly = homeOf([], { approvals: [approval("a-old", "Northstar", ago(10))] });
  assert.deepEqual(requestOnly.olderNeeds, [{ href: "/apps", line: "1 request has been waiting more than a week" }]);
});

test("a failure streak is dated by when the streak began, only while it is the streak behind the need", () => {
  const streak = (since: string | null, lastSuccess: string | null, count = 3) => needSince(ago(0.04), "Library", {
    connection_health: health({ last_success_at: lastSuccess }),
    scheduled_failure_streak: count,
    ...(since === null ? {} : { scheduled_failure_streak_since: since }),
  });
  // Idle for a month after the last success, then two failures today: a need that is hours old, not a month old.
  assert.equal(homeOf([streak(ago(0.05), ago(30), 2)]).olderNeeds, null);
  assert.deepEqual(homeOf([streak(ago(0.05), ago(30), 2)]).needs.map((need) => need.name), ["Library"]);
  // Failing since 95 days ago, though the last attempt was an hour ago: old.
  assert.ok(homeOf([streak(ago(95), ago(96))]).olderNeeds);
  assert.equal(homeOf([streak(ago(95), ago(96))]).needsVisible, false);
  // A reference that does not say when the streak began: two or more failures are of unknown age and stay a row.
  assert.equal(homeOf([streak(null, ago(95))]).olderNeeds, null);
  assert.equal(homeOf([streak(null, ago(95))]).needsVisible, true);
  // The reference says the streak is not behind the failure shown (a later manual run): the current run dates it.
  const manual = (failedAt: string) => needSince(failedAt, "Library", { connection_health: health({ last_success_at: ago(95) }), scheduled_failure_streak: 3, scheduled_failure_streak_since: null });
  assert.equal(homeOf([manual(ago(0.04))]).olderNeeds, null, "a manual failure today is a row, whatever old scheduled streak sits behind it");
  assert.deepEqual(homeOf([manual(ago(0.04))]).needs.map((need) => need.name), ["Library"]);
  assert.ok(homeOf([manual(ago(40))]).olderNeeds, "and a manual failure 40 days ago is old, not unknown");
  // One failure that is not a streak is dated by the failed run itself.
  assert.equal(homeOf([streak(null, ago(95), 1)]).olderNeeds, null);
  assert.ok(homeOf([needSince(ago(40), "Library", { scheduled_failure_streak: 1 })]).olderNeeds);
  // One failure, even when the reference reports a start for it: the failed run's end dates it, not its start.
  // A long run that began 8 days ago and failed today began needing the person today.
  const longRun = needSince(ago(0.04), "Library", { scheduled_failure_streak: 1, scheduled_failure_streak_since: ago(8) });
  assert.equal(homeOf([longRun]).olderNeeds, null);
  assert.deepEqual(homeOf([longRun]).needs.map((need) => need.name), ["Library"]);
});

test("an older need is still a need: Home is not first run or empty while one waits", () => {
  const home = homeOf([], { approvals: [approval("a-old", "Northstar", ago(30))] });
  assert.equal(home.firstRun, false);
  assert.equal(home.noSources, false);
  assert.equal(homeOf([]).noSources || homeOf([]).firstRun, true);
});

test("a need with no date is shown rather than folded away", () => {
  const undated = needSince(ago(95), "Library", { last_run: null, owner_state: { ...HEALTHY_STATE, evidence_as_of: null, posture: "frozen-since-last-run" } });
  assert.deepEqual(homeOf([undated]).needs.map((need) => need.name), ["Library"]);
});

/** An app that read `readAt`, through one in-force permission on the named source. */
function readingGrant(client: string, source: string, readAt: string): GrantSummary {
  return { ...grant(`g-${client}-${source}`, client), connector_id: source.toLowerCase(), last_at: readAt };
}

test("the subtitle names the app that read most recently, and the source, when it read today", () => {
  const inputs = base({ grants: [readingGrant("ChatGPT", "Slack", new Date(NOW.getTime() - 34 * 60_000).toISOString()), readingGrant("Claude", "Gmail", ago(2))] });
  const groups = homeAppGroups(appsReadsOf(inputs), NOW.getTime());
  const line = homeActivityLine({ apps: groups, records: { partial: false, records: 12, sources: 6 }, counts: "34 data sources", now: NOW.getTime(), offset: 0, clock: null, person: PERSON });
  assert.equal(line, "ChatGPT read your Slack 34 minutes ago.");
});

test("with no app read today the subtitle omits source counts when the page was cut short", () => {
  const inputs = base({ grants: [readingGrant("ChatGPT", "Slack", ago(1.5))] });
  const apps = homeAppGroups(appsReadsOf(inputs), NOW.getTime());
  const line = (records: { partial: boolean; records: number; sources: number } | null) =>
    homeActivityLine({ apps, records, counts: "34 data sources", now: NOW.getTime(), offset: 0, clock: null, person: PERSON });
  assert.equal(line({ partial: false, records: 12, sources: 6 }), "12 new records today from 6 data sources.");
  assert.equal(line({ partial: false, records: 1, sources: 1 }), "1 new record today.");
  assert.equal(line({ partial: true, records: 33, sources: 4 }), "At least 33 new records today.");
  assert.equal(line({ partial: true, records: 33, sources: 1 }), "At least 33 new records today.");
  assert.equal(line({ partial: true, records: 1, sources: 1 }), "At least 1 new record today.");
});

test("the Explore badge shows exact counts through 1,000 and 1,000+ above it", () => {
  assert.equal(newRecordsBadge(0), "0");
  assert.equal(newRecordsBadge(1), "1");
  assert.equal(newRecordsBadge(1000), "1,000");
  assert.equal(newRecordsBadge(1001), "1,000+");
  assert.equal(newRecordsBadge(50_000), "1,000+");
});

test("with neither an app read nor a new record today the subtitle is the counts, and nothing when those are unknown", () => {
  const apps = homeAppGroups(appsReadsOf(base({ grants: [readingGrant("ChatGPT", "Slack", ago(3))] })), NOW.getTime());
  const input = { apps, counts: "34 data sources · 60 records", now: NOW.getTime(), offset: 0, clock: null, person: PERSON };
  assert.equal(homeActivityLine({ ...input, records: null }), "34 data sources · 60 records");
  assert.equal(homeActivityLine({ ...input, records: { partial: false, records: 0, sources: 0 } }), "34 data sources · 60 records");
  assert.equal(homeActivityLine({ ...input, counts: null, records: null }), null);
  // A read that failed states nothing about its subject.
  assert.equal(homeActivityLine({ ...input, apps: null, records: { partial: false, records: 5, sources: 2 } }), "5 new records today from 2 data sources.");
});

test("the subtitle names two sources read at once, counts more, and without the person’s day reads the last 24 hours", () => {
  const at = new Date(NOW.getTime() - 5 * 60_000).toISOString();
  const line = (sources: string[], readAt = at, offset: number | null = 0) => {
    const inputs = base({ grants: sources.map((source) => readingGrant("ChatGPT", source, readAt)) });
    return homeActivityLine({ apps: homeAppGroups(appsReadsOf(inputs), NOW.getTime()), records: null, counts: "counts", now: NOW.getTime(), offset, clock: null, person: PERSON });
  };
  assert.equal(line(["Slack", "Gmail"]), "ChatGPT read your Slack and Gmail 5 minutes ago.");
  assert.equal(line(["Slack", "Gmail", "Notion"]), "ChatGPT read 3 of your data sources 5 minutes ago.");
  assert.equal(line(["Slack"], ago(0.125), null), "ChatGPT read your Slack 3 hours ago.");
  assert.equal(line(["Slack"], ago(1.25), null), "counts", "30 hours ago is not today");
  assert.equal(line(["Slack"], ago(0.7), 0), "counts", "yesterday’s evening is not today for a person at UTC");
});

test("the subtitle names an app only when every grant and trace was read", () => {
  const inputs = base({ grants: [readingGrant("ChatGPT", "Slack", ago(0.04))] });
  const reads = appsReadsOf(inputs);
  assert.deepEqual(homeActivityApps(reads, NOW.getTime())?.map((app) => app.name), ["ChatGPT"]);
  // A newer read could be missing from a page that was cut short or a trace read that failed.
  for (const patch of [{ grantsHaveMore: true }, { tracesHaveMore: true }, { tracesFailed: true }, { grantsFailed: true }]) {
    assert.equal(homeActivityApps({ ...reads, ...patch }, NOW.getTime()), null, JSON.stringify(patch));
  }
});

test("a read dated in the future is not the newest activity, in either clock mode, and cannot hide a real read", () => {
  const future = new Date(NOW.getTime() + 25 * 3_600_000).toISOString();
  const real = new Date(NOW.getTime() - 5 * 60_000).toISOString();
  const line = (grants: GrantSummary[], offset: number | null) =>
    homeActivityLine({ apps: homeAppGroups(appsReadsOf(base({ grants })), NOW.getTime()), records: null, counts: "counts", now: NOW.getTime(), offset, clock: null, person: PERSON });
  for (const offset of [null, 0]) {
    // Control: a normal read from the same day is named.
    assert.equal(line([readingGrant("ChatGPT", "Slack", real)], offset), "ChatGPT read your Slack 5 minutes ago.", `offset ${offset}`);
    // Alone, a read 25 hours ahead is no activity at all.
    assert.equal(line([readingGrant("Claude", "Gmail", future)], offset), "counts", `offset ${offset}`);
    // Beside a real read, it neither wins nor hides the real one.
    assert.equal(line([readingGrant("Claude", "Gmail", future), readingGrant("ChatGPT", "Slack", real)], offset), "ChatGPT read your Slack 5 minutes ago.", `offset ${offset}`);
  }
  // Within one app too: its future read on one source does not hide its real read on another.
  assert.equal(
    line([readingGrant("ChatGPT", "Gmail", future), readingGrant("ChatGPT", "Slack", real)], null),
    "ChatGPT read your Slack 5 minutes ago."
  );
});

test("phone order: subtitle, recent needs, new records, apps, the quiet line, then the Data sources line", () => {
  const home = homeOf([needSince(ago(2), "Library"), needSince(ago(40), "Orders"), statusSource(20, "Spotify")]);
  const html = renderToStaticMarkup(React.createElement(StandingOverview, { language: "en-US", activitySlot: "ChatGPT read your Slack 34 minutes ago.", data: home, now: NOW.getTime(), timezoneOffset: 0 }));
  const places = ["ChatGPT read your Slack 34 minutes ago.", "Needs you", "New in your data", "Apps that can read your data", "2 data sources need installing again.", "Data sources"].map((text) => html.indexOf(text));
  assert.ok(places.every((at) => at >= 0), `every part is on the page: ${places.join(",")}`);
  assert.deepEqual([...places].sort((left, right) => left - right), places, "the page is one column on a phone, so this document order is the phone order");
  assert.equal(html.match(/>Data sources</g)?.length, 1, "one Data sources line, since needs are listed on its page");
  assert.match(html, /href="[^"]*\?need=install#older-source-needs"/, "the static Home link renders without an App Router provider");
  assert.ok(!html.includes(">Orders<"), "the 40-day-old need is not a row on Home");
});

test("source: on a wide screen the apps stay in the second column while the lead and the rest share the first", async () => {
  const css = await readFile(new URL("../../../../styles/grammar.css", import.meta.url), "utf8");
  assert.match(css, /\.rr-g-split__lead,\s*\.rr-g-split__rest\s*\{\s*grid-column: 1;/);
  assert.match(css, /\.rr-g-split__aside\s*\{\s*grid-column: 2;\s*grid-row: 1 \/ span 2;/);
});

// Risk: Home's server renderer held the viewer's clock and language but worded a time in UTC and en-US, so a read on the
// evening of Nov 29 in Los Angeles was written as Nov 30. Oracle: the Home model the page builds, for a viewer's own zone.
test("Home words an app’s last read in the viewer’s own day and language, on both app paths", async () => {
  const { buildAppPractice } = await import("../../apps/app-practice.ts");
  const now = new Date("2026-12-08T20:00:00Z");
  const projected = buildAppPractice("five").apps[0]!;
  const fromProjection = (lastRead: string, language: string, zone?: string | number, clock?: { offset: number; timeZone?: string }) => {
    projected.lastRead = lastRead;
    return buildHomeViewModel({ ...base({ projectedApps: [projected] }), clock, language, now, zone }).apps[0]?.lastRead;
  };
  const fromGrants = (lastRead: string, language: string, zone?: string | number) =>
    buildHomeViewModel({ ...base({ grants: [readingGrant("ChatGPT", "Slack", lastRead)] }), language, now, zone }).apps[0]?.lastRead;
  for (const words of [fromProjection, fromGrants]) {
    // West of UTC: 03:00Z on Nov 30 is still Nov 29 in Los Angeles. The UTC viewer keeps Nov 30.
    assert.equal(words("2026-11-30T03:00:00Z", "en-US", "America/Los_Angeles"), "Nov\u00a029", words.name);
    assert.equal(words("2026-11-30T03:00:00Z", "en-US", -480), "Nov\u00a029", `${words.name} fixed offset`);
    assert.equal(words("2026-11-30T03:00:00Z", "en-US", 0), "Nov\u00a030", `${words.name} UTC viewer`);
    // East of UTC, in that viewer's language: 20:00Z on Nov 30 is already Dec 1 in Tokyo.
    assert.equal(words("2026-11-30T20:00:00Z", "en-GB", "Asia/Tokyo"), "1\u00a0Dec", `${words.name} east`);
    assert.equal(words("2026-11-30T20:00:00Z", "en-GB", 0), "30\u00a0Nov", `${words.name} east, UTC viewer`);
    // Inside seven days it is still a distance, not a date.
    assert.equal(words("2026-12-08T18:00:00Z", "en-GB", "Asia/Tokyo"), "2 hours ago", `${words.name} recent`);
  }
  // No request zone: the reported clock's zone speaks, as the day cut does.
  assert.equal(fromProjection("2026-11-30T03:00:00Z", "en-US", undefined, { offset: -480, timeZone: "America/Los_Angeles" }), "Nov\u00a029");
});

test("the subtitle words a read that is today for the viewer as today’s hours, not as UTC’s yesterday", () => {
  // 21:00Z on Dec 8 is 06:00 on Dec 9 in Tokyo, 3.5 hours before now. A UTC reading calls it "yesterday".
  const now = new Date("2026-12-09T00:30:00Z").getTime();
  const apps = homeAppGroups(appsReadsOf(base({ grants: [readingGrant("ChatGPT", "Slack", "2026-12-08T21:00:00Z")] })), now);
  const tokyo = { language: "en-US", zone: "Asia/Tokyo" };
  assert.equal(
    homeActivityLine({ apps, records: null, counts: "counts", now, offset: 540, clock: { offset: 540, timeZone: "Asia/Tokyo" }, person: tokyo }),
    "ChatGPT read your Slack 3 hours ago.",
  );
});

// Risk: Home offered Update to a member, whose press the server refuses; an omitted permission must mean no (Dot, #1458).
test("Home offers Update for a stop only an update fixes to an admin, and to nobody whose permission is not given", () => {
  const broke = { code: "selector_broke", message: "selector missing", origin: null, retryable: false, recovery_hint: { action: "update_selector" } };
  const stopped = statusSource(20, "Steam", {
    last_run: { event_count: 0, failure_reason: null, finished_at: SUCCESS, first_at: SUCCESS, last_at: SUCCESS, run_id: "run-test", started_at: SUCCESS, status: "failed", terminal_reason: "connector_reported_failed", connector_error: broke } as never,
  });
  const home = (permission: { viewerCanUpdateConnectors?: boolean }) => buildHomeViewModel({ ...(base({ sourcePage: { hasMore: false, kind: "ok", sources: [stopped] } })), updateReadyFor: () => true, ...permission, language: "en-US" });
  const admin = home({ viewerCanUpdateConnectors: true }).needs.find((need) => need.name === "Steam");
  assert.ok(admin && admin.kind !== "group");
  assert.equal(admin.actionLabel, "Update");
  for (const permission of [{ viewerCanUpdateConnectors: false }, {}]) {
    const model = home(permission);
    assert.equal(model.needs.find((need) => need.name === "Steam"), undefined, `not under Needs you: ${JSON.stringify(permission)}`);
    assert.doesNotMatch(JSON.stringify(model), /"actionLabel":"Update"/);
  }
});

// Risk: Home's empty state showed the server-checks headline and its link to a
// member, who cannot act on either; an omitted permission must mean no.
test("Home's empty state shows the server-checks headline only to an admin", () => {
  const headline = "A server check needs attention";
  const render = (permission: { viewerCanSeeServerChecks?: boolean }) => renderToStaticMarkup(React.createElement(StandingOverview, {
    language: "en-US",
    data: buildHomeViewModel({ ...(base({ serverChecksHeadline: headline })), language: "en-US", ...permission }),
  }));
  const admin = render({ viewerCanSeeServerChecks: true });
  assert.match(admin, /A server check needs attention/);
  assert.match(admin, /Check server status/);
  for (const permission of [{ viewerCanSeeServerChecks: false }, {}]) {
    const member = render(permission);
    assert.doesNotMatch(member, /A server check needs attention/, JSON.stringify(permission));
    assert.doesNotMatch(member, /Check server status/, JSON.stringify(permission));
    assert.match(member, /No data sources yet/, JSON.stringify(permission));
  }
});

// Risk: a collector blocked for a month heartbeats daily, so dating its need by the latest
// heartbeat kept it leading Home forever; and dating it by its last sync folded a collector
// blocked yesterday out of Home. No stored fact says when the block began, so the need is
// undated (shown) on Home and not an older need on Data sources.
test("a blocked collector stays in Home's Needs you and is not an older need on Data sources", () => {
  const blocked = statusSource(8, "Travel laptop", {
    connection_health: health({ last_success_at: "2026-10-24T12:00:00Z" }),
    last_device_sync_at: "2026-10-24T12:00:00Z",
    last_successful_run: null,
    local_device_progress: {
      last_heartbeat_at: "2026-11-23T12:00:00.000Z",
      last_heartbeat_status: "blocked",
      last_ingest_at: "2026-10-24T12:00:00.000Z",
      records_pending: 1,
      source_count: 1,
    },
    source_kind: "local_device",
  });
  assert.equal(needingSince(blocked, "collector"), null);
  const home = buildHomeViewModel({
    ...base({ sourcePage: { hasMore: false, kind: "ok", sources: [blocked] } }),
    language: "en-US",
  });
  const names = home.needs.flatMap((need) => need.kind === "group" ? need.items.map((item) => item.name) : [need.name]);
  assert.deepEqual(names, ["Travel laptop"], "blocked collector leads Home's Needs you");
  assert.equal(home.olderNeeds, null, "blocked collector is not folded into older needs");
  assert.equal(toSourcesView([blocked], { now: NOW })[0]?.listSync?.olderNeed, false);
  // An unreadable device date must not hide the valid health date on either surface.
  const shadowed = { ...blocked, last_device_sync_at: "not-a-date" };
  const shadowedHome = buildHomeViewModel({
    ...base({ sourcePage: { hasMore: false, kind: "ok", sources: [shadowed] } }),
    language: "en-US",
  });
  assert.match(shadowedHome.needs[0]?.syncNote ?? "", /^Last synced Oct\s24$/);
  assert.equal(toSourcesView([shadowed], { now: NOW })[0]?.listSync?.at, "2026-10-24T12:00:00Z");
});

// Risk: a valid but stale device date shadowed a newer health date, so Home and
// Data sources named the stale date and the group sorted/dated by it.
test("a stale device date does not shadow a newer health date on Home or Data sources", () => {
  const lagging = statusSource(8, "Travel laptop", {
    connection_health: health({ last_success_at: "2026-10-24T12:00:00Z" }),
    last_device_sync_at: "2026-10-01T12:00:00Z",
    last_successful_run: null,
    local_device_progress: {
      last_heartbeat_at: "2026-11-23T12:00:00.000Z",
      last_heartbeat_status: "blocked",
      last_ingest_at: "2026-10-24T12:00:00.000Z",
      records_pending: 1,
      source_count: 1,
    },
    source_kind: "local_device",
  });
  const home = buildHomeViewModel({
    ...base({ sourcePage: { hasMore: false, kind: "ok", sources: [lagging] } }),
    language: "en-US",
  });
  assert.match(home.needs[0]?.syncNote ?? "", /^Last synced Oct\s24$/);
  assert.equal(toSourcesView([lagging], { now: NOW })[0]?.listSync?.at, "2026-10-24T12:00:00Z");
});

test("group ordering and the Oldest note follow each source's latest sync date", () => {
  const row = (name: string, deviceAt: string, healthAt: string) => {
    const source = statusSource(8, name, {
      connection_id: `latest-${name.toLowerCase()}`,
      connection_health: health({ last_success_at: healthAt }),
      last_device_sync_at: deviceAt, last_successful_run: null, last_run: null,
    });
    return { id: source.connection_id, source, name, href: HREFS.source(source.connection_id),
      actionSurface: null, sortAt: deviceAt, status: sourceStatusWords(source, { now: NOW }) };
  };
  // Lagging's device date (Sep 1) is stale behind its health date (Sep 24);
  // Crossover's device date (Aug 1) is stale behind a Nov 10 health date, so it
  // sorts last, not first, and the group is dated by Sep 24, not Sep 1 or Aug 1.
  const rows = [
    row("Crossover", "2026-08-01T12:00:00Z", "2026-11-10T12:00:00Z"),
    row("Middle", "2026-10-01T12:00:00Z", "2026-10-01T12:00:00Z"),
    row("Lagging", "2026-09-01T12:00:00Z", "2026-09-24T12:00:00Z"),
  ];
  const [group] = sourceNeedGroup("waiting", rows, NOW, PERSON);
  assert.ok(group?.kind === "group");
  assert.deepEqual(group.items.map((item) => item.name), ["Lagging", "Middle", "Crossover"]);
  assert.equal(group.syncNote, "Oldest: Sep\u00a024");
});
