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
    "version": "0.3.61",
    "digest": "sha256:68a6223e689ef37cf7620965d795f9174ce8989142b4931822e73d3d3a29b307",
    "profileSha256": "sha256:5381470488e2cfcb7d447cb06a85c8c0c0747dfb89011bbe981dee0df0875424",
    "entrypointSha256": "sha256:1f57a1140d71be56cc4260754bd8b865c0657bb2edf200811f1191a933c22a70"
  },
  {
    "connectorId": "codex",
    "connectorKey": "codex",
    "version": "0.3.47",
    "digest": "sha256:9bd21f08ecfba131cd61e72245e42d0e84d4b2e87133d99b5b44e9448a44e961",
    "profileSha256": "sha256:fcf10ac7c646ba90a284ed59c8eb35cabec81578dc1bbcdec7be6238ae564a37",
    "entrypointSha256": "sha256:7f85713bd3f36090c5ebed1697fd0ff11990a78fae2b76f6955ab679b42ad26a"
  },
  {
    "connectorId": "google-takeout",
    "connectorKey": "google-takeout",
    "version": "0.1.46",
    "digest": "sha256:c8c3dbb6a97211ce087080365c62134e6cba06e503875a98a7077721093e9103",
    "profileSha256": "sha256:8f1aef9513dfd5fde1039f62b0cde05120be5221b640ffcccf006a6f6a51cff4",
    "entrypointSha256": "sha256:4e034023b229d2f643ef17c20de34a959b04be472de40ed69b3182d67cba0668"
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
    "version": "0.1.45",
    "digest": "sha256:36002e95c81b732157d3a392962c7eb31c5d0e659b0355e3c70bafb73b8e2cbc",
    "profileSha256": "sha256:d3bb86ffecb70c8a92a029bb3d935f09d32e00d986b9af928585ee1ebae49032",
    "entrypointSha256": "sha256:71f4c14831cf70f9424e26110dc7ea623508753c3e1ae9b21ce588aedcc4706e"
  },
]);
