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
    "version": "0.3.63",
    "digest": "sha256:d6401259eb870935073f8986cc90e90183fc858a9c2d62053ece91cbea2a0c0e",
    "profileSha256": "sha256:ab3c2b5fc70976e4ae47944a424e73b9ff45a9cd5de8ab6c561920f240bc00d1",
    "entrypointSha256": "sha256:cdb46853455a8e2ed700fdb72cda784f7ab0d4dccaab5b86c81a9718009d895c"
  },
  {
    "connectorId": "codex",
    "connectorKey": "codex",
    "version": "0.3.49",
    "digest": "sha256:35203bbec0de0c0e1b5972a57e9a9bb842609ca163602904dd7b17a96d1c25ca",
    "profileSha256": "sha256:54bc4750fbe9ee9900059e7bebf3bbb18baacdd068d298096c6764273ff3a542",
    "entrypointSha256": "sha256:7705727ca8189a0d145ac656343d8a74e3175f35d63e049608521ce51abd1feb"
  },
  {
    "connectorId": "google-takeout",
    "connectorKey": "google-takeout",
    "version": "0.1.49",
    "digest": "sha256:42f923a2ac4fa0c751a02b1daa81cc229e7513de4ccc6e0188dfc22f75e5ac03",
    "profileSha256": "sha256:f87ad7e57a4f9fe98d6cb725ef118d8d6a0d4675d90b826a242f2517fa1cd70b",
    "entrypointSha256": "sha256:9ea14cc015f367ad2efb6f07139cd624ff458ed88f16d5d0b2d2cc7b54a9eb97"
  },
  {
    "connectorId": "imessage",
    "connectorKey": "imessage",
    "version": "0.1.44",
    "digest": "sha256:4caceaf03e3af906590a0cece569017ade7c5584f1176b0bb7c5af06b43a248f",
    "profileSha256": "sha256:e93f790758fe59df5a0fee331497a7db8061ca4f24913bb8b344c4ef07636d1f",
    "entrypointSha256": "sha256:a47ea723796c15bbaad1cafcf7b80eff8db589434fc3bcd979ded69dfc7f0e21"
  },
  {
    "connectorId": "apple-photos",
    "connectorKey": "apple-photos",
    "version": "0.1.47",
    "digest": "sha256:7e7ab9a3ee332872ce1a8438673a839f81e3d820f44d8d14c6fd01d903936863",
    "profileSha256": "sha256:891c84066c2549993178e3b7279c65f0c71f58372d6a094be706c4ff17f934f6",
    "entrypointSha256": "sha256:202bbdaef93c71868d75a48d7ac0f9e3618e595a3b193b8cdc3f93e00a10f578"
  },
]);
