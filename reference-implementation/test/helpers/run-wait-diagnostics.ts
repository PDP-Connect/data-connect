// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

const TERMINAL = new Set(["completed", "failed", "cancelled", "abandoned"]);
const OBSERVED_STATES = new Set(["started", "running", "queued", "pending", "waiting", "blocked", ...TERMINAL]);
function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

// Capture only the timeline's structural status; do not print record bodies,
// interaction details, secrets, or an entire response. Last observed event
// is deliberately not called the actual latest when a page was truncated.
export function runWaitDiagnostics(now: () => number = Date.now) {
  const began = now();
  let httpStatus: number | undefined;
  let state = "unknown";
  let lastEvent = "none";
  let truncated = false;
  return {
    observe(status: number, body: unknown) {
      httpStatus = status;
      if (status !== 200) return;
      const timeline = asRecord(body);
      if (!timeline || !Array.isArray(timeline.data)) return;
      const terminal = timeline.terminal_status;
      const last = asRecord(timeline.data.at(-1));
      const event = last?.event_type;
      const eventState = last?.status;
      state = typeof terminal === "string" && TERMINAL.has(terminal)
        ? terminal : typeof eventState === "string" && OBSERVED_STATES.has(eventState)
          ? eventState : terminal === null ? "not_terminal" : "unknown";
      lastEvent = typeof event === "string" && /^[a-z][a-z0-9_.-]{0,63}$/.test(event) ? event : "none";
      truncated = timeline.truncated === true;
    },
    error(label: string) {
      return new Error(`${label}; elapsed_ms=${Math.max(0, now()-began)} state=${state} last_observed_event=${lastEvent} page_truncated=${truncated} http_status=${httpStatus ?? "none"}`);
    },
  };
}
