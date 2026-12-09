# Connector icon provenance

The console bundle uses the manifest-declared SVG files from
[PDP-Connect/data-connectors](https://github.com/PDP-Connect/data-connectors)
revision `23aee3aaeafad3a804d504e8614763f7845add60`. Their connector keys, canonical IDs, source paths, and SVG markup are recorded in the generated
`sanitized-assets.json` bundle under the console library. The bundle is checked
with the console SVG allowlist before it reaches the shared icon renderer.

The icon revision is a descendant of the connector revision pinned for Collection
Profile 0.2.0 (`a87edcdc099284e8582d24a60c9630474bd2af8b`). These are independent pins:
this snapshot selects SVG assets and does not change the spec's connector pin.

The fallback key-to-slug allowlist was checked against `simple-icons@16.38.1`,
the Console's lockfile version. This package is independent of both repository pins.

See [NOTICE](./NOTICE) for attribution and trademark terms.
