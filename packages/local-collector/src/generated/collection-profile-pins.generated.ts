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
    "version": "0.3.60",
    "digest": "sha256:7beeb2c4a033f827a7607ecd25abb38a91355bba0b32620b404cfae174103449",
    "profileSha256": "sha256:6dce0789a4a62411eb8779ba962ed53ca75b607d3360c4633da2cef44f85f0c7",
    "entrypointSha256": "sha256:ab6e24a8d93a5b16c666a0619d0da556e11394c094f480494d27f8b28661968d"
  },
  {
    "connectorId": "codex",
    "connectorKey": "codex",
    "version": "0.3.46",
    "digest": "sha256:c483b439c5c9b15ec77df086268da34ed031ed799ca1e9bac79fc96fe2c7f83a",
    "profileSha256": "sha256:83078efc760554b1aaa1f651726c3e0f55afc495645cb6a47c027e97b37c4b43",
    "entrypointSha256": "sha256:5ab55b53d068591f1c6be23eca93978ecfd6a3206a2d37f70f8fc4d5101afac3"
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
