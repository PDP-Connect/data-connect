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
    "version": "0.3.43",
    "digest": "sha256:fe57e286b193aa13abf817e9173f55eca83ba22d98a618ddf4c57a51722ae712",
    "profileSha256": "sha256:89903e0d9afbf72015004c447ab8d917339987ce665984092c71deba15ebb556",
    "entrypointSha256": "sha256:3cf93b6a99ad59a996521e0f0256a4345d2a9e2e809bf21439ef41a6de1ab56c"
  },
  {
    "connectorId": "codex",
    "connectorKey": "codex",
    "version": "0.3.28",
    "digest": "sha256:41e5317edef56698dc58795cee70fb1ae90d96ffbcac1ee049f8a284e8f5d2a9",
    "profileSha256": "sha256:6f4499c1cd9aa860a5ead7fd06bfefbb563caba9c96c836cb15030136ad54ffa",
    "entrypointSha256": "sha256:bd828677f83c8b3853b4bc7d4e39ab1cb7e7807b981cd34186e0accddd08f207"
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
