// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { EmittedMessage } from "@pdpp/connector-protocol";
import { LocalObservationStore } from "./observation-store.ts";
import type { ObservationRun, RecoveryHintOrigin, WireParse } from "./observations.ts";
import { createObservationRun, isObservationIdSyntax, validateDiagnosticDescriptors } from "./observations.ts";

const OBSERVATION_TYPE_TEXT_RE = /"type"\s*:\s*"OBSERVATION"/u;

// A terminal status outside the protocol is not a DONE the collector can use.
export const MISSING_COLLECTOR_DONE = "connector exited without terminal DONE";

export function assertCollectorDoneStatus(message: Record<string, unknown>): void {
  if (message.type === "DONE" && message.status !== "succeeded" && message.status !== "failed") {
    throw new Error(MISSING_COLLECTOR_DONE);
  }
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readWire(line: string): WireParse {
  try {
    return { ok: true, value: JSON.parse(line) as unknown };
  } catch {
    return { ok: false };
  }
}

function gateHint(run: ObservationRun, hint: unknown, origin: RecoveryHintOrigin): string {
  const action = typeof hint === "string" ? hint : object(hint)?.action;
  return typeof action === "string" && run.gateRecoveryHint(action, origin).result === "authorized"
    ? action
    : "unknown";
}

function readBasis(run: ObservationRun, declared: boolean, raw: unknown): string[] {
  if (
    !(declared && Array.isArray(raw)) ||
    raw.length > 256 ||
    !raw.every((id: unknown) => isObservationIdSyntax(id) && (run.hasEmittedId(id) || run.idLedgerOverflowed()))
  ) {
    throw new Error("Connector emitted invalid DONE.error.basis");
  }
  return [...new Set<string>(raw)];
}

function readTerminalBasis(
  run: ObservationRun,
  declared: boolean,
  value: Record<string, unknown>
): string[] | undefined {
  const raw = object(value.error)?.basis;
  return raw === undefined ? undefined : readBasis(run, declared, raw);
}

function projectDiagnosticHints(run: ObservationRun, value: Record<string, unknown>): EmittedMessage {
  if (value.type === "SKIP_RESULT" && value.recovery_hint !== undefined) {
    return { ...value, recovery_hint: gateHint(run, value.recovery_hint, "skip_result") } as EmittedMessage;
  }
  const error = value.type === "DONE" ? object(value.error) : null;
  if (error) {
    // Never spread an untrusted error object, raw message, basis or extension fields.
    return {
      ...value,
      error:
        error.recovery_hint === undefined
          ? undefined
          : { recovery_hint: gateHint(run, error.recovery_hint, "done_error") },
    } as EmittedMessage;
  }
  return value as EmittedMessage;
}

export interface CollectorObservation {
  close: () => void;
  persist: (runId: string, canceled: boolean) => void;
  readLine: (line: string, lineNumber: number) => EmittedMessage | null;
}

export function createCollectorObservation(input: {
  baseUrl: string;
  connectorId: string;
  declared: boolean;
  descriptorInput?: unknown;
  deviceId: string;
  queuePath: string;
  sourceInstanceId: string;
}): CollectorObservation {
  // Do not accept descriptors authored by an undeclared emitter.
  if (!input.declared && input.descriptorInput !== undefined) {
    throw new Error("Connector supplied diagnostic descriptors without declaring OBSERVATION");
  }
  const descriptors = validateDiagnosticDescriptors(input.descriptorInput);
  const run = createObservationRun({ declared: input.declared, descriptors });
  const store = new LocalObservationStore(input);
  let basis: readonly string[] | undefined;
  let terminalSeen = false;
  return {
    close: () => store.close(),
    persist: (runId, canceled) => {
      const snapshot = run.snapshot();
      if (snapshot.facts.length || snapshot.defects.length || snapshot.connector_suggestions?.length) {
        try {
          store.put({ descriptors, doneBasis: canceled ? [] : (basis ?? []), runId, snapshot });
        } catch {
          // As on the reference runtime, a diagnostic write must not lose a
          // collection result. Never echo the database error or owner facts.
        }
      }
    },
    readLine: (line, lineNumber) => {
      const wire = readWire(line);
      const value = wire.ok ? object(wire.value) : null;
      if (value?.type === "OBSERVATION" || (!wire.ok && OBSERVATION_TYPE_TEXT_RE.test(line))) {
        if (terminalSeen) {
          throw new Error("Connector emitted a protocol message after terminal DONE");
        }
        run.acceptWire(wire, Buffer.byteLength(line, "utf8"));
        return null;
      }
      if (!value || typeof value.type !== "string") {
        // Neither this line nor the JS parser's quoted snippets are generic evidence.
        throw new Error(`Invalid connector protocol line ${lineNumber} (${Buffer.byteLength(line, "utf8")} bytes)`);
      }
      if (terminalSeen) {
        throw new Error("Connector emitted a protocol message after terminal DONE");
      }
      if (value.type === "DONE") {
        assertCollectorDoneStatus(value);
        terminalSeen = true;
        basis = readTerminalBasis(run, input.declared, value);
      }
      return projectDiagnosticHints(run, value);
    },
  };
}
