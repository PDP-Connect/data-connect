// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Who can see what on a shared server. The promise and its exception sit together in the open text;
 * the fold holds only the technical detail. With `admin` (the person who invited you, as an invite
 * page knows them) it says it of that person by name; without, of "the person who runs this server".
 *
 * The backup-key sentence names its condition: the server's recovery kit always holds the key that
 * unlocks saved source sign-ins, and holds the database key only when the server stores data in SQLite
 * with an encryption key set (server/routes/owner-recovery-kit.ts).
 */
export function HouseholdPrivacy({ admin }: { admin?: string }) {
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
          <details className="rr-g-stack">
            <summary>What that means</summary>
            <div className="rr-g-stack">
              <p>Someone who controls the server, or the sign-in service you use to get in, could get at what is stored here.</p>
              <p>DataConnect gives {admin} no page for reading your data.</p>
              <p>
                {admin} keeps the server backup key. It can unlock the saved sign-ins for everyone’s sources here. On
                encrypted SQLite, the recovery kit can also include the database key.
              </p>
            </div>
          </details>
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
          <details className="rr-g-stack">
            <summary>What that means</summary>
            <div className="rr-g-stack">
              <p>Someone who controls the server, or the sign-in service you use to get in, could get at what is stored here.</p>
              <p>
                The server backup key can unlock everyone’s saved sign-ins for their data sources. On encrypted SQLite, the
                recovery kit can also include the database key.
              </p>
            </div>
          </details>
        </>
      )}
    </section>
  );
}
