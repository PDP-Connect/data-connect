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
    "version": "0.3.42",
    "digest": "sha256:4aca9abe5d466125169e36d1d8bd1a2cd5c6d5192b572d7a8fdacaf870f9a0f2",
    "profileSha256": "sha256:10fbcfa7aa3017289c47c65caccec4b4124f4cd89d9d8e033bfe70352080abf5",
    "entrypointSha256": "sha256:451e879b7e7a927057ae9bd794c19c97ebf3d42667ca35e59e4b74046e107dd4"
  },
  {
    "connectorId": "codex",
    "connectorKey": "codex",
    "version": "0.3.26",
    "digest": "sha256:c8d64cb29c69ebaccb5508bb7ca04ee78a1e9cfd5aadbead0a20dc102e4ca5d4",
    "profileSha256": "sha256:1b35e10ae848c1102cc78adcbbc4429b929085b2643cba3b98a128dc093cbb54",
    "entrypointSha256": "sha256:cf3929e638ca920bb4edbab726356dce1ff55205de045d64b60945278856a2ac"
  },
  {
    "connectorId": "google-takeout",
    "connectorKey": "google-takeout",
    "version": "0.1.38",
    "digest": "sha256:f1d2f49b2633977216e6a68f0ef8b5a13d489b9a20f8fe99568cd4b8a60b6fa8",
    "profileSha256": "sha256:b3bb5a7ca6df77e2633551ca3be15e32b1a569d4d87263b3e6f80f41f2a8ad88",
    "entrypointSha256": "sha256:3b761954aa71ddac55cb273db89a8af895d0f2747d37f6acf97d145ae09beca0"
  },
  {
    "connectorId": "imessage",
    "connectorKey": "imessage",
    "version": "0.1.36",
    "digest": "sha256:9a47d67ace586f9927c247d771ec263dfd46a31bdaf6b6c276c5c8e7ab7682e8",
    "profileSha256": "sha256:3b063a4de8187942ac8946609e0a592d03036849cfbe4c6a9da95ed74b89d1cb",
    "entrypointSha256": "sha256:9a1758fcb9b2bec16be9d40e7576481fccc6c7e3c8dc9ec9abfc38a90cda53c5"
  },
  {
    "connectorId": "apple-photos",
    "connectorKey": "apple-photos",
    "version": "0.1.39",
    "digest": "sha256:c413071593558ee995ca1101adb1aa469e623480c5a1e12d5fa3d86becdd3d55",
    "profileSha256": "sha256:3e36283371e4dea53dab4e6bd5a7e6764b1fe704f9779bd12248a183dfcca3aa",
    "entrypointSha256": "sha256:7494796476956cca8e94f48634ffb8979b467d9a81f21147eb6cc7076622c2d9"
  },
]);
