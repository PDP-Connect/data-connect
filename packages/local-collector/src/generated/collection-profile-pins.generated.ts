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
    "version": "0.3.48",
    "digest": "sha256:a95270fc66ca2983512e98ef888f467dcf72329c17aed27b18b268d4c5863962",
    "profileSha256": "sha256:f659bb325b6a8c36c8934ef97a353b601bd202a3482060c60b5b5fcbe456730d",
    "entrypointSha256": "sha256:37aaa09676b5abb468a59b4be5db0bee56913850b7b3e0ed1261866c8c214b79"
  },
  {
    "connectorId": "codex",
    "connectorKey": "codex",
    "version": "0.3.35",
    "digest": "sha256:ced7a9001db1c2085a823017b7afc77b627eb7a893c61e4eaa3cca615b7ba65f",
    "profileSha256": "sha256:a0202c7d5e255ac6ece8e2d7a199571559f86426c3ec7eb3bcbb157f6941f75b",
    "entrypointSha256": "sha256:2a53d86ceabd1618222fc257e44c4c6eed1f6ae22ddb716f559e2c869449a3e1"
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
