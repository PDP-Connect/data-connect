"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { openResource } from "../../../../../../src/lib/open-resource";
import { SERVICE_DETAILS } from "./reachability-errors.ts";
import { usePersonDate } from "../history/person-date-context.tsx";
import { Input } from "@pdpp/operator-ui/ui/input";
import { Eye, Lock, Timer } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { Field } from "../components/field.tsx";
import { TechnicalDisclosure } from "../components/page-kinds.tsx";
import { ApprovalDisclosure, ConsentDisclosures, ConsentFacts, DisclosureDetails, PlainDisclosure, readDisclosure, setupOperationalDetails, splitFacts, UnknownFactsCount } from "./reachability-consent.tsx";
import { type Action, type Draft, type FactKind, formatDisclosures, effectLines, type Review, shortFactLines } from "./prepare-remote-access.ts";
import { plain, withoutVendorName } from "./plain-text.ts";
import { PARTIAL_SETUP_APPROVAL_DETAILS, READER_UNSTATED, serviceName, SETUP_APPROVAL_DETAILS, SETUP_INPUT_SOURCE, stepWords, TRAFFIC_READERS_LABEL, type WayWords } from "./way-words.ts";
import { Button } from "../components/button.tsx";

// The icon each short fact line carries, as in the approved mockups: who must
// sign in, who can read traffic, and what it costs or how long it lasts.
// Line icons from the bundled set, not emoji (GRAMMAR.md 9).
const factIcons: Record<FactKind, ReactNode> = {
  access: <Lock aria-hidden="true" className="rr-g-icon" data-icon="lock" />,
  traffic: <Eye aria-hidden="true" className="rr-g-icon" data-icon="eye" />,
  deal: <Timer aria-hidden="true" className="rr-g-icon" data-icon="timer" />,
};

/** One short fact line with its icon. */
function FactLineItem({ line }: { line: { kind: FactKind; text: string } }) {
  return (
    <li className="rr-g-text-body flex items-start gap-2.5">
      <span aria-hidden="true" className="w-4 flex-none text-center text-muted-foreground">
        {factIcons[line.kind]}
      </span>
      <span>{line.text}</span>
    </li>
  );
}

/**
 * The review's disclosure lines, a Details list, and the one button. Above the
 * button sits one line per kind (access, traffic, deal) under a caption naming
 * the selected way; every other line, and the owner steps' own words, sit in the
 * Details below — unless a kind has no line or a shape is unclassified, when
 * every line stays above the button and Details opens. The click sends the
 * review id and digest of the facts rendered here, read from this same `review`
 * value, so what the owner sees and what is approved cannot differ.
 */
export function TurnOnCard({
  review,
  busy,
  changed,
  onTurnOn,
  steps = [],
  words = null,
}: {
  review: Review;
  /** Owner steps the route approval satisfies (the trial's consent). Their facts are shown here, beside the review's. */
  steps?: Action[];
  busy: boolean;
  /** Labels of the facts that changed since the owner last saw them. */
  changed: string[] | null;
  /** May return a promise; the card ignores a second click until it settles. */
  onTurnOn: (review: Review) => void;
  /** The selected way's own words: its name above the one line per kind, and its name in sentences. Null when the library gave none. */
  words?: WayWords | null;
}) {
  // A second click can arrive before `busy` renders; the ref closes that gap.
  const submitting = useRef(false);
  async function submit() {
    if (submitting.current) return;
    submitting.current = true;
    try {
      await onTurnOn(review);
    } finally {
      submitting.current = false;
    }
  }
  const { language } = usePersonDate();
  const candidate = review.candidate;
  const consent = candidate.consent;
  const complete =
    consent?.scope?.kind === "route" &&
    consent.facts !== undefined &&
    consent.disclosures != null &&
    candidate.consentFactsDigest === consent.consentFactsDigest &&
    steps.every((step) => step.consent?.facts !== undefined && step.consent.disclosures != null);
  const { shown, unknown } = splitFacts(consent?.facts ?? []);
  const { lines: routeLines, remaining, unread } = formatDisclosures(candidate, words, language);
  const reduced = shortFactLines(routeLines, language);
  const lines = [...routeLines.map((line) => line.text), ...steps.map((step) => step.disclosure.text), ...steps.map((step) => step.label)];
  const bound = [remaining, ...steps.map((step) => step.consent?.disclosures)];
  // An unreadable shape opens Details: the owner is never asked to approve text that is hidden.
  const readable = readDisclosure(bound, candidate.providerId);
  // One line per kind above the button only when every kind has a line and
  // nothing is unclassified; otherwise every line stays above the button and
  // Details opens instead, so no approved text is ever hidden.
  const compact = reduced !== null && !readable.unreadable && !unread;
  const shownLines = compact && reduced ? reduced.shown : routeLines;
  const movedLines = compact && reduced ? reduced.rest : [];
  // Everything the service reports that the short lines do not carry, one click away.
  const details = complete ? (
    <div className="grid gap-2" data-disclosure="">
      <h4 className="rr-g-text-body cursor-pointer text-muted-foreground">
        Details · everything {serviceName(words)} tells us about this connection
      </h4>
      <div className="grid gap-3">
        {consent.scope?.query.target ? <p className="pdpp-caption break-words">Connects to: {consent.scope.query.target}</p> : null}
        {consent.scope?.query.expectedOrigin ? (
          <p className="pdpp-caption break-words">Your address will be: {consent.scope.query.expectedOrigin}</p>
        ) : null}
        {movedLines.length > 0 ? (
          <ul className="grid gap-2">
            {movedLines.map((line) => (
              <FactLineItem key={line.text} line={line} />
            ))}
          </ul>
        ) : null}
        <PlainDisclosure value={bound} except={lines} providerId={candidate.providerId} />
        <ConsentDisclosures value={consent.disclosures} providerId={candidate.providerId} />
        <ConsentFacts facts={shown} providerId={candidate.providerId} />
        <UnknownFactsCount count={unknown} service={serviceName(words)} />
        {steps.map((step) => (
          <div className="grid gap-2" key={step.id}>
            <h4 className="pdpp-label">{plain(step.label)}</h4>
            {compact ? <p className="pdpp-caption whitespace-pre-wrap break-words">{step.disclosure.text}</p> : null}
            {step.instructions ? <p className="pdpp-caption break-words">{step.instructions}</p> : null}
            <ConsentDisclosures value={step.consent?.disclosures} providerId={candidate.providerId} />
            <ConsentFacts facts={splitFacts(step.consent?.facts ?? []).shown} providerId={candidate.providerId} />
          </div>
        ))}
      </div>
    </div>
  ) : null;
  return (
    <section aria-label="Turn on" className="grid gap-4">
      {changed ? (
        <p className="rr-g-text-body border-border/70 border-y py-3 text-attention" role="status">
          Details of this connection changed: {changed.length > 0 ? changed.map((label) => plain(label)).join(", ") : "see Details"}.
        </p>
      ) : null}
      {complete ? (
        <>
          {compact && words ? <p className="pdpp-caption">For {plain(words.title)}:</p> : null}
          {steps.map((step) => {
            const operational = setupOperationalDetails(step.consent?.disclosures);
            return Object.keys(operational).length
              ? <ConsentDisclosures key={step.id} value={operational} providerId={candidate.providerId} operational />
              : null;
          })}
          <ul className="grid gap-2">
            {shownLines.map((line) => (
              <FactLineItem key={line.text} line={line} />
            ))}
            {!compact
              ? steps.map((step) => (
                  <li className="grid gap-1" key={step.id}>
                    <span className="rr-g-text-body font-medium">{plain(step.label)}</span>
                    <span className="rr-g-text-body text-muted-foreground">{step.disclosure.text}</span>
                  </li>
                ))
              : null}
          </ul>
        </>
      ) : (
        <p className="rr-g-text-body" role="status">
          {SERVICE_DETAILS}
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        <Button tone="filled" disabled={busy || !complete} onClick={() => void submit()} type="button">
          Turn on remote access
        </Button>
      </div>
      {details}
    </section>
  );
}

/** A setup action with effects. Nothing runs until Allow. */
export function AllowCard({
  action,
  draft,
  busy,
  onAllow,
  onOther,
  onRetry,
}: {
  action: Action;
  draft: Draft;
  busy: boolean;
  /** May return a promise; the card ignores a second click until it settles. */
  onAllow: (action: Action, input: { value?: string; secret?: string }) => void;
  /** Reads the step's details again. Shown only when they did not load. */
  onRetry: () => void;
  /** Absent when no other way can be chosen: the button is then not shown. */
  onOther?: () => void;
}) {
  const [value, setValue] = useState("");
  // A second click can arrive before `busy` renders; the ref closes that gap.
  const submitting = useRef(false);
  const field = draft.configuration.inputRequirements.find((item) => item.actionId === action.id);
  const { consent, obtainUrl: actionObtainUrl, hasRejectedObtainUrl, ...knownAction } = action;
  const complete = consent?.facts !== undefined && consent.disclosures != null;
  // A step that has its own words shows them; the library's engineer text for it moves into the closed fold.
  // A step with none (a library that does not write them yet) shows the library's text, as before.
  const words = stepWords(action, field);
  const own = words.title !== null;
  const actionHelp = action.help?.trim();
  const fieldHelp = field?.help?.trim();
  const source = field?.obtainUrl || field?.hasRejectedObtainUrl
    ? field
    : { obtainUrl: actionObtainUrl, hasRejectedObtainUrl };
  const obtainUrl = source.obtainUrl ? URL.parse(source.obtainUrl) : null;
  const safeObtainUrl = obtainUrl?.protocol === "https:" && !obtainUrl.username && !obtainUrl.password ? obtainUrl.href : null;
  const libraryFieldLabel = (field?.secret ? action.secretLabel : action.valueLabel) ?? field?.label;
  const fieldLabel = (own ? words.fieldLabel : null) ?? libraryFieldLabel;
  // The line that says where to get the value: the library's own words when it has them, else the app's generic text.
  const hasSource = Boolean(source.obtainUrl || source.hasRejectedObtainUrl);
  const sourceLine = own ? words.obtainHelp : hasSource ? SETUP_INPUT_SOURCE : null;
  const libraryLines = own ? [...new Set([action.label, actionHelp, fieldHelp, libraryFieldLabel].filter((line): line is string => Boolean(line?.trim())))] : [];
  const reader = consent?.facts?.find((fact) =>
    fact.id === "payload-readers" && fact.known && typeof fact.value === "string" && fact.value.trim() !== ""
  );
  const effects = effectLines(action);
  const declaration = withoutVendorName(action.disclosure.text);
  const approvedDisclosure = (consent?.disclosures as { action?: Pick<Action, "disclosure"> } | null)?.action?.disclosure?.text;
  const declarations = [...new Set([action.disclosure.text, approvedDisclosure].filter(
    (text): text is string => typeof text === "string" && text.trim() !== "",
  ))];
  const otherEffects = effects.filter((line) => line !== declaration);
  const effectList = (lines: string[]) => (
    <ul className="grid gap-1">
      {lines.map((line) => (
        <li className="rr-g-text-body" key={line}>
          {plain(line)}
        </li>
      ))}
    </ul>
  );
  // An input the library marks `required: false` may stay blank; a blank one is omitted, never sent as "".
  const blocked = field !== undefined && field.required !== false && value === "";
  async function allow() {
    if (submitting.current) return;
    submitting.current = true;
    const given = field && value !== "" ? { [field.secret ? "secret" : "value"]: value } : {};
    setValue("");
    try {
      await onAllow(action, given);
    } finally {
      submitting.current = false;
    }
  }
  return (
    <section aria-label="Allow this step" className="grid gap-3 rounded-xl border p-4">
      <h3 className="pdpp-label">{plain(words.title ?? action.label)}</h3>
      {field ? (
        <>
          {own ? null : actionHelp || fieldHelp ? <p className="rr-g-text-body">{actionHelp || fieldHelp}</p> : null}
          {sourceLine ? (
            <p className="rr-g-text-body">
              {safeObtainUrl ? (
                <a
                  className="underline"
                  href={safeObtainUrl}
                  onClick={(event) => {
                    event.preventDefault();
                    void openResource(safeObtainUrl, { kind: "external-url" });
                  }}
                >
                  {sourceLine}
                </a>
              ) : (
                sourceLine
              )}
            </p>
          ) : null}
          <Field id="turn-on-field" label={plain(fieldLabel ?? field.label)} help={!own && actionHelp && fieldHelp !== actionHelp ? fieldHelp : undefined}>
            <Input
              autoComplete="off"
              id="turn-on-field"
              onChange={(event) => setValue(event.target.value)}
              placeholder={action.valuePlaceholder ?? (field.secret ? "Paste it here" : "Type it here")}
              type={field.secret ? "password" : "text"}
              value={value}
            />
          </Field>
          {reader ? (
            <p className="rr-g-text-body"><span className="pdpp-label">{TRAFFIC_READERS_LABEL}</span>{" "}{reader.value}</p>
          ) : declarations.length ? (
            declarations.map((text) => <p className="rr-g-text-body" key={text}>{text}</p>)
          ) : complete ? <p className="rr-g-text-body">{READER_UNSTATED}</p> : null}
        </>
      ) : (
        <>
          {effectList(effects)}
          {complete ? <ApprovalDisclosure actionDisclosure={action.disclosure} consent={consent} shown={[action.label, ...effects]} /> : null}
        </>
      )}
      {complete ? null : (
        <p className="rr-g-text-body" role="status">
          {SERVICE_DETAILS}
        </p>
      )}
      <div className="flex flex-wrap gap-3">
        <Button tone="filled"
          disabled={busy || !complete || blocked}
          onClick={() => void allow()}
          type="button"
        >
          Allow
        </Button>
        {complete ? null : (
          <Button tone="outlined" disabled={busy} onClick={onRetry} type="button">
            Try again
          </Button>
        )}
        {onOther ? (
          <Button tone="outlined" disabled={busy} onClick={onOther} type="button">
            Choose another way
          </Button>
        ) : null}
      </div>
      {field ? (
        <TechnicalDisclosure label={complete ? SETUP_APPROVAL_DETAILS : PARTIAL_SETUP_APPROVAL_DETAILS}>
          <div className="rr-g-stack">
            {libraryLines.length > 0 ? effectList(libraryLines) : null}
            {otherEffects.length ? effectList(otherEffects) : null}
            {consent ? (
              <ApprovalDisclosure
                actionDisclosure={action.disclosure}
                consent={consent}
                showStructured
              />
            ) : null}
            {consent?.disclosures == null ? (
              <DisclosureDetails open value={{ action: knownAction }} providerId={consent?.scope.providerId} />
            ) : null}
          </div>
        </TechnicalDisclosure>
      ) : null}
    </section>
  );
}

const steps = ["Checked this computer", "Connecting to", "Checking it works from the internet"] as const;

/** Where a turn-on is, from the host's lifecycle phase. */
export function checklistStep(phase: string | null): 1 | 2 {
  return phase === "detected" || phase === "checking" || phase === "verified" ? 2 : 1;
}

export function TurningOnChecklist({
  service,
  step,
  busy,
  onCancel,
}: {
  service: string;
  /** Index of the step under way: 1 connecting, 2 checking. */
  step: 1 | 2;
  busy: boolean;
  onCancel: () => void;
}) {
  return (
    <section aria-label="Turning on" className="grid gap-3 border-y border-border/70 py-3">
      <p className="rr-g-text-body" role="status">
        <span className="text-primary">Turning on</span>
        <span className="text-muted-foreground"> · This usually takes a few seconds.</span>
      </p>
      <ol className="grid">
        {steps.map((label, index) => {
          const text = index === 1 ? `${label} ${plain(service)}…` : label;
          const mark = index < step ? "✓" : index === step ? "◌" : "○";
          return (
            <li aria-current={index === step ? "step" : undefined} className="rr-g-text-body flex items-center gap-2.5 border-border/70 border-b py-2 last:border-b-0" key={label}>
              <span
                aria-hidden="true"
                className={`rr-g-text-small w-5 flex-none text-center ${
                  index < step ? "text-primary" : index === step ? "text-attention" : "text-muted-foreground"
                }`}
              >
                {mark}
              </span>
              {text}
            </li>
          );
        })}
      </ol>
      <div className="flex flex-wrap gap-3">
        <Button tone="outlined" disabled={busy} onClick={onCancel} type="button">
          Cancel
        </Button>
      </div>
    </section>
  );
}
