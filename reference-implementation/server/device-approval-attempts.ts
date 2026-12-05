// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Wrong-code attempt counting for device approvals (`as.device.decision`).
 *
 * Nothing upstream limits guesses at a device user code: `owner-login-rate-limit.ts` throttles
 * `POST /owner/login` by source IP, and `/device/approve` sits behind the owner session and CSRF
 * checks only. A user code is six hex digits, so the guesses are bounded here, per key:
 *
 *   - the approval_id path keys on the pending request (`approval:<id>`); the operation closes the
 *     request after `max` wrong codes, so the count never has to expire;
 *   - the code-only path cannot name a request (a wrong code matches none), so it keys on the
 *     approving owner (`owner:<subject>`) and blocks for `blockMs`, then clears itself. A block that
 *     ends by itself follows the owner-login limiter: never a permanent lockout.
 *
 * Counts live in memory: a restart clears them, and the request they guard lives five minutes.
 */

export interface DeviceApprovalAttempts {
  /** Forget a key, after a right code. */
  clear: (key: string) => void;
  /** Count one wrong code; `exhausted` is true once the key has reached its limit. */
  fail: (key: string) => { exhausted: boolean };
  /** True while the key is over its limit. */
  isBlocked: (key: string) => boolean;
}

export interface DeviceApprovalAttemptsConfig {
  /** How long an exhausted key stays blocked. Default: 10 minutes. */
  readonly blockMs?: number;
  /** Most keys kept at once; the oldest are dropped first. Default: 1000. */
  readonly maxKeys?: number;
  /** Wrong codes allowed per key. Default: 5. */
  readonly max?: number;
  readonly now?: () => number;
}

interface Entry {
  blockedUntil: number;
  failures: number;
}

export function createDeviceApprovalAttempts(config: DeviceApprovalAttemptsConfig = {}): DeviceApprovalAttempts {
  const max = config.max ?? 5;
  const blockMs = config.blockMs ?? 10 * 60 * 1000;
  const maxKeys = config.maxKeys ?? 1000;
  const now = config.now ?? Date.now;
  const entries = new Map<string, Entry>();

  const live = (key: string): Entry | undefined => {
    const entry = entries.get(key);
    if (entry && entry.blockedUntil !== 0 && entry.blockedUntil <= now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  };

  return {
    clear: (key) => {
      entries.delete(key);
    },
    fail: (key) => {
      const entry = live(key) ?? { blockedUntil: 0, failures: 0 };
      entry.failures += 1;
      const exhausted = entry.failures >= max;
      if (exhausted) {
        entry.blockedUntil = now() + blockMs;
      }
      // Re-insert so the least recently used key is the first one dropped.
      entries.delete(key);
      entries.set(key, entry);
      while (entries.size > maxKeys) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      return { exhausted };
    },
    isBlocked: (key) => {
      const entry = live(key);
      return entry !== undefined && entry.failures >= max;
    },
  };
}
