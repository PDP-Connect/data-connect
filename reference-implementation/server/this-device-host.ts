// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The rule lives in @pdpp/display so the words that say where an address is ("on this computer") use
// the same answer as every gate; the server and the console keep importing it from here.
export { isThisDeviceHost } from "@pdpp/display"
