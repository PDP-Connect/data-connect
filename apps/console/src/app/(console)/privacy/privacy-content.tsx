// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";

const overview = [
  "DataConnect keeps a copy of the records it collects. Where that copy is stored depends on your setup.",
  "Apps can read records covered by the access you approve. Removing an approval stops the app from using it to read more records. It does not delete copies an app already has.",
] as const;

const sections = [
  {
    id: "storage",
    title: "Storage and deletion details",
    paragraphs: [
      "DataConnect stores collected records, source connections, app approvals, and sign-in and access history.",
      "For the built-in desktop server, DataConnect stores the database key in your operating system's secret store when it can. Otherwise it saves the key in a file in its app folder. Browser sign-in profiles and logs are separate from the encrypted records database.",
      "A separate server can use a database file or PostgreSQL, a database service. DataConnect does not set up encryption for that database service's disks or backups. The person running it controls those protections.",
      "Some source sign-in details are encrypted with a server key before storage. The server uses that key when it needs those details.",
      "A tool holding your owner access token can read records as you, without app-specific approvals. Keep it private.",
      "Disconnecting a source stops future collection; records already collected remain. A successful delete removes collected records and the schedule for that data source, but keeps activity and run history. DataConnect won't delete a source while a sync is running.",
      "After deleting the records, DataConnect tries to clear the saved browser sign-in. If the app stops first, that sign-in can remain.",
      "The recovery kit restores keys. It does not contain a backup of your records.",
    ],
  },
  {
    id: "network",
    title: "Network requests and optional reports",
    paragraphs: [
      "Collecting records connects to the services you choose. Collection software and the web pages it opens can also contact other services.",
      "DataConnect can fetch an app's description and approved logo from the app's website when it asks for access. Those requests do not send your collected records.",
      "Webhooks notify other apps about events by sending information to the app's address. Browser notifications send encrypted notices through your browser's notification service. A notice can include a source name and a link to a sync.",
      "Downloading collection software contacts GitHub's package service. Downloading a browser for collection contacts the browser download service.",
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
              PostgreSQL disk and backup encryption are managed separately.
            </p>
          </>
        )}
      </section>
      <section className="rr-g-prose" id="remote-access">
        <h2>Access from other devices</h2>
        <p>
          If you enable remote access through a service, that service carries requests to your server. Some services can
          read those requests, including the records returned.
        </p>
        <p>
          <Link className="underline" href="/grants">
            Manage app access
          </Link>
        </p>
        <p>
          <Link className="underline" href="/settings/remote-access">
            Remote access settings
          </Link>
        </p>
      </section>
      {sections.map((section) => (
        <details className="rr-g-prose" id={section.id} key={section.id}>
          <summary>{section.title}</summary>
          {section.paragraphs.map((paragraph) => (
            <p key={paragraph}>{paragraph}</p>
          ))}
        </details>
      ))}
    </>
  );
}
