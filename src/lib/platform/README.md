# Generated platform registry

The connector install tooling generates `registry.generated.ts` from the
connector manifests pinned in [connectors/lock.json](../../../connectors/lock.json)
and the local overrides in `registry.overlay.json`. The generated file uses
the entry type declared in `registry.ts`.

Run `npm run connectors:resolve` to resolve the pinned connectors, then run
`npm run platform-registry:generate` to refresh the registry.
`npm run generated-artifacts:check` checks the generated file for drift.
