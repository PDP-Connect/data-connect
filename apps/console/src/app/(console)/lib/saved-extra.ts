// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { getConnectionSetupStatus, getStaticSecretSetupIfAny } from "./ref-client.ts";

/**
 * The optional extra a source can save, and whether it has one. Only a capture the connector marks as not required can
 * be one, so no other source pays for these reads. A read that fails leaves the page as it was without them.
 */
export async function loadOptionalExtra(
  manifest: object | null | undefined,
  connectorId: string,
  connectionId: string,
  sourceBindingKind?: string | null
): Promise<{ label: string; saved: boolean } | null> {
  const setup = (manifest as { setup?: { credential_capture?: { required?: unknown } } } | null | undefined)?.setup;
  // A source signed in at the service keeps that sign-in where an extra would go, so it is offered none.
  if (setup?.credential_capture?.required !== false || sourceBindingKind === "provider_auth_account") return null;
  const capture = await getStaticSecretSetupIfAny(connectorId).then((read) => read?.credential_capture, () => undefined);
  if (capture?.sign_in !== false) return null;
  const status = await getConnectionSetupStatus(connectionId).catch(() => null);
  if (!status) return null;
  return { label: capture.label, saved: status.credential.present };
}
