// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { HouseholdPrivacy } from "../components/household-privacy.tsx";

const overview = [
  "DataConnect keeps a copy of the records it syncs. Where that copy is stored depends on your setup.",
  "Apps can read records covered by the access you approve. Removing an approval stops the app from using it to read more records. It does not delete copies an app already has.",
] as const;

const sections = [
  {
    id: "storage",
    title: "Storage and deletion",
    paragraphs: [
      "DataConnect stores synced records, source connections, app approvals, and sign-in and access history.",
      "The desktop server uses your computer’s protected storage for the key that unlocks your records when it can. Otherwise it saves the key in its app folder. Saved browser sign-ins and logs are stored separately.",
      "A separate server can use a database file or a database service.",
      "DataConnect encrypts some saved sign-in details. Your server can unlock them when it needs them.",
      "After deleting the records, DataConnect tries to clear the saved browser sign-in. If the app stops first, that sign-in can remain.",
      "The recovery kit restores keys. It does not contain a backup of your records.",
    ],
  },
  {
    id: "network",
    title: "Other services DataConnect contacts",
    paragraphs: [
      "DataConnect can fetch an app's description and approved logo from the app's website when it asks for access. Those requests do not send your synced records.",
      "Webhooks notify other apps about events by sending information to the app's address. Browser notifications send encrypted notices through your browser's notification service. A notice can include a source name and a link to a sync.",
      "Downloading software to sync a data source contacts GitHub's package service. Downloading a browser to sync records contacts the browser download service.",
      "The server downloads models only when the operator enables model downloads.",
    ],
  },
] as const;

export function PrivacyContent({ builtInDesktopServer = false }: { builtInDesktopServer?: boolean }) {
  return (
    <>
      <div className="rr-g-prose" data-testid="privacy-overview">
        {overview.map((line) => (
          <p key={line}>{line}</p>
        ))}
      </div>
      <HouseholdPrivacy>
        <details className="rr-g-stack">
          <summary>What that means</summary>
          <p>Someone who controls the server could get at what it stores.</p>
          <p>
            The server backup key can unlock everyone’s saved sign-ins for their data sources.
            A backup kit can also include the key that opens a copy of an encrypted database file.
          </p>
        </details>
      </HouseholdPrivacy>
      <section className="rr-g-prose" id="shared-devices">
        <h2>Shared devices</h2>
        <p>On a shared phone or tablet, sign out when you’re done. Anyone using a device where you’re signed in can see your data.</p>
        <p>Signing out ends your session in this browser. Close any personal pages when you finish.</p>
      </section>
      <section className="rr-g-prose" id="where">
        <h2>Where your records are stored</h2>
        {builtInDesktopServer ? (
          <p>
            The built-in desktop server stores your records in an encrypted database on the computer that runs it.
            DataConnect can unlock it while it runs.
          </p>
        ) : (
          <>
            <p>
              If you use the built-in desktop server, it stores your records in an encrypted database on the computer
              that runs it. DataConnect can unlock it while it runs.
            </p>
            <p>
              If your server uses its own database, your records are stored in the database configured for your server.
              That database may run on a separate computer. Its protection depends on how it is set up.
              The person running it manages disk and backup encryption for a database service.
            </p>
          </>
        )}
      </section>
      <section className="rr-g-prose" id="deleting-records">
        <h2>Disconnecting and deleting data</h2>
        <p>Disconnecting a data source stops future syncs and keeps the records already saved. Deleting the data source removes its records and schedule and keeps its activity and sync history. Wait for an active sync to finish before deleting.</p>
      </section>
      <section className="rr-g-prose" id="remote-access">
        <h2>Access from other devices</h2>
        <p>
          If you enable remote access through a service, that service carries requests to your server. Some services can
          read those requests, including the records returned.
        </p>
        <p>An app with full access can read your records without asking for separate approval. Keep its sign-in details private.</p>
        <p>
          <Link className="underline" href="/apps">
            Manage app access
          </Link>
        </p>
        <p>
          <Link className="underline" href="/settings/remote-access">
            Remote access settings
          </Link>
        </p>
      </section>
      <section className="rr-g-prose" id="collecting-records">
        <h2>Syncing records</h2>
        <p>DataConnect contacts the services you choose to sync your records. The software and websites it uses can also contact other services.</p>
      </section>
      {sections.map((section) => (
        <section className="rr-g-prose" id={section.id} key={section.id}>
          <h2>{section.title}</h2>
          {section.paragraphs.map((paragraph) => (
            <p key={paragraph}>{paragraph}</p>
          ))}
        </section>
      ))}
    </>
  );
}
