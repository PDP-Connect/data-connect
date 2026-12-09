# Remote access test support

Remote access runs on the relay library's managed route (`forward.start`, `plan`, `settle`, `exposure`). The
library's own suites test its lifecycle: approval, setup steps, proof, recovery after a restart, and cleanup.
DataConnect's tests cover what DataConnect adds around it, in `reference-implementation/test/`:
`reachability-remote-access-route.test.ts` (the gates, the saved way, what other programs are given) and
`reachability-stay-on.test.ts` (the real library with a fixture provider, across restarts).

This folder keeps:

- `disk-floor.mjs`: the free-disk check the e2e harness and the CI lanes run before they start.
- `reference-fixture.mjs`: the reference server for the browser journeys `e2e/harness.mjs --reachability
  reachability.spec.ts` (mode "unknown": a way that asks for approval) and `--reachability-setup
  reachability-setup.spec.ts` (mode "setup": a way that first asks for a value). It builds a `RemoteAccessRoute`
  over the same real-library fixture world `reachability-stay-on.test.ts` uses
  (`reference-implementation/test/fixtures/stay-on-world.ts`): the library's catalog, consent and route engine, with a
  synthetic provider whose network effects are answered in this process. It lists only the attached way, as the
  server row of the real host does, and gives the library a private socket folder inside the data directory because
  the harness sandbox's `/tmp` is not private. It writes `autostart-state.json` and `reachability-browser-plan.json`
  (the mode, the way's name, the fact an update adds, and a loopback control address with its token) for the specs
  in `e2e/`, and serves two token-guarded controls: `POST /relay-status` (make the provider's address answer an
  error) and `POST /change-facts` (restart remote access after an update that changed what the way states).
- `provider-independence.test.mjs`: checks that DataConnect's source and built console name no provider. Run it
  on its own with `node --import tsx --test scripts/reachability/provider-independence.test.mjs`.
