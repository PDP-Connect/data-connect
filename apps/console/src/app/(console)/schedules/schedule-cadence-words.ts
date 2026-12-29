// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { countForm } from "@pdpp/display/plain-words";

export const MANUAL_CADENCE = "Only when I start a sync";

export function formatIntervalWords(seconds: number): string {
  if (seconds === 3600) return "About every hour";
  if (seconds === 604_800) return "Every week";
  if (seconds === 86_400) return "Every day";
  if (seconds % 86_400 === 0) {
    const days = seconds / 86_400;
    return `Every ${days} ${countForm(days, { one: "day", other: "days" })}`;
  }
  if (seconds % 3600 === 0) {
    const hours = seconds / 3600;
    return `Every ${hours} ${countForm(hours, { one: "hour", other: "hours" })}`;
  }
  if (seconds % 60 === 0) {
    const minutes = seconds / 60;
    return `Every ${minutes} ${countForm(minutes, { one: "minute", other: "minutes" })}`;
  }
  return `Every ${seconds} ${countForm(seconds, { one: "second", other: "seconds" })}`;
}
