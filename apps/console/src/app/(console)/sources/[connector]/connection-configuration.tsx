"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countWords, formatCount } from "@pdpp/display/plain-words";
import { Select } from "@/components/ui/select.tsx";
import { formatRelative } from "@pdpp/display";
import { IcInput } from "@pdpp/brand-react";
import { Field } from "../../components/field.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { EmptyRows } from "../../components/row.tsx";
import { Section } from "@pdpp/operator-ui/components/primitives";
import { useRouter } from "next/navigation";
import { useCallback, useMemo, useState, useTransition } from "react";
import { confirmConfigAction, proposeConfigAction } from "./config-actions.ts";
import { changesOnlyKeptKinds } from "./kept-kinds.ts";
import { summarizeSettingList } from "./setting-value-summary.ts";
import {
  buildCurrentSettings,
  buildDraft,
  buildHistory,
  buildProposalConfig,
  changedSettings,
  type ConfigDraft,
  type ConfigFieldChange,
  type ConfigOptionWire,
  type ConfigRevisionWire,
  type ConfigValue,
  type ConnectionConfigWire,
  describeCommit,
  diffDraft,
  findPendingProposal,
  KEPT_KINDS_KEY,
  optionLabel,
  configChoiceLabel,
  parseStaleConflict,
  proposedBy,
  reasonError,
  resolveAvailability,
  setDraftValue,
  unchangedCount,
  validateDraft,
} from "./connection-config-view-model.ts";
import { Button } from "../../components/button.tsx";
import { personDate } from "../../history/day-cut.ts";
import { usePersonDate } from "../../history/person-date-context.tsx";
import { useViewerTimeZone } from "../../explore/use-viewer-time-zone.ts";

interface Props {
  /** Live config read: active revision, schema, and the base a propose echoes. */
  config: ConnectionConfigWire;
  /** The connection this editor writes to. */
  connectionId: string;
  /** Route id, for revalidation after a write. */
  connectorId: string;
  /** The attributed ledger, for the history timeline. */
  revisions: readonly ConfigRevisionWire[];
}

/**
 * The owner's configuration surface for one connection.
 *
 * Three steps, and only the third talks to the server:
 *
 *   1. `summary` / `edit` — read current settings, change a local draft.
 *   2. `review`           — see changed fields and give a reason. STILL LOCAL.
 *   3. commit             — one POST, whose persisted answer is then rendered.
 *
 * Step 2 is the one that must not write. A pure-transport bundle SELF-ACTIVATES
 * on propose, so a "preview" that hit the API would apply the owner's edit
 * before they agreed to it. Every value on the review screen therefore comes
 * from `diffDraft`/`describeCommit`, which are pure functions over data already
 * in memory. `connection-config-view-model.ts` imports only pure display helpers, so this is a
 * property of the module graph, not a promise in a comment.
 */
type Step = "edit" | "review" | "summary";

export function ConnectionConfiguration({ config, connectionId, connectorId, revisions }: Props) {
  const availability = useMemo(() => resolveAvailability(config), [config]);

  if (availability.kind !== "editable") return null;

  return (
    <ConfigEditor
      config={config}
      connectionId={connectionId}
      connectorId={connectorId}
      revisions={revisions}
      schema={availability.schema}
    />
  );
}

function ConfigShell({ children }: { children: React.ReactNode }) {
  return (
    <Section id="configuration" title="Settings">
      <div className="flex flex-col gap-4">{children}</div>
    </Section>
  );
}

function ConfigEditor({
  config,
  connectionId,
  connectorId,
  revisions,
  schema,
}: Props & { schema: NonNullable<ConnectionConfigWire["options_schema"]> }) {
  const router = useRouter();
  const zone = useViewerTimeZone(0);
  const { language } = usePersonDate();
  const [now] = useState(() => Date.now());
  const [step, setStep] = useState<Step>("edit");
  const [draft, setDraft] = useState<ConfigDraft>(() => buildDraft(schema, config.active_revision));
  const [reason, setReason] = useState("");
  const [showReasonError, setShowReasonError] = useState(false);
  const [isPending, startTransition] = useTransition();
  const [dismissed, setDismissed] = useState<number | null>(null);
  /** A revision the server actually persisted, awaiting owner confirmation. */
  const [persisted, setPersisted] = useState<ConfigRevisionWire | null>(null);
  const [stale, setStale] = useState<{ actualRevision: number | null; message: string } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [applied, setApplied] = useState<ConfigRevisionWire | null>(null);

  const currentSettings = useMemo(
    () => buildCurrentSettings(schema, config.active_revision),
    [schema, config.active_revision]
  );
  // Pure. No request is made to compute what the owner is about to review.
  const changes = useMemo(
    () => diffDraft(schema, config.active_revision, draft),
    [schema, config.active_revision, draft]
  );
  const commit = useMemo(() => describeCommit(changes), [changes]);
  const fieldErrors = useMemo(() => validateDraft(schema, draft), [schema, draft]);
  const hasFieldErrors = Object.keys(fieldErrors).length > 0;
  const proposal = useMemo(() => {
    const waiting = persisted ?? findPendingProposal(revisions, config.active_revision?.revision);
    // "What to keep" asks about a proposal that changes nothing else.
    return waiting && changesOnlyKeptKinds(waiting, config.active_revision) ? null : waiting;
  }, [config.active_revision, persisted, revisions]);
  const pending = proposal?.revision === dismissed || (proposal && (proposal.origin === "migration" || proposal.source_of_change.startsWith("migration:"))) ? null : proposal;

  const resetToSummary = useCallback(() => {
    setStep("edit");
    setReason("");
    setShowReasonError(false);
    setFailure(null);
  }, []);

  const onCommit = useCallback(() => {
    if (reasonError(reason) !== null) {
      setShowReasonError(true);
      return;
    }
    setFailure(null);
    setStale(null);
    startTransition(async () => {
      const result = await proposeConfigAction({
        baseEpoch: config.base_epoch,
        baseRevision: config.base_revision,
        config: buildProposalConfig(changes),
        connectionId,
        connectorId,
        sourceOfChange: reason,
      });
      if (result.ok === false) {
        if (result.failure === "stale") {
          // The owner's draft is deliberately preserved. Never merged.
          setStale(parseStaleConflict(result.message));
          return;
        }
        setFailure(result.message);
        return;
      }
      // Render what the SERVER stored, never the local prediction.
      if (result.revision.status === "active") {
        setApplied(result.revision);
        setPersisted(null);
        resetToSummary();
      } else {
        setPersisted(result.revision);
        setStep("edit");
        setReason("");
      }
      router.refresh();
    });
  }, [changes, config.base_epoch, config.base_revision, connectionId, connectorId, reason, resetToSummary, router]);

  const onConfirm = useCallback(
    (revision: number) => {
      setFailure(null);
      startTransition(async () => {
        const result = await confirmConfigAction({ connectionId, connectorId, revision });
        if (result.ok === false) {
          setFailure(result.message);
          return;
        }
        setApplied(result.revision);
        setPersisted(null);
        setDraft(buildDraft(schema, result.revision));
        router.refresh();
      });
    },
    [connectionId, connectorId, router, schema]
  );

  const reviewAgainstLatest = useCallback(() => {
    // Explicit rebase: re-read the server's current configuration and re-review.
    // The draft survives; nothing is merged on the owner's behalf.
    setStale(null);
    setStep("review");
    router.refresh();
  }, [router]);

  return (
    <ConfigShell>
      {applied ? (
        <div className="pdpp-body border-y border-border py-2.5">
          <span className="font-medium text-muted-foreground">
            Saved. Future syncs use these settings.
          </span>
        </div>
      ) : null}

      {failure ? (
        <div className="pdpp-body py-2.5" role="alert">
          <span className="font-medium text-destructive">Couldn’t save these settings. Try again.</span>
          <details className="mt-1 text-muted-foreground">
            <summary className="cursor-pointer">Technical details</summary>
            <code className="mt-1 block break-words font-mono text-xs">{failure}</code>
          </details>
        </div>
      ) : null}

      {stale ? (
        <div className="pdpp-body flex flex-col gap-2 border-y border-border py-2.5" role="alert">
          <span className="font-medium text-destructive">These settings have changed. Review your edits before saving.</span>
          <details className="text-muted-foreground">
            <summary className="cursor-pointer">Technical details</summary>
            <code className="mt-1 block break-words font-mono text-xs">{stale.message}</code>
          </details>
          <span className="text-muted-foreground">
            Your edits are still here.
          </span>
          <div>
            <Button tone="outlined" onClick={reviewAgainstLatest} type="button">
              Review against latest
            </Button>
          </div>
        </div>
      ) : null}

      {pending ? (
        <PendingProposal isPending={isPending} onConfirm={onConfirm} onDecline={() => { setDismissed(pending.revision); setPersisted(null); }} revision={pending} activeRevision={config.active_revision} schema={schema} />
      ) : null}

      {step === "summary" ? (
        <CurrentSettings onEdit={() => setStep("edit")} revision={config.active_revision} rows={currentSettings} />
      ) : null}

      {step === "edit" && !pending ? (
        <DraftEditor
          draft={draft}
          errors={fieldErrors}
          onCancel={() => {
            setDraft(buildDraft(schema, config.active_revision));
            resetToSummary();
          }}
          onChange={(key, value) => setDraft((prev) => setDraftValue(prev, key, value))}
          onReview={() => setStep("review")}
          edited={changes.length > 0}
          reviewDisabled={changes.length === 0 || hasFieldErrors}
          schema={schema}
        />
      ) : null}

      {step === "review" ? (
        <ReviewChanges
          changes={changes}
          commit={commit}
          isPending={isPending}
          onBack={() => setStep("edit")}
          onCommit={onCommit}
          reason={reason}
          reasonMessage={showReasonError ? reasonError(reason) : null}
          setReason={setReason}
          unchanged={unchangedCount(schema, changes)}
        />
      ) : null}

      {config.active_revision?.set_at ? <p className="pdpp-body text-muted-foreground">{config.active_revision.origin === "migration" || config.active_revision.source_of_change.startsWith("migration:") ? `DataConnect updated this setting on ${personDate(config.active_revision.set_at, zone, language, now)}.` : `Last changed ${formatRelative(config.active_revision.set_at, now, { language, zone })}.`}</p> : null}
    </ConfigShell>
  );
}

function CurrentSettings({
  onEdit,
  revision,
  rows,
}: {
  onEdit: () => void;
  revision: ConfigRevisionWire | null;
  rows: ReturnType<typeof buildCurrentSettings>;
}) {
  const { language } = usePersonDate();
  const groups = groupRows(rows);
  return (
    <div className="flex flex-col gap-4">
      {groups.map(([group, rowsInGroup]) => (
        <div className="flex flex-col gap-1" key={group.id}>
          <h3 className="pdpp-body font-medium text-foreground">{group.title}</h3>
          <p className="pdpp-body text-muted-foreground">{group.description}</p>
          <dl className="mt-1 flex flex-col gap-1">
            {rowsInGroup.map((row) => (
              <div className="flex flex-wrap items-baseline justify-between gap-2" key={row.optionKey}>
                <dt className="pdpp-body text-foreground">{row.label}</dt>
                <dd className="pdpp-body flex items-baseline gap-2">
                  <span className="text-foreground">{formatWireValue(row.option, row.value, language)}</span>
                  <span className="text-muted-foreground/70">{row.provenanceLabel}</span>
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ))}
      {!revision ? <p className="pdpp-body text-muted-foreground">These are the data source’s own defaults.</p> : null}
      <div>
        <Button tone="outlined" onClick={onEdit} type="button">
          Change settings
        </Button>
      </div>
    </div>
  );
}

function DraftEditor({
  draft,
  errors,
  onCancel,
  onChange,
  onReview,
  reviewDisabled,
  edited,
  schema,
}: {
  draft: ConfigDraft;
  errors: Record<string, string>;
  onCancel: () => void;
  onChange: (key: string, value: ConfigValue) => void;
  onReview: () => void;
  reviewDisabled: boolean;
  edited: boolean;
  schema: NonNullable<ConnectionConfigWire["options_schema"]>;
}) {
  // `null` here asks only for the schema's grouping and order, not for values:
  // every control below binds to `draft`, which was already seeded from the
  // active revision. Passing the revision again would change nothing rendered.
  const groups = groupRows(buildCurrentSettings(schema, null));
  return (
    <div className="flex flex-col gap-4 border-y border-border py-4">
      {groups.map(([group, rowsInGroup]) => (
        <fieldset className="flex flex-col gap-3" key={group.id}>
          <legend className="pdpp-body font-medium text-foreground">{group.title}</legend>
          {rowsInGroup.map((row) => (
            <OptionControl
              error={errors[row.optionKey] ?? null}
              key={row.optionKey}
              onChange={(value) => onChange(row.optionKey, value)}
              option={row.option}
              value={draft[row.optionKey] ?? row.option.default}
            />
          ))}
        </fieldset>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button tone="outlined" disabled={reviewDisabled} onClick={onReview} type="button">
          Save
        </Button>
        {edited ? <Button tone="outlined" onClick={onCancel} type="button">
          Cancel
        </Button> : null}
      </div>
    </div>
  );
}

/**
 * One schema-driven control.
 *
 * The control is chosen from the declared type, and the raw option key is never
 * the visible label — it stays under Technical details. Bounds and allowed
 * values are stated in plain words next to the field so a value is rejected
 * before it can reach the append-only ledger.
 */
function OptionControl({
  error,
  onChange,
  option,
  value,
}: {
  error: string | null;
  onChange: (value: ConfigValue) => void;
  option: ConfigOptionWire;
  value: ConfigValue;
}) {
  const label = optionLabel(option.option_key);

  const controlId = `config-${option.option_key}`;
  return (
    option.type === "boolean" ? (
      <div className="rr-g-stack">
        <label className="rr-g-check" htmlFor={controlId}>
          <input checked={value === true} id={controlId} onChange={(e) => onChange(e.target.checked)} type="checkbox" />
          <span>{label}</span>
        </label>
        <p className="rr-g-second">{optionExplanation(option)}</p>
        {error ? <p><StateMark tone="attention">{error}</StateMark></p> : null}
      </div>
    ) : (
      <Field help={<>{optionExplanation(option)}{error ? <><br /><StateMark tone="attention">{error}</StateMark></> : null}</>} id={controlId} label={label}>
        <ValueControl controlId={controlId} onChange={onChange} option={option} value={value} />
      </Field>
    )
  );
}

interface ControlProps {
  controlId: string;
  onChange: (value: ConfigValue) => void;
  option: ConfigOptionWire;
  value: ConfigValue;
}

/**
 * Dispatch to the control the declared type calls for.
 *
 * A closed set of shapes, chosen once: a bounded integer, a single choice, a
 * multiple choice, and free text. An enum-less array falls through to the
 * comma-separated text field, which is the only honest control when the
 * connector has not said what the allowed values are.
 */
function ValueControl(props: ControlProps) {
  const { option, value } = props;
  const { language } = usePersonDate();
  if (option.type === "string_array" && Array.isArray(value) && (value.length > 5 || value.some((entry) => !/^[a-z][a-z -]{1,39}$/iu.test(String(entry))))) return <span className="pdpp-body break-words">{summarizeSettingList(option.option_key, value, language)}</span>;
  if (option.type === "integer") {
    return <IntegerControl {...props} />;
  }
  const hasChoices = Boolean(option.enum && option.enum.length > 0);
  if (option.type === "string" && hasChoices) {
    return <ChoiceControl {...props} />;
  }
  if (option.type === "string_array" && hasChoices) {
    return <MultiChoiceControl {...props} />;
  }
  return <TextControl {...props} />;
}

function IntegerControl({ controlId, onChange, option, value }: ControlProps) {
  return (
    <IcInput
      id={controlId}
      max={option.maximum ?? undefined}
      min={option.minimum ?? undefined}
      onChange={(e) => onChange(Number(e.target.value))}
      type="number"
      value={String(value)}
    />
  );
}

function ChoiceControl({ controlId, onChange, option, value }: ControlProps) {
  return (
    <Select
      className="rr-g-select"
      id={controlId}
      onChange={(e) => onChange(e.target.value)}
      value={String(value)}
    >
      {(option.enum ?? []).map((choice) => (
        <option key={choice} value={choice}>
          {configChoiceLabel(option.option_key,choice)}
        </option>
      ))}
    </Select>
  );
}

function MultiChoiceControl({ onChange, option, value }: ControlProps) {
  const selected = Array.isArray(value) ? (value as readonly string[]) : [];
  return (
    <span className="rr-g-buttons">
      {(option.enum ?? []).map((choice) => (
        <label className="rr-g-check" key={choice}>
          <input
            checked={selected.includes(choice)}
            onChange={(e) =>
              onChange(e.target.checked ? [...selected, choice] : selected.filter((entry) => entry !== choice))
            }
            type="checkbox"
          />
          <span>{configChoiceLabel(option.option_key,choice)}</span>
        </label>
      ))}
    </span>
  );
}

function TextControl({ controlId, onChange, option, value }: ControlProps) {
  return (
    <IcInput
      id={controlId}
      onChange={(e) => onChange(option.type === "string_array" ? splitCommaSeparated(e.target.value) : e.target.value)}
      value={Array.isArray(value) ? (value as readonly string[]).join(", ") : String(value)}
    />
  );
}

function splitCommaSeparated(raw: string): string[] {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

/**
 * Step 2. Local only.
 *
 * Everything here is computed from the draft already in memory. There is no
 * fetch, no action, and no server round trip — see the module header for why
 * that is load-bearing rather than incidental.
 */
function ReviewChanges({
  changes,
  commit,
  isPending,
  onBack,
  onCommit,
  reason,
  reasonMessage,
  setReason,
  unchanged,
}: {
  changes: readonly ConfigFieldChange[];
  commit: ReturnType<typeof describeCommit>;
  isPending: boolean;
  onBack: () => void;
  onCommit: () => void;
  reason: string;
  reasonMessage: string | null;
  setReason: (value: string) => void;
  unchanged: number;
}) {
  const { language } = usePersonDate();
  return (
    <div className="flex flex-col gap-4 border-y border-border py-4">
      <div className="flex flex-col gap-2">
        <h3 className="pdpp-body font-medium text-foreground">What changes</h3>
        {changes.map((change) => (
          <div className="flex flex-col gap-0.5" key={change.optionKey}>
            <span className="pdpp-body text-foreground">{change.label}</span>
            <span className="pdpp-body text-muted-foreground">
              <span>{formatWireValue(change.option, change.currentValue, language)}</span>
              <span aria-hidden className="mx-2">
                →
              </span>
              <span className="text-foreground">{formatWireValue(change.option, change.proposedValue, language)}</span>
            </span>
          </div>
        ))}
        {unchanged > 0 ? (
          <p className="pdpp-body text-muted-foreground/70">
            {countWords(unchanged, { one: "unchanged setting", other: "unchanged settings" }, language)}
          </p>
        ) : null}
      </div>

      <p className="pdpp-body text-muted-foreground">{commit.expectedStatus === "active" ? "These settings take effect when you save." : "This change needs your confirmation before it takes effect."}</p>

      <Field help={reasonMessage ? <StateMark tone="attention">{reasonMessage}</StateMark> : undefined} id="config-reason" label="Why are you changing this?">
        <IcInput
          id="config-reason"
          onChange={(e) => setReason(e.target.value)}
          placeholder="e.g. Include the project launch period"
          value={reason}
        />
      </Field>

      <div className="rr-g-form__submit">
        <Button tone="outlined" onClick={onBack} type="button">
          Back to edit
        </Button>
        <Button tone="outlined" disabled={isPending} onClick={onCommit} type="button">
          {isPending ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}

/**
 * A proposal the server has actually stored.
 *
 * Rendered from the persisted revision's own `config`, not from any local
 * draft, so the owner confirms exactly what was written.
 */
function PendingProposal({
  isPending,
  onConfirm,
  onDecline,
  revision,
  activeRevision,
  schema,
}: {
  activeRevision: ConfigRevisionWire | null;
  isPending: boolean;
  onConfirm: (revision: number) => void;
  onDecline: () => void;
  revision: ConfigRevisionWire;
  schema: NonNullable<ConnectionConfigWire["options_schema"]>;
}) {
  const { language } = usePersonDate();
  const byKey = new Map(schema.options.map((option) => [option.option_key, option]));
  return (
    <div className="flex flex-col gap-3 border-y border-border py-4">
      <div className="flex flex-col gap-0.5">
        <h3 className="pdpp-body font-medium text-attention">Awaiting your confirmation</h3>
        <p className="pdpp-body text-muted-foreground">
          Nothing changes until you confirm.
        </p>
      </div>
      <p className="pdpp-body text-muted-foreground">{proposedBy(revision)} asked to change this:</p>
      <dl className="flex flex-col gap-1">
        {changedSettings(revision, activeRevision)
          .map((key) => {
            const option = byKey.get(key);
            const raw = revision.config[key] ?? option?.default;
            return (
              <div className="flex flex-wrap items-baseline gap-2" key={key}>
                <dt className="pdpp-body text-foreground">{key === KEPT_KINDS_KEY ? "What to keep" : optionLabel(key)}</dt>
                <dd className="pdpp-body text-foreground">{option ? <>{formatWireValue(option, activeRevision?.config[key] ?? option.default, language)} → {formatWireValue(option, raw, language)}</> : "This setting changed."}</dd>
              </div>
            );
          })}
      </dl>
      <div className="flex gap-2">
        <Button tone="outlined" disabled={isPending} onClick={() => onConfirm(revision.revision)} type="button">
          {isPending ? "Confirming…" : "Confirm"}
        </Button>
        <Button tone="outlined" disabled={isPending} onClick={onDecline} type="button">Don’t change</Button>
      </div>
    </div>
  );
}

function HistoryBlock({
  activeRevision,
  revisions,
  schema,
}: {
  activeRevision: ConfigRevisionWire | null;
  revisions: readonly ConfigRevisionWire[];
  schema: ConnectionConfigWire["options_schema"];
}) {
  const { language } = usePersonDate();
  const entries = useMemo(
    // biome-ignore lint/suspicious/noUnnecessaryConditions: activeRevision is ConfigRevisionWire | null; tsc rejects removing this guard.
    () => buildHistory(revisions, schema, activeRevision?.revision ?? null, language),
    [revisions, schema, activeRevision, language]
  );
  if (entries.length === 0) {
    return <EmptyRows note="No configuration changes have been recorded yet." />;
  }
  return (
    <div className="flex flex-col gap-2">
      <h3 className="pdpp-body font-medium text-foreground">History</h3>
      <ol className="flex flex-col gap-3">
        {entries.map((entry) => (
          <li className="flex flex-col gap-0.5" key={entry.revision.revision}>
            <span className="pdpp-body font-medium text-foreground">{entry.statusLabel}</span>
            <span className="pdpp-body text-foreground">{entry.summary}</span>
            <span className="pdpp-body text-muted-foreground">Reason: “{entry.reason}”</span>
            <span className="pdpp-body text-muted-foreground/70">{entry.attribution}</span>
          </li>
        ))}
      </ol>
      <TechnicalDetails>
        <ul className="flex flex-col gap-2">
          {entries.map((entry) => (
            <li className="break-words text-xs" key={entry.revision.revision}>
              rev {entry.revision.revision} · {entry.revision.status} · {entry.revision.option_kind} ·{" "}
              {entry.revision.origin} · set_by {entry.revision.set_by} · {entry.revision.set_at}
              {entry.revision.confirmed_by ? ` · confirmed_by ${entry.revision.confirmed_by}` : ""}
              {entry.revision.collection_boundary_fingerprint
                ? ` · fingerprint ${entry.revision.collection_boundary_fingerprint}`
                : ""}
              {" · "}
              {entry.revision.config_contract_id}@{entry.revision.config_contract_version}
              <div>{JSON.stringify(entry.revision.config)}</div>
            </li>
          ))}
        </ul>
      </TechnicalDetails>
    </div>
  );
}

/** Exact machine evidence, never the default visible panel. */
function TechnicalDetails({ children }: { children: React.ReactNode }) {
  return (
    <details className="pdpp-body">
      <summary className="cursor-pointer text-muted-foreground">Technical details</summary>
      <div className="mt-2 overflow-x-auto text-muted-foreground">{children}</div>
    </details>
  );
}

function formatWireValue(option: ConfigOptionWire, raw: unknown, language: string): string {
  if (option.type === "boolean") {
    return raw === true ? "On" : "Off";
  }
  if (Array.isArray(raw)) {
    return summarizeSettingList(option.option_key, raw, language);
  }
  if (option.type === "integer") return typeof raw === "number" && Number.isFinite(raw) ? formatCount(raw, language) : "Not set";
  return typeof raw === "string" && /^[a-z][a-z .,-]{0,79}$/iu.test(raw) ? raw : raw === "" ? "Not set" : "Set";
}

function groupRows(rows: ReturnType<typeof buildCurrentSettings>) {
  const order = ["what_to_collect", "how_it_runs", "advanced"] as const;
  const buckets = new Map<string, [ReturnType<typeof buildCurrentSettings>[number]["group"], typeof rows]>();
  for (const row of rows) {
    const existing = buckets.get(row.group.id);
    if (existing) {
      existing[1].push(row);
    } else {
      buckets.set(row.group.id, [row.group, [row]]);
    }
  }
  return order.flatMap((id) => {
    const bucket = buckets.get(id);
    return bucket ? [bucket] : [];
  });
}

export function ConnectionSettingsHistory({ config, revisions }: Pick<Props, "config" | "revisions">) {
  return <Section title="Settings history"><HistoryBlock activeRevision={config.active_revision} revisions={revisions} schema={config.options_schema} /></Section>;
}

function optionExplanation(option: ConfigOptionWire): string {
  const explanations: Record<string, string> = {
    HISTORY_DAYS: "Increase this to copy older messages.",
    LOOKBACK_DAYS: "Increase this to copy older records.",
    CHANNELS: "Copy messages from the channels you choose.",
    CHANNEL_ALLOWLIST: "Copy messages from the channels you choose.",
    CLAUDE_CODE_PROJECT_EXCLUDE: "Leave out projects whose folder names contain these words.",
    CLAUDE_CODE_PROJECT_INCLUDE: "Copy only projects whose folder names contain these words; leave empty to copy all projects.",
    CHANNEL_TYPES: "Copy only the types of channels you choose.",
    MEMBER_ONLY: "Copy only channels you have joined.",
    SKIP_FILES: "Leave files out of the copy.",
    RECLAIM_UPLOADS: "Include files sent in messages.",
  };
  return explanations[option.option_key.toUpperCase()] ?? "Choose the value to use when this data source syncs.";
}
