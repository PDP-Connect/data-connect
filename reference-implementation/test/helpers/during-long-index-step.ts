// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

function gate() {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

/** Runs `run` while an index upkeep step holds the source for longer than one save waits for another. */
export async function duringLongIndexStep<T>(hold: (held: () => Promise<void>) => Promise<void>, run: () => Promise<T>): Promise<T> {
  // Short stand-ins for the defaults: a save waits 2 s for another save and 30 s for an upkeep step.
  const settings = { PDPP_INGEST_BACKGROUND_QUIET_MS: "1", PDPP_INGEST_BACKGROUND_WAIT_MS: "5000", PDPP_INGEST_LOCK_WAIT_MS: "20" };
  const before = Object.keys(settings).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, settings);
  const held = gate();
  const release = gate();
  try {
    const step = hold(() => {
      held.open();
      return release.wait;
    });
    await held.wait;
    const outcome = run();
    // Reported below; until then a refusal must not count as unhandled.
    outcome.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 45));
    release.open();
    await step;
    return await outcome;
  } finally {
    release.open();
    for (const [name, value] of before) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}
