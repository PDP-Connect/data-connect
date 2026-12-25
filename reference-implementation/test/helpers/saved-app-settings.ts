// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { appSettingsGroup, settingsToSave, signInAddresses } from "../../server/connector-environment-access.ts";
import { createRequestProviderAppConfigStore } from "../../server/request-store-factories.ts";

process.env.PDPP_CREDENTIAL_ENCRYPTION_KEY ??= "test saved app settings encryption key";

/** Saves a connector's app settings as the Settings page does, for a test that is not about that page. */
export async function saveAppSettings(manifest: unknown, values: Readonly<Record<string, string>>): Promise<void> {
  const identityGroup = appSettingsGroup(manifest);
  const addresses = signInAddresses(manifest);
  if (!addresses) {
    throw new Error("The fixture has no sign-in addresses.");
  }
  const store = createRequestProviderAppConfigStore();
  const saved = await store.readGroup(identityGroup);
  await store.setMany({
    identityGroup,
    updatedAt: new Date().toISOString(),
    values: Object.entries(settingsToSave(identityGroup, addresses, saved, values)).map(([logicalKey, value]) => ({
      logicalKey,
      value,
    })),
  });
}
