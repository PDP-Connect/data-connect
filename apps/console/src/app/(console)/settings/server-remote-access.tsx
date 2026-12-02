// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { keyStorageSetupGuide } from "../sources/add/connect-copy.ts";
import { Row, RowGroup } from "../components/row.tsx";
import { Text } from "@pdpp/brand-react";
export function ServerRemoteAccess({ address }: { address: string | null }) {
  if (address) return <Text as="p">DataConnect is reached at <span className="break-all">{address}</span>. Remote access is set by whoever runs this server.</Text>;
  return <RowGroup note="Remote access is set by whoever runs this server."><Row external href={keyStorageSetupGuide} name="Server setup guide" /></RowGroup>;
}
