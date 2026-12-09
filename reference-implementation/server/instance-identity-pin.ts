// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import path from "node:path";
import { INSTANCE_IDENTITY_FILE, type InstanceIdentity } from "./instance-identity.ts";
import { readInstanceIdentityPin, writeInstanceIdentityPin } from "./stores/people-store.ts";

/**
 * The server's identity file lives in the data folder, outside the database, and what depends on it
 * (the key a paired desktop trusts, and repeating an invitation whose answer was lost) is lost with it. A redeploy with no volume, or
 * a second process with a folder of its own, would swap the identity without a word. So the database
 * remembers the public fingerprint of the identity it was first started with, and a start under any
 * other identity, or with no identity file at all, is refused.
 *
 * The one way past it is deliberate: `PDPP_ACCEPT_NEW_INSTANCE_IDENTITY=<the old fingerprint>`. It names
 * the identity being given up, so it does nothing for any other and is harmless if left set.
 */

export const ACCEPT_NEW_IDENTITY_ENV = "PDPP_ACCEPT_NEW_INSTANCE_IDENTITY";

export class InstanceIdentityMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InstanceIdentityMismatchError";
  }
}

function refusal(problem: string, pinned: string, dataDir: string): InstanceIdentityMismatchError {
  return new InstanceIdentityMismatchError(
    `${problem} The identity file is kept in the data folder, set by PDPP_DATA_DIR (now ${dataDir}); ` +
      "put that folder on a volume that survives a redeploy, and give every server process on this database the same one. " +
      `If this is a new server on purpose, start once with ${ACCEPT_NEW_IDENTITY_ENV}=${pinned}. ` +
      "Desktops attached under the old identity then have to be attached again; invitation links already sent keep working.",
  );
}

/** Refuse to continue unless this database and the identity file agree; record the identity on first start. */
export async function enforceInstanceIdentityPin(options: {
  readonly dataDir: string;
  readonly identity: () => InstanceIdentity;
  readonly acceptReplacing?: string | undefined;
  readonly warn?: (message: string) => void;
}): Promise<void> {
  const { dataDir, identity } = options;
  const pinned = await readInstanceIdentityPin();
  const accepted = pinned !== null && options.acceptReplacing === pinned;
  if (pinned !== null && !accepted && !fs.existsSync(path.join(dataDir, INSTANCE_IDENTITY_FILE))) {
    // Do not make a new identity here: the folder may be the wrong one, and a new file would hide that.
    throw refusal(`This database was started with server identity ${pinned}, but ${INSTANCE_IDENTITY_FILE} is missing.`, pinned, dataDir);
  }
  const { fingerprint } = identity();
  if (pinned === fingerprint) return;
  if (pinned === null) {
    if (await writeInstanceIdentityPin(fingerprint, null)) return;
    // Another process pinned first. It wins; this one must agree with it.
    const winner = await readInstanceIdentityPin();
    if (winner === fingerprint) return;
    throw refusal(
      `This database was just started with server identity ${winner ?? "(unknown)"}, but this server has ${fingerprint}.`,
      winner ?? "",
      dataDir,
    );
  }
  if (accepted && (await writeInstanceIdentityPin(fingerprint, pinned))) {
    options.warn?.(`server identity changed from ${pinned} to ${fingerprint} (${ACCEPT_NEW_IDENTITY_ENV}); unset it now`);
    return;
  }
  throw refusal(`This database was started with server identity ${pinned}, but ${INSTANCE_IDENTITY_FILE} holds ${fingerprint}.`, pinned, dataDir);
}
