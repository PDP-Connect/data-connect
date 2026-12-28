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
    "version": "0.3.56",
    "digest": "sha256:33c595902e932c2fb556f31df8e58610dddabe5593735261f82fb5f3defa3b5c",
    "profileSha256": "sha256:af2994edf311775282e9bac13e32fc47590353653b34b484e5c213d4f01dee09",
    "entrypointSha256": "sha256:173458a170d8185a3ab2cb3489f1abe7ff5831292d8d1ae280ae057cd38aee29"
  },
  {
    "connectorId": "codex",
    "connectorKey": "codex",
    "version": "0.3.43",
    "digest": "sha256:8693ce9e054b2a5f1766dc55000364f9ed7fbb23cd2bdf606a6a66aa04af540a",
    "profileSha256": "sha256:63e08d5b7b22d7a4f3016b60ff159debde2ba8caa782c74bba7648d5a920e383",
    "entrypointSha256": "sha256:041da59a87736e3b88ddb657ad5977372a8ba73ce2e8511fc9425820f4230285"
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
