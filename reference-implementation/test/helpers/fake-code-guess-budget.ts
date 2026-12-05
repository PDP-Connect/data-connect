// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// An in-memory stand-in for the owner-device code-guess budget (the store's reserve and refund), for pure
// operation tests. It follows the store contract: `reserve` takes one of `max` places in a window atomically
// (check and take in one synchronous step, resolved asynchronously like the store), and `refund` gives one back
// once. The real store is tested against both databases in owner-device-code-guess-budget.test.ts.

export interface FakeCodeGuessBudgetConfig {
  readonly max?: number;
  readonly now?: () => number;
  readonly windowMs?: number;
}

export function createFakeCodeGuessBudget(config: FakeCodeGuessBudgetConfig = {}) {
  const max = config.max ?? 5;
  const windowMs = config.windowMs ?? 10 * 60 * 1000;
  const now = config.now ?? Date.now;
  const windows = new Map<string, { reserved: number; startedAt: number }>();
  return {
    reserve: async (ownerSubjectId: string) => {
      await Promise.resolve();
      const at = now();
      let window = windows.get(ownerSubjectId);
      if (!window || window.startedAt + windowMs <= at) {
        window = { reserved: 0, startedAt: at };
        windows.set(ownerSubjectId, window);
      }
      if (window.reserved >= max) {
        return { admitted: false, refund: async () => undefined };
      }
      window.reserved += 1;
      const taken = window;
      let refunded = false;
      return {
        admitted: true,
        refund: async () => {
          await Promise.resolve();
          if (refunded) return;
          refunded = true;
          if (taken.reserved > 0) taken.reserved -= 1;
        },
      };
    },
  };
}
