// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Budget for device user-code guesses that name no request (`as.device.decision`, code-only path).
 *
 * RFC 8628 section 5.1 asks the authorization server to rate-limit user-code entry. Two budgets do that:
 *
 *   - A guess at a known request is counted on that request's own row (`owner_device_auth.wrong_attempts`),
 *     by one conditional update that closes the request on the fifth wrong code. That budget is part of the
 *     request, so it survives a restart and cannot be evicted. It is not in this file.
 *   - A code typed with no approval_id can name no request when it is wrong, so there is no row to count it
 *     on. It is charged here, to the approving owner: `reserve` takes one of `max` places in a fixed window
 *     before the lookup, and the caller gives it back with `refund` when the code turns out right.
 *
 * `reserve` and `refund` are synchronous, so reserving before the first await makes admission atomic: callers
 * racing each other cannot spend more than `max` places. Counts live in memory (a restart clears the window,
 * and a deployment with several server processes has one window per process). That is a deliberate trade:
 * persisting them needs a table in both SQLite and PostgreSQL, with backup and person-scope entries, to guard
 * only guesses that match no pending request, which the row budget does not cover but which an owner session
 * is already required to make. The window ends by itself, as the owner-login limiter does: never a permanent
 * lockout.
 */

export interface DeviceCodeGuessReservation {
  readonly admitted: boolean;
  /** Give the place back (once), when the code was right. A refused reservation has nothing to refund. */
  readonly refund: () => void;
}

export interface DeviceCodeGuessBudget {
  reserve: (key: string) => DeviceCodeGuessReservation;
}

export interface DeviceCodeGuessBudgetConfig {
  /** Places per key per window. Default: 5. */
  readonly max?: number;
  /** Most keys kept at once; the least recently used are dropped first. Default: 1000. */
  readonly maxKeys?: number;
  readonly now?: () => number;
  /** Window length. Default: 10 minutes. */
  readonly windowMs?: number;
}

interface Window {
  reserved: number;
  startedAt: number;
}

const REFUSED: DeviceCodeGuessReservation = Object.freeze({
  admitted: false,
  refund: () => {
    // Nothing was taken.
  },
});

export function createDeviceCodeGuessBudget(config: DeviceCodeGuessBudgetConfig = {}): DeviceCodeGuessBudget {
  const max = config.max ?? 5;
  const windowMs = config.windowMs ?? 10 * 60 * 1000;
  const maxKeys = config.maxKeys ?? 1000;
  const now = config.now ?? Date.now;
  const windows = new Map<string, Window>();

  return {
    reserve: (key) => {
      const at = now();
      let window = windows.get(key);
      if (!window || window.startedAt + windowMs <= at) {
        window = { reserved: 0, startedAt: at };
      }
      // Re-insert so the least recently used key is the first one dropped.
      windows.delete(key);
      windows.set(key, window);
      while (windows.size > maxKeys) {
        const oldest = windows.keys().next().value;
        if (oldest === undefined) break;
        windows.delete(oldest);
      }
      if (window.reserved >= max) {
        return REFUSED;
      }
      window.reserved += 1;
      const taken = window;
      let refunded = false;
      return {
        admitted: true,
        refund: () => {
          if (refunded) return;
          refunded = true;
          if (taken.reserved > 0) taken.reserved -= 1;
        },
      };
    },
  };
}
