// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export const REFRESH_TIMEOUT_MS = 8_000;
const MAX_BACKOFF_MS = 30_000;

interface RefreshAttempt {
  readAt: number | null;
  startedAt: number;
  rejected: boolean;
}

/** One clock and one outstanding refresh for each mounted poller. */
export class RouteRefreshSchedule {
  attempt: RefreshAttempt | null = null;
  private backoff = 0;
  private refreshOnReturn = false;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  visibilityChanged(visible: boolean) {
    this.refreshOnReturn = visible && this.attempt === null;
  }

  delay(intervalMs: number | null, visible: boolean, pending: boolean): number | null {
    if (!visible || intervalMs === null || pending || this.attempt) return null;
    return this.refreshOnReturn ? 0 : Math.max(intervalMs, this.backoff);
  }

  begin(intervalMs: number | null, visible: boolean, readAt: number | null): RefreshAttempt | null {
    if (!visible || intervalMs === null || this.attempt) return null;
    this.refreshOnReturn = false;
    this.attempt = { readAt, startedAt: this.now(), rejected: false };
    return this.attempt;
  }

  remaining(): number {
    if (!this.attempt) return 0;
    // The computer's clock may be set back meanwhile: never wait longer than the whole time.
    return Math.min(REFRESH_TIMEOUT_MS, Math.max(0, REFRESH_TIMEOUT_MS - (this.now() - this.attempt.startedAt)));
  }

  complete(readAt: number | null): boolean | null {
    const current = this.attempt;
    if (!current) return null;
    this.attempt = null;
    // When a caller supplies a render timestamp, a new one proves a fresh
    // server read. Generic refresh-only callers have no timestamp.
    const failed = current.rejected || (readAt !== null && readAt === current.readAt);
    const elapsed = Math.max(0, this.now() - current.startedAt);
    this.backoff = Math.min(MAX_BACKOFF_MS, Math.max(3 * elapsed, failed ? REFRESH_TIMEOUT_MS : 0));
    return failed;
  }
}
