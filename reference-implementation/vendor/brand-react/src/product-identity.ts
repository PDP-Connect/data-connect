// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

export interface ProductIdentity {
  build: string
  description: string
  name: string
  protocolName: "PDPP"
  version: string
}

export const DATACONNECT_PRODUCT_IDENTITY: ProductIdentity = Object.freeze({
  build: "operator console",
  description: "Your personal data and the apps that can use it, in one place you control.",
  name: "DataConnect",
  protocolName: "PDPP",
  version: "0.7.63",
})
