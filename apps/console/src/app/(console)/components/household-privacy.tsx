// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { adminName } from "pdpp-reference-implementation/forgot-password-words";
import type { ReactNode } from "react";

/**
 * Who can see what on a shared server. The promise and its exception sit together in the open text;
 * the caller adds the fold that holds the technical detail (`HouseholdDetail`), because each page folds
 * it its own way. With `admin` (the person who invited you, as an invite page knows them) it says it of that
 * person by name; without, of "the person who runs this server".
 *
 * The backup-key sentence names its condition. A server's recovery kit holds nothing when no credential
 * key is set up (no kit can be exported), nothing for now when one is set up but cannot be read, the key that unlocks saved source sign-ins when one can, and
 * the database key as well only when the server stores data in SQLite with an encryption key set
 * (server/routes/owner-recovery-kit.ts). An invitee's page knows which (`kit`, from the invite preview)
 * and says only that; owner pages keep the technical wording about encrypted SQLite.
 */
export type KitScope = "none" | "unreadable" | "saved-sign-ins" | "saved-sign-ins-and-data";

export function HouseholdPrivacy({ admin, children }: { admin?: string; children?: ReactNode }) {
  return (
    <section className="rr-g-prose">
      <h2>Who can see your data</h2>
      {admin ? (
        <>
          <p>
            DataConnect doesn’t show {admin} your data, your apps or your activity. {admin} runs this server, so {admin}{" "}
            could still get at what is stored on it, outside DataConnect.
          </p>
          <p>{admin} can see your name, how you sign in and how much space you use, and can pause or remove you.</p>
        </>
      ) : (
        <>
          <p>
            DataConnect doesn’t show the person who runs this server your data, your apps or your activity. The person who
            runs this server could still get at what is stored on it, outside DataConnect.
          </p>
          <p>
            {adminName(null, true)} can see your name, how you sign in and how much space you use. They can see your role and
            access status, and can pause or remove access.
          </p>
        </>
      )}
      {children}
    </section>
  );
}

/** What the fold under `HouseholdPrivacy` holds. */
export function HouseholdDetail({ admin, kit = "saved-sign-ins" }: { admin?: string; kit?: KitScope }) {
  return (
    <div className="rr-g-stack">
      <p>
        {admin
          ? "The sign-in service you use to get in could also get at what is stored here."
          : "Someone who controls the server, or the sign-in service you use to get in, could get at what is stored here."}
      </p>
      {admin ? (
        <>
          {kit === "none" ? (
            <p>This server has no backup key that unlocks saved sign-ins.</p>
          ) : kit === "unreadable" ? (
            <p>No backup key is available from this server right now.</p>
          ) : (
            <p>
              {admin} keeps the server’s backup key. It can unlock the sign-ins saved for everyone’s data sources here.
              {kit === "saved-sign-ins-and-data" ? " It can also open a copy of everything stored here." : null}
            </p>
          )}
        </>
      ) : (
        <p>
          The server backup key can unlock everyone’s saved sign-ins for their data sources. On encrypted SQLite, the
          recovery code can also restore the database key.
        </p>
      )}
    </div>
  );
}
