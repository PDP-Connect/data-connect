// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// GENERATED FILE — do not hand-edit. Produced by
// scripts/pin-collection-profiles.ts from the signed connector catalog. Each
// entry was fetched and Sigstore-verified when it was pinned. Regenerate with
// `npm run pin:collection-profiles`; the reference server's copy under
// reference-implementation/server/local-collector-profiles/ changes with it.

import type { CollectionProfilePin } from "../managed/collection-profiles.ts";

/** The Collection Profile releases this collector installs, in definition order. */
export const COLLECTION_PROFILE_PINS: readonly CollectionProfilePin[] = Object.freeze([
  {
    "connectorId": "claude-code",
    "connectorKey": "claude-code",
    "version": "0.3.62",
    "digest": "sha256:16604175fdebc465d2791cf2ccc93dc434250e8d6d4298cb9861acfad68e38de",
    "profileSha256": "sha256:dba38d42285eb415e7ad0d3a276412b2b223bfc4cae0a0873a9ddb04c4b82634",
    "entrypointSha256": "sha256:c9322b8b883e56d8f59ee2f9add69ef72007bba0d395a6e2adc0db35f544b729"
  },
  {
    "connectorId": "codex",
    "connectorKey": "codex",
    "version": "0.3.48",
    "digest": "sha256:59442d5519fd05586cd8a6293a221ff8cda30ecd4d0415842fb6b87757b3809c",
    "profileSha256": "sha256:a9826245402be31d4c81b1c760a7c69781d56e93b2fb9a25155728cab5dc0388",
    "entrypointSha256": "sha256:6ab4d426acff5c05541586bafdbad9bf76c96fc28ad8cb4df45e5ed9be36db66"
  },
  {
    "connectorId": "google-takeout",
    "connectorKey": "google-takeout",
    "version": "0.1.48",
    "digest": "sha256:cb6dcc08715b945a9eff79b4c4a0565bee54259899a8d8cd91b927080916e3a8",
    "profileSha256": "sha256:9a3bb3990531d0b290cdaa1f7cd22ec07741810796afe5040e120883959b855d",
    "entrypointSha256": "sha256:bc592962cd083486edc15b5b97bb7a5009717b27f6993426daf8f160974bf436"
  },
  {
    "connectorId": "imessage",
    "connectorKey": "imessage",
    "version": "0.1.43",
    "digest": "sha256:7046f9261c8ee99d015d2e06c0751eec51324b8e5d7886eb29a5885732dd2eca",
    "profileSha256": "sha256:8c45914c61705d9830d916424ccc39237a7cc42f3341a850d802586aecc8de8a",
    "entrypointSha256": "sha256:470fbe92aa2bbe9a82e85ecd0130f1476f6284c01946c1702b09b69c27e402a5"
  },
  {
    "connectorId": "apple-photos",
    "connectorKey": "apple-photos",
    "version": "0.1.46",
    "digest": "sha256:edf2a2b0b611279432ff3004de622dd2987436f081d923a4abbf7a0006bf3ada",
    "profileSha256": "sha256:d383c1ad3bccb54811febcf754f88567faa35097f60b2e7ee2095de6ecad353a",
    "entrypointSha256": "sha256:5d09d60759bcc7b8dee800d0a05bce80dc51e80695399422c2b9dfe7b1a363a4"
  },
]);
