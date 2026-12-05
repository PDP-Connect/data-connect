// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export function HouseholdPrivacy() {
  return (
    <section className="rr-g-prose">
      <h2>Who can see your data</h2>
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
    </section>
  );
}
