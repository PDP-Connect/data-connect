// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Who can see what on a shared server. With `admin` (the person who invited you, as an invite page knows
 * them) it says it of that person by name; without, it says it of "the people who manage this server".
 */
export function HouseholdPrivacy({ admin }: { admin?: string }) {
  return (
    <section className="rr-g-prose">
      <h2>Who can see your data</h2>
      {admin ? (
        <>
          <p>{admin} can’t see your data, your apps or your activity in DataConnect.</p>
          <p>
            {admin} can see your name, how you sign in and how much space you use, and can pause or remove you.
          </p>
          <p>{admin} runs the server this is stored on.</p>
          <details className="rr-g-stack">
            <summary>What that means</summary>
            <div className="rr-g-stack">
              <p>Someone who controls the server, or the sign-in service you use to get in, could get at what is stored here.</p>
              <p>DataConnect gives {admin} no page for reading your data.</p>
              <p>
                {admin} keeps the server backup key. It can unlock the saved sign-ins for everyone’s sources here and a
                copy of the whole database.
              </p>
            </div>
          </details>
        </>
      ) : (
        <>
          <p>On a shared server, each person sees only their own data, apps and activity in DataConnect.</p>
          <p>
            The people who manage this server can see your name, how you sign in and how much space you use.
            They can see your role and access status, and can pause or remove access.
          </p>
          <details className="rr-g-stack">
            <summary>What that means</summary>
            <p>Someone who controls the server could get at what it stores.</p>
            <p>
              The server backup key can unlock everyone’s saved sign-ins for their data sources.
              A backup kit can also include the key that opens a copy of an encrypted database file.
            </p>
          </details>
        </>
      )}
    </section>
  );
}
