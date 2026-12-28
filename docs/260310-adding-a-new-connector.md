# Adding a New Connector

Which of the two do you do?

- **You only list a data app.** Follow `ecosystem/submit-data-app.md`. You need nothing from this page.
- **You ship a new connector in DataConnect itself.** Use the checklist below.

## Checklist

1. Add the connector in `PDP-Connect/data-connectors`: its program and its manifest, with the names a person
   sees and its icon.
2. Publish it through the release pipeline of that repository, so that it appears in the signed
   `connector-index.json`. DataConnect reads the available connectors from that index, not from app submissions.
3. If it reads files on a person's own computer through the local collector, it also needs a place in this
   repository: see `packages/local-collector/docs/local-collector.md`.

## Icon

DataConnect shows the icon in the connector's own manifest. Without one it uses a bundled icon
(`apps/console/public/connector-icons`), and without that the first letter of the name. It never asks another
website for a logo.

## Local verification

The server inside DataConnect installs connectors from the signed index. The
repository keeps no copy of them. Start the app with `pnpm run tauri:dev`, add
the source, and start a sync.
