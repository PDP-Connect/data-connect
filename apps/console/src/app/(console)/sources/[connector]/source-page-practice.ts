// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { AGREEMENT_STATES, agreementPractice } from "./agreement-practice.ts";
import type { SourceStatusRow } from "../../lib/source-status-words.ts";
import type { ConfigRevisionWire } from "./connection-config-view-model.ts";
import {
	buildRecoveryDemoModel,
	withStatusDemoVariant,
} from "./source-detail-demo-data.ts";
import type { ConnectorPageModel } from "./source-page.tsx";
import { DEVICE_STEPS_LABEL } from "../../lib/source-status-words.ts";

export const SOURCE_PRACTICE_STATES = [
  ...AGREEMENT_STATES.map(state => `agreement-${state}`),
  "manual-only", "apps-some", "apps-none", "summary-zero-held", "device-zero-pending", "device-no-steps",
  "raw-error", "saving-stopped", "saving-retrying", "saving-final", "settings-machine-change", "settings-migration-choice", "settings-long-list", "waiting-unknown", "waiting-for-code", "archive-leftover", "trouble-unknown", "strong-state-pending", "records-zero-one", "measurement-shortfall", "bookkeeping-kinds", "long-account-name", "own-account", "two-accounts", "busy-waiting", "busy-paused", "busy-stopped", "newest-failed",
  "unmeasured-completeness",
	"unknown-count", "uncounted-kind",
  "atlas",
	...Array.from({ length: 25 }, (_, i) => `status-${i + 1}`),
	"status-8-stored-credential",
	"status-8-provider-interaction",
	"status-8-owner-device",
	"status-10-historical-archive",
	"status-10-local-device",
	"status-22-failed-last-run",
	"status-8-no-server-action",
	"status-8-browser-session",
	"pending-details",
	"pending-details-19",
	"update-ready",
	"update-ready-shared",
	"other-accounts",
	"settings-choices",
	"settings-question",
	"settings-left-out",
	"settings-left-out-question",
	"device-healthy",
	"partly-more-coming",
	"partly-some-lost",
	"didnt-come",
	"dialog-reset",
	"dialog-disconnect",
	"dialog-delete",
	"dialog-delete-running",
] as const;

function buildPracticeModel(
	state: string,
): ConnectorPageModel | null {
	if (!(SOURCE_PRACTICE_STATES as readonly string[]).includes(state))
		return null;
	const match = state.match(/^status-(\d{1,2})(?:-([a-z-]+))?$/u);
	const row = Number(
		match?.[1] ??
			(state === "pending-details" ? 20 : state === "waiting-unknown" ? 8 : state === "trouble-unknown" ? 16 : state === "strong-state-pending" ? 13 : state === "archive-leftover" ? 1 : state === "atlas" ? 16 : 19),
	) as SourceStatusRow;
	let model = buildRecoveryDemoModel(
		row,
		state === "pending-details" || state === "pending-details-19" || row === 16,
	);
	model = {
		...model,
		source: { ...model.source, display_name: model.displayName },
	};
	if (match?.[2]) model = withStatusDemoVariant(model, match[2]);
	if (state === "status-10-local-device")
		return {
			...model,
			source: { ...model.source, source_kind: "local_device" },
			sourceInstances: buildRecoveryDemoModel(1).sourceInstances,
		};
	if (
		state.startsWith("status-") ||
		[
			"atlas",
			"pending-details",
			"pending-details-19",
			"update-ready",
			"update-ready-shared",
		].includes(state)
	)
		return model;
	model = {
		...model,
		connectorId: "northwind",
		displayName: "Northwind",
		connectionLabelSeed: "Northwind",
		sourceInstances: [],
		connectionPrimaryAction: null,
		source: {
			...model.source,
			connector_id: "northwind",
			connector_display_name: "Northwind",
			display_name: "Northwind",
			source_kind: "account",
		},
		manifest: {
			...model.manifest,
			connector_id: "northwind",
			display_name: "Northwind",
			name: "Northwind",
		},
	};
	if (state === "other-accounts")
		model.otherAccounts = [
			{ connectionId: "cin_sample_other", displayName: "Northwind (work)" },
		];
	if (state === "device-healthy")
		model = {
			...model,
			source: { ...model.source, source_kind: "local_device" },
			sourceInstances: buildRecoveryDemoModel(1).sourceInstances.map(
				(device) => ({
					...device,
					display_name: "Work computer",
          device_display_name: "Work computer",
					last_heartbeat_at: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
				}),
			),
		};
	if (state.startsWith("partly-") || state === "didnt-come" || state === "raw-error") {
		const entry = {
			checkpoint: "committed" as const,
			collected: ["didnt-come", "raw-error"].includes(state) ? 0 : 24,
			considered: 27,
			coverage_condition: state === "partly-some-lost" ? "terminal_gap" as const : "retryable_gap" as const,
			covered: 24,
			forward_disposition:
				state === "partly-some-lost"
					? ("terminal" as const)
					: ("resumable" as const),
			pending_detail_gaps: 3,
			skipped: null,
			stream: "messages",
		};
		model = {
			...model,
			streams: model.streams.map((stream) =>
				stream.name === "messages"
					? { ...stream, record_count: entry.collected }
					: stream,
			),
			latestKnownGaps: [
				{
					kind: "missing",
					reason: "unavailable",
					stream: "messages",
					message: state === "raw-error" ? "offset=480: refusing_to_advance_cursor; " + "machine_failure_".repeat(30) : "Northwind could not send these messages.",
					recovery_hint: { retryable: state !== "partly-some-lost" },
				},
			],
			source: { ...model.source, collection_report: [entry] },
		};
	}
	if (state === "unmeasured-completeness") {
    const verdict: NonNullable<ConnectorPageModel["connectionRenderedVerdict"]> = {
      ...fixtureValue(model.source.rendered_verdict),
      pill: { label: "Not measured", tone: "grey" },
      required_actions: [{ affects: ["messages"], audience: "maintainer" as const, kind: "code_fix" as const, cta: "Some data from this source isn’t being measured yet", surface: { kind: "maintainer" as const }, satisfied_when: { kind: "none" as const }, terminal: false, urgency: "soon" as const }],
    };
    model = { ...model, connectionRenderedVerdict: verdict, source: { ...model.source, last_run: model.source.last_successful_run, owner_state: { ...fixtureValue(model.source.owner_state), resolver: "blocked_maintainer" }, rendered_verdict: verdict } };
  }
  if (state === "uncounted-kind") model.streams = model.streams.map((stream) => stream.name === "sessions" ? { ...stream, record_count: null, retained_record_count: null, count_state: "unobserved", last_updated: "2026-11-20T12:00:00Z" } : stream);
  if (state === "unknown-count") model.streams = model.streams.map((stream) => stream.name === "messages" ? { ...stream, record_count: 999, count_state: "stale" } : { ...stream, record_count: null, count_state: "known_zero" });
	if (state.startsWith("settings-")) {
		const revision: ConfigRevisionWire = {
			collection_boundary_fingerprint: null,
			config: { HISTORY_DAYS: 30 },
			config_contract_id: "sample",
			config_contract_version: 1,
			confirmed_at: null,
			confirmed_by: null,
			connection_id: model.connectionId,
			is_explicit: true,
			option_kind: "collection_scope",
			origin: "owner",
			revision: 1,
			set_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
			set_by: "owner",
			source_of_change: "Copy a month of messages.",
			status: "proposed",
		};
		model.configuration = {
			active_revision: state === "settings-choices" ? { ...revision, status: "active" } : null,
			base_epoch: 0,
			base_revision: 0,
			connection_id: model.connectionId,
			connector_key: "northwind",
			options_schema_status: "declared",
			options_schema: {
				connector_key: "northwind",
				description: "Choose what to copy.",
				options: [
					{
						default: 7,
						description: "How many days of messages to copy.",
						enum: null,
						maximum: 365,
						minimum: 1,
						option_key: "HISTORY_DAYS",
						option_kind: "collection_scope",
						platform_classified: true,
						type: "integer",
					},
				],
			},
		};
		model.configRevisions = state === "settings-question" ? [revision] : [];
		if (state === "settings-left-out" || state === "settings-left-out-question") {
			const [, leftOut] = (model.manifest.streams ?? []).map((stream) => stream.name);
			const choice: ConfigRevisionWire = { ...revision, config: { $streams: { [fixtureValue(leftOut)]: false } }, source_of_change: "Chosen under What to keep" };
			if (state === "settings-left-out") {
				model.configuration = { ...model.configuration, active_revision: { ...choice, status: "active" }, base_epoch: 1, base_revision: 1 };
				model.configRevisions = [{ ...choice, status: "active" }];
				model.source = { ...model.source, left_out_streams: [fixtureValue(leftOut)] };
			} else {
				model.configRevisions = [{ ...choice, origin: "agent", set_by: "client:sample", source_of_change: "App request" }];
			}
		}
	}

  if (state === "waiting-unknown") {
    const action = { ...buildRecoveryDemoModel(8).connectionPrimaryAction!, surface: { kind: "provider_interaction" as const }, cta: "Complete the requested action", target: undefined };
    model.source = { ...model.source, owner_state: { ...fixtureValue(model.source.owner_state), resolver: "needs_owner" }, rendered_verdict: { ...fixtureValue(model.source.rendered_verdict), required_actions: [action] } };
    model.connectionPrimaryAction = action;
  }
  if (state === "waiting-for-code") {
    // The run is live and waits for a security code: the page offers the step, not nothing.
    const action = { ...buildRecoveryDemoModel(8).connectionPrimaryAction!, surface: { kind: "provider_interaction" as const }, cta: "Complete the requested action", kind: "add_info" as const, target: { kind: "sync" as const, run_id: "run-code" }, satisfied_when: { kind: "attention_resolved" as const } };
    const condition = { expires_at: null, id: "AttentionClear:otp_required", message: "Owner action is required before collection can continue.", observed_at: null, origin: "runtime", reason: "otp_required", remediation: null, sensitivity: "owner", severity: "blocked", status: "false", type: "AttentionClear" } as never;
    model.source = { ...model.source, owner_state: { ...fixtureValue(model.source.owner_state), resolver: "needs_owner" }, connection_health: { ...model.source.connection_health, conditions: [condition] }, rendered_verdict: { ...fixtureValue(model.source.rendered_verdict), required_actions: [action] } };
    model.connectionPrimaryAction = action;
    const live = buildRecoveryDemoModel(11);
    const runId = action.target.run_id;
    model.source.last_run = { ...fixtureValue(live.source.last_run), run_id: runId };
    model.overview = { ...model.overview, isRunning: true, lastRun: { ...fixtureValue(live.overview.lastRun), run_id: runId } };
    model.activeRunId = runId;
  }
  if (state === "trouble-unknown") model.source = { ...model.source, owner_state: { ...fixtureValue(model.source.owner_state), resolver: "system_degraded" }, rendered_verdict: { ...fixtureValue(model.source.rendered_verdict), pill: { label: "Can’t collect", tone: "red" } } };
  if (state === "strong-state-pending" || state === "archive-leftover") {
    model.connectionHealth = { ...model.connectionHealth!, detail_gap_backlog: { ...buildRecoveryDemoModel(16, true).connectionHealth!.detail_gap_backlog!, pending: 3 } };
    if (state === "strong-state-pending") model.source = { ...model.source, owner_state: { ...fixtureValue(model.source.owner_state), resolver: "blocked_maintainer" } };
    else model.source = { ...model.source, connection_account_identity: "scene-account", source_visibility: "archived", source_binding_kind: "historical_archive" };
  }
  if (state === "records-zero-one") model.streams = model.streams.map((stream, i) => ({ ...stream, record_count: i === 0 ? 1 : 0, count_state: i === 0 ? "known" : "known_zero" }));
  if (state === "measurement-shortfall") model.source = { ...model.source, collection_report: [{ stream: "messages", collected: 0, considered: 100, covered: "unknown", checkpoint: "unknown", coverage_condition: "unknown", forward_disposition: "unmeasured", skipped: null, pending_detail_gaps: 0 }] };
  if (state === "bookkeeping-kinds") {
    model.streams = [...model.streams, { name: "coverage_diagnostics", object: "stream", record_count: 0, count_state: "known_zero", last_updated: null }];
    model.manifest = { ...model.manifest, streams: [...model.manifest.streams ?? [], { name: "coverage_diagnostics", display: { label: "Copy checks" }, description: "Copy checks" }] };
  }
  if (state === "long-account-name") {
    model.completeAccountCount = 1;
    model.source = { ...model.source, display_name: "Northwind - a deliberately long account." };
  }
  // A part of the page that could not be read offers a Try again button, never an instruction to reload.
  if (state === "newest-failed") model.newestRecordsFailed = true;
  // A sync that met a busy save path: it waits and carries on; or it stopped and the schedule resumes it; or no schedule can.
  if (state === "busy-waiting" || state === "busy-paused" || state === "busy-stopped") {
    const base = fixtureValue(buildRecoveryDemoModel(11).source.last_run);
    const waiting = state === "busy-waiting";
    model.source = {
      ...model.source,
      last_run: { ...base, event_count: 1, failure_reason: waiting ? null : "ingest_endpoint_saturated", finished_at: waiting ? null : base.last_at, run_id: "run_demo_busy", status: waiting ? "in_progress" : "failed", trigger_kind: "manual", ...(waiting ? { waiting_for_save: { since: base.last_at } } : {}) },
    };
    if (state === "busy-stopped" && model.schedule) model.schedule = { ...model.schedule, enabled: false };
    if (waiting) model.overview = { ...model.overview, isRunning: true };
  }
  // DataConnect could not save for 20 minutes: the first stop, a later automatic try that stopped again, and the last one.
  if (state === "saving-stopped" || state === "saving-retrying" || state === "saving-final") {
    const base = fixtureValue(buildRecoveryDemoModel(11).source.last_run);
    model.source = {
      ...model.source,
      last_run: { ...base, event_count: 1, failure_reason: "ingest_storage_stalled", run_id: "run_demo_saving", status: "failed", trigger_kind: "manual" },
      saving_resume_tries: state === "saving-stopped" ? 0 : state === "saving-retrying" ? 2 : 3,
      saving_stalled_after_ms: 1_200_000,
    };
  }
  // A second connection of this same source: the account goes on the line under the title.
  if (state === "two-accounts") {
    model.completeAccountCount = 2;
    const [first] = buildRecoveryDemoModel(1).sourceInstances;
    if (first) model.sourceInstances = [first, { ...first, connector_instance_id: "cin_second_account", source_instance_id: "si_second_account" }];
    model.source = { ...model.source, display_name: "Northwind · Work" };
  }
  if (state === "own-account") model.otherAccounts = [{ connectionId: model.connectionId, displayName: "Northwind" }, { connectionId: "cin_sample_other", displayName: "Northwind (work)" }];
  if (state === "settings-machine-change" || state === "settings-migration-choice" || state === "settings-long-list") {
    const base = buildPracticeModel("settings-question")!;
    const revision = { ...fixtureValue(base.configRevisions[0]), is_explicit: state !== "settings-machine-change", origin: "agent" as const, set_by: state !== "settings-long-list" ? "migration" : "app:Sample app", source_of_change: state === "settings-long-list" ? "App request" : "migration:synthetic_machine_reason", config: { CHANNELS: Array.from({ length: 250 }, (_, i) => `C${String(i).padStart(10, "0")}`) } };
    const configuration = fixtureValue(base.configuration);
    const schema = fixtureValue(configuration.options_schema);
    model.configuration = { ...configuration, options_schema: { ...schema, options: [{ ...fixtureValue(schema.options[0]), option_key: "CHANNELS", description: "Choose which channels to copy.", type: "string_array", default: [], minimum: null, maximum: null }] } };
    model.configRevisions = [revision];
  }
	if (state.startsWith("dialog-"))
		model.initialDialog =
			state === "dialog-reset"
				? "reset"
				: state === "dialog-disconnect"
					? "disconnect"
					: "delete";
	if (state === "dialog-delete-running") {
    model.activeRunId = "run_sample_active";
    model.overview = { ...model.overview, isRunning: true };
  }
	return model;
}


export function buildSourcePracticeModel(state: string): ConnectorPageModel | null {
  let model = state.startsWith("agreement-") ? agreementPractice(state.slice(10)) : buildPracticeModel(state);
  if (!model) return null;
  if (state === "trouble-unknown") {
    const healthy = buildRecoveryDemoModel(19);
    const verdict = { ...fixtureValue(model.source.rendered_verdict), required_actions: [] };
    model = { ...model, sourceInstances: [], latestKnownGaps: [], connectionHealth: healthy.connectionHealth, connectionPrimaryAction: null, connectionRenderedVerdict: verdict, overview: { ...model.overview, localDeviceProgress: null }, source: { ...model.source, source_kind: "account", source_binding_kind: "browser_collector", local_device_progress: null, connection_health: healthy.source.connection_health, collection_report: [], rendered_verdict: verdict } };
  }
  if (state === "status-2") {
    model.streams = buildRecoveryDemoModel(19).streams.map((stream) => ({ ...stream, record_count: null, count_state: "unobserved" }));
    model.schedule = buildRecoveryDemoModel(19).schedule;
    model.source = { ...model.source, source_binding_kind: "browser_enrollment_shell", schedule: model.schedule };
    model.otherAccounts = [{ connectionId: model.connectionId, displayName: model.displayName }];
  }
  if (state === "settings-question") {
    model.configRevisions = model.configRevisions.map((revision) => ({ ...revision, origin: "agent", set_by: "app:ChatGPT", source_of_change: "App request" }));
  }
  if (state === "settings-migration-choice") {
    model.configRevisions = model.configRevisions.map((revision) => ({ ...revision, origin: "agent", is_explicit: true, config: { channel_allowlist: Array.from({ length: 250 }, (_, index) => `C${String(index).padStart(10, "0")}`) }, set_by: "agent:settings-upgrade (NOT owner-authored)", source_of_change: "migration:E1-env-var-to-config-spine" }));
  }
  if (state === "settings-machine-change" && model.configuration) {
    const active = { ...fixtureValue(model.configRevisions[0]), status: "active" as const };
    model.configuration = { ...model.configuration, active_revision: active };
    model.configRevisions = [active];
  }
  if (state === "own-account") model.otherAccounts = [{ connectionId: model.connectionId, displayName: model.displayName }, { connectionId: "cin_sample_unnamed", displayName: "this data source" }, { connectionId: "cin_sample_other", displayName: "Northwind (work)" }];
  if (state === "summary-zero-held") {
    model.streams = model.streams.map((stream, index) => ({ ...stream, record_count: 0, count_state: "known_zero", retained_record_count: index === 0 ? 41 : 3 }));
  }
  if (state === "device-zero-pending" || state === "device-no-steps") {
    model = buildRecoveryDemoModel(16, true);
    const pending = state === "device-zero-pending" ? 0 : 3;
    const progress = { ...fixtureValue(model.overview.localDeviceProgress), records_pending: pending, outbox_counts: { total: pending, pending, dead_letter: pending } };
    const deviceAction = { ...fixtureValue(model.connectionPrimaryAction), audience: "owner" as const, surface: { kind: "local_device" as const }, cta: DEVICE_STEPS_LABEL };
    model.connectionPrimaryAction = deviceAction;
    model.connectionRenderedVerdict = { ...fixtureValue(model.connectionRenderedVerdict), required_actions: [deviceAction] };
    model.source = { ...model.source, source_kind: "local_device", local_device_progress: progress, owner_state: { ...fixtureValue(model.source.owner_state), resolver: "needs_owner" }, rendered_verdict: model.connectionRenderedVerdict, collection_report: [] };
    model.overview = { ...model.overview, localDeviceProgress: progress };
    model.latestKnownGaps = [];
    model.sourceInstances = state === "device-no-steps" ? [] : model.sourceInstances.map((device) => ({ ...device, records_pending: pending, outbox_diagnostics: { total: 0, pending: 0, dead_letter: 0 } }));
    if (state === "device-no-steps") model.providerOrigin = null;
  }
  if (model.overview.isRunning && model.source.owner_state?.resolver !== "needs_owner") {model.source = {...model.source,owner_state:{...fixtureValue(model.source.owner_state),resolver:"collecting"}};}
  if (state === "manual-only" && model.schedule) {model.schedule={...model.schedule,effective_mode:"manual"};model.source={...model.source,schedule:model.schedule};}
  if (state === "status-22" || state === "status-22-failed-last-run") model.manualUploadHref = `/connect/manual-upload/${model.connectorId}?connection_id=${model.connectionId}`;
  const counts = model.streams.map((stream) => stream.count_state === "stale" || stream.count_state === "unknown" || stream.count_state === "unobserved" ? null : stream.record_count);
  const total = counts.every((count) => count !== null) ? counts.reduce((sum, count) => sum + (count ?? 0), 0) : null;
  model.source = { ...model.source, stream_records: model.streams.map((stream) => ({ stream: stream.name, record_count: stream.record_count, count_state: stream.count_state, retained_record_count: stream.retained_record_count, last_updated: stream.last_updated })), total_records: total ?? 0, total_records_state: total === null ? "unobserved" : total === 0 ? "known_zero" : "known" };
  return model;
}

function fixtureValue<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Practice state is missing required evidence");
  return value;
}
