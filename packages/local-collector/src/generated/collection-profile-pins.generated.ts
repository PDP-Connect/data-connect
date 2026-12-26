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
    "version": "0.3.54",
    "digest": "sha256:f971c53c40d74f84a8b543716c42d32edd32cfc4dce88d6cb6e1e3aaeca60b7e",
    "profileSha256": "sha256:6db862c08e81a00af4eb30fae8e1abfa5b07391ccc8b82916f10ce326ddd555e",
    "entrypointSha256": "sha256:aefefe599c8b5681b94f6ca7918c7e5d1fc408a79b1f0978b9dd78fd4f89340f"
  },
  {
    "connectorId": "codex",
    "connectorKey": "codex",
    "version": "0.3.41",
    "digest": "sha256:0b03eef4d64a5854fde2d819f0ce31e991d30de12921a5a27275006ca83acd5c",
    "profileSha256": "sha256:0a45405c01387b7572f46fe774ad06d17daf2911116aecb1a8143ef090d8aa79",
    "entrypointSha256": "sha256:22980d9eadda68b4c8142a05a6340f8f008e5e1ea0f0fbb330dffbd3fb059b4b"
  },
  {
    "connectorId": "google-takeout",
    "connectorKey": "google-takeout",
    "version": "0.1.44",
    "digest": "sha256:0ca6441885eab11df04886996158ade7d670fd392a0f9623f6c0d801307222de",
    "profileSha256": "sha256:8b9ac1384ce3060aeee95b709305660e87c3b5d95750eb2bac29d505000fd793",
    "entrypointSha256": "sha256:ba335018179b2698dabe5b074952796402e0a75b322a240b38cddf622d4c4ad7"
  },
  {
    "connectorId": "imessage",
    "connectorKey": "imessage",
    "version": "0.1.41",
    "digest": "sha256:5428be57280a01e509f6594ebb0b65ca9fdfd0d29e94047c3921571c622b4ac0",
    "profileSha256": "sha256:17ff385b59f65fc018630d6ea01bbfd0108ed188e210c1c5bb7d25d5fabf85cc",
    "entrypointSha256": "sha256:5c8f32437748c3b1af71298bd3dfcb6cfbf061bd9b20396c5c33f0c6182a8358"
  },
  {
    "connectorId": "apple-photos",
    "connectorKey": "apple-photos",
    "version": "0.1.43",
    "digest": "sha256:1521b81bed8ee44d5f22f8923b7d21de735d36cf3d6d78b2e0eac836345e2c69",
    "profileSha256": "sha256:a9c91171ebbd6894367833f4395945c25702e50a6df0e412ffc6900f257f2e3f",
    "entrypointSha256": "sha256:36f6b64d5a0e29ba1d8edc071ed7e2e16b2e42fe0b70d19d0d86484657fffa58"
  },
]);
