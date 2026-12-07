// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

<<<<<<< HEAD
/**
 * Who can see what on a shared server. The promise and its exception sit together in the open text;
 * the fold holds only the technical detail. With `admin` (the person who invited you, as an invite
 * page knows them) it says it of that person by name; without, of "the person who runs this server".
 *
 * The backup-key sentence names its condition. A server's recovery kit holds nothing when no credential
 * key is set up (no kit can be exported), nothing for now when one is set up but cannot be read, the key that unlocks saved source sign-ins when one can, and
 * the database key as well only when the server stores data in SQLite with an encryption key set
 * (server/routes/owner-recovery-kit.ts). An invitee's page knows which (`kit`, from the invite preview)
 * and says only that; owner pages keep the technical wording about encrypted SQLite.
 */
export type KitScope = "none" | "unreadable" | "saved-sign-ins" | "saved-sign-ins-and-data";

export function HouseholdPrivacy({ admin, kit = "saved-sign-ins" }: { admin?: string; kit?: KitScope }) {
  return (
    <section className="rr-g-prose">
      <h2>Who can see your data</h2>
      {admin ? (
        <>
          <p>
            {admin} can’t see your data, your apps or your activity in DataConnect. {admin} runs this server, so they may
            be able to get at what it stores.
          </p>
          <p>{admin} can see your name, how you sign in and how much space you use, and can pause or remove you.</p>
        </>
      ) : (
        <>
          <p>
            No one can see your data through their DataConnect account. The person who runs this server may be able to get at
            what it stores.
          </p>
          <p>
            The people who manage this server can see your name, how you sign in and how much space you use. They can see your
            role and access status, and can pause or remove access.
          </p>
        </>
      )}
      <details className="rr-g-stack">
        <summary>What that means</summary>
        <div className="rr-g-stack">
          <p>Someone who controls the server, or the sign-in service you use to get in, could get at what is stored here.</p>
          {admin ? (
            <>
              <p>DataConnect gives {admin} no page for reading your data.</p>
              {kit === "none" ? (
                <p>This server has no backup key that unlocks saved sign-ins.</p>
              ) : kit === "unreadable" ? (
                <p>No backup key is available from this server right now.</p>
              ) : (
                <p>
                  {admin} keeps the server backup key. It can unlock the saved sign-ins for everyone’s sources here.
                  {kit === "saved-sign-ins-and-data" ? " It can also open a copy of everything stored here." : null}
                </p>
              )}
            </>
          ) : (
            <p>
              The server backup key can unlock everyone’s saved sign-ins for their data sources. On encrypted SQLite, the
              recovery kit can also include the database key.
            </p>
          )}
        </div>
      </details>
=======
import type { ReactNode } from "react";

/**
 * What a shared server's people can see. The caller adds what comes after it: Privacy folds the
 * technical part, and the invitation, which has no fold, says the one thing that matters in a line.
 */
export function HouseholdPrivacy({ children }: { children?: ReactNode }) {
  return (
    <section className="rr-g-prose">
      <h2>Who can see your data</h2>
      <p>On a shared server, each person sees only their own data, apps and activity in DataConnect.</p>
      <p>
        The people who manage this server can see your name, how you sign in and how much space you use.
        They can see your role and access status, and can pause or remove access.
      </p>
      {children}
>>>>>>> 8663d4fe163beae88caba4566aa4ca3a5ef704c0
    </section>
  );
}
