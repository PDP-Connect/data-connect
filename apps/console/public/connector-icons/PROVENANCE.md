# Connector icon provenance

The console bundle uses the manifest-declared SVG files from
[PDP-Connect/data-connectors](https://github.com/PDP-Connect/data-connectors)
revision `23aee3aaeafad3a804d504e8614763f7845add60`. Their connector keys, canonical IDs, source paths, and SVG markup are recorded in the generated
`sanitized-assets.json` bundle in the shared brand library. The bundle is checked
with the console SVG allowlist before it reaches the shared icon renderer.

The icon revision is a descendant of the connector revision pinned for Collection
Profile 0.2.0 (`a87edcdc099284e8582d24a60c9630474bd2af8b`). These are independent pins:
this snapshot selects SVG assets and does not change the spec's connector pin.

The Console never guesses a brand from a connector key. When no declared or
bundled mark is available, it shows a monogram.

See [NOTICE](./NOTICE) for attribution and trademark terms.
