// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { DEFAULT_LANGUAGE, personDate, personDateTime, personDay, personTime } from "../../../history/day-cut.ts";
import type { StaticSecretSetup } from "../../../lib/ref-client.ts";

export type ImportStep = "key" | "file" | "folder" | "computer" | number;

export function readImportStep(value: string | undefined): ImportStep | null {
  if (value === "key" || value === "file" || value === "folder" || value === "computer") return value;
  if (value && /^instructions-\d+$/u.test(value)) return Number(value.slice("instructions-".length));
  return null;
}

export function importStepParam(step: ImportStep) {
  return typeof step === "number" ? "instructions-" + step : step;
}

export function importMethods(methods: NonNullable<StaticSecretSetup["file_upload"]>["acquisition_methods"]) {
  const clean = methods.map((method) => ({ ...method, label: method.label.replace(/^\d+\.\s+/u, "") }));
  const [folder, computer] = clean.filter((method) => method.posture === "secondary");
  return {
    primary: clean.filter((method) => method.posture === "primary"),
    help: clean.filter((method) => method.posture !== "primary" && method !== folder && method !== computer),
    folder, computer,
  };
}

export function savedFileDate(lastModified: number, now: number, zone: string | number) {
  if (!Number.isFinite(lastModified) || lastModified <= 0 || lastModified > now) return null;
  const sameDay = personDay(lastModified, zone) === personDay(now, zone);
  return {
    summary: sameDay ? "today, " + personTime(lastModified, zone, DEFAULT_LANGUAGE) : personDateTime(lastModified, zone, DEFAULT_LANGUAGE, now),
    older: now - lastModified > 24 * 60 * 60 * 1000 ? personDate(lastModified, zone, DEFAULT_LANGUAGE, now) : null,
  };
}
