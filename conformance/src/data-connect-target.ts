// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
//
// Data Connect as a PDPP conformance target: the module the suite's CLI loads with `--target`.
//
// `DataConnectAdapter` drives the product's routes for the legacy cases and holds no families. The
// default export reads the per-run target configuration the launcher writes (its path is in
// DATA_CONNECT_TARGET_CONFIG), builds the adapter, and wraps it so `setup()` also starts the case
// families and `teardown()` stops them. Building a `DataConnectAdapter` directly stays a plain, local
// object. See docs/data-connect.md.

import { readFileSync } from "node:fs";
import type { FamilyAdapters, TargetAdapter } from "@pdpp/conformance-suite";
import { parseApplicabilityDeclarations } from "@pdpp/conformance-suite";
import type { DataConnectConfig } from "./data-connect-adapter.ts";
import { DataConnectAdapter } from "./data-connect-adapter.ts";
import { DATA_CONNECT_UNAVAILABLE, DataConnectFamilies } from "./data-connect-families.ts";

/** The environment variable naming the per-run target configuration the launcher writes. */
export const TARGET_CONFIG_VARIABLE = "DATA_CONNECT_TARGET_CONFIG";

/**
 * Build the target from one configuration: the adapter, its case families, and the Core applicability
 * evidence the configuration declares (`applicability`, absent means none).
 */
export async function dataConnectTarget(config: DataConnectConfig & { readonly applicability?: unknown }) {
  const { applicability, ...adapterConfig } = config;
  const target = withDataConnectFamilies(new DataConnectAdapter(adapterConfig), adapterConfig);
  try {
    return Object.assign(target, { applicability: parseApplicabilityDeclarations(applicability) });
  } catch (cause) {
    await target.teardown();
    throw new Error(
      "Target `applicability` must declare topology as separated or co-located with a role manifest or verified metadata.",
      { cause }
    );
  }
}

/** The suite's CLI calls this: `--target conformance/src/data-connect-target.ts`. */
export default function loadDataConnectTarget(): Promise<TargetAdapter> {
  const path = process.env[TARGET_CONFIG_VARIABLE];
  if (!path) {
    throw new Error(`Set ${TARGET_CONFIG_VARIABLE} to the target configuration the launcher wrote.`);
  }
  return dataConnectTarget(JSON.parse(readFileSync(path, "utf8")));
}

const wrappedTargets = new WeakMap<object, TargetAdapter>();

export function withDataConnectFamilies(
  adapter: DataConnectAdapter,
  config: DataConnectConfig,
  send?: typeof fetch
): TargetAdapter {
  const existing = wrappedTargets.get(adapter);
  if (existing) {
    return existing;
  }
  const setup = adapter.setup.bind(adapter);
  const teardown = adapter.teardown.bind(adapter);
  let supply: DataConnectFamilies | null = null;
  let families: Partial<FamilyAdapters> | undefined;
  let isSetup = false;
  let setupResult: Awaited<ReturnType<typeof setup>>;
  const wrapped = Object.defineProperties(adapter, {
    families: { enumerable: true, get: () => families },
    unavailable: { enumerable: true, value: DATA_CONNECT_UNAVAILABLE },
    setup: {
      value: async () => {
        if (families) {
          return setupResult;
        }
        setupResult = await setup();
        isSetup = true;
        supply = new DataConnectFamilies({
          asUrl: config.asUrl,
          rsUrl: config.rsUrl,
          dcrInitialAccessToken: config.dcrInitialAccessToken,
          source: config.source,
          subjectId: config.subjectId,
          ...(send ? { fetch: send } : {}),
          ...(config.introspectionCredentials ? { introspectionCredentials: config.introspectionCredentials } : {}),
          ...(config.introspectionRecorder ? { introspectionRecorder: config.introspectionRecorder } : {}),
        });
        try {
          families = await supply.start();
          return setupResult;
        } catch (error) {
          const failedSupply = supply;
          supply = null;
          families = undefined;
          try {
            await failedSupply.stop();
          } finally {
            isSetup = false;
            await teardown();
          }
          throw error;
        }
      },
    },
    teardown: {
      value: async () => {
        if (!(isSetup || supply || families)) {
          return;
        }
        const activeSupply = supply;
        supply = null;
        families = undefined;
        isSetup = false;
        let stopError: unknown;
        try {
          await activeSupply?.stop();
        } catch (error) {
          stopError = error;
        }
        try {
          await teardown();
        } catch (error) {
          if (stopError === undefined) {
            throw error;
          }
        }
        if (stopError !== undefined) {
          throw stopError;
        }
      },
    },
  });
  wrappedTargets.set(adapter, wrapped);
  return wrapped;
}
