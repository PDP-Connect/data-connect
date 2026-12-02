// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Text } from "@pdpp/brand-react";
export function ServerRemoteAccess({ address }: { address: string | null }) {
  return <Text as="p">{address ? <>DataConnect is reached at <span className="break-all">{address}</span>. Remote access is set by whoever runs this server.</> : "Remote access is set by whoever runs this server, not from this page."}</Text>;
}
