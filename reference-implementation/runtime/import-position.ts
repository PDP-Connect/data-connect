// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  type ConnectorManifestLike,
  manualUploadSetupFromManifest,
  staticSecretCredentialCaptureFromManifest,
} from "../server/connection-setup-plan.ts";

interface PositionFacts {
  runtime_requirements?: { bindings?: Record<string, { required?: boolean } | undefined> | null } | null;
  streams?: readonly { relationships?: readonly unknown[] | null; semantics?: string }[] | null;
}

/**
 * Whether an import of submitted files starts from the position the source's last import saved, and saves its own.
 *
 * Only such a source needs it whose records name a parent record of the same source: the position tells its connector
 * which parent, for example which chat, a later export belongs to. It is safe only where nothing but imports moves the
 * position, so the source must have no sign-in, browser or required network of its own. And each stream must take a
 * record again when it comes again: a connector of a stream that only grows may use the position to leave out every
 * record before it, and an older export would then import as empty.
 */
export function importsShareOnePosition(manifest: Readonly<Record<string, unknown>>): boolean {
  const source = manifest as ConnectorManifestLike;
  const { runtime_requirements: requirements, streams } = manifest as PositionFacts;
  const { browser, network } = requirements?.bindings ?? {};
  return (
    manualUploadSetupFromManifest(source) !== null &&
    staticSecretCredentialCaptureFromManifest(source) === null &&
    !browser &&
    (!network || network.required === false) &&
    Boolean(streams?.every((stream) => stream.semantics === "mutable_state")) &&
    Boolean(streams?.some((stream) => stream.relationships?.length))
  );
}
