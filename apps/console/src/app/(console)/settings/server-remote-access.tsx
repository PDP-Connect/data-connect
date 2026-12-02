// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { keyStorageSetupGuide } from "../sources/add/connect-copy.ts";
import { Row, RowGroup } from "../components/row.tsx";
import { SERVER_ADDRESS_UNCHECKED } from "../connect/remote-access.ts";
import type { ServerAddress } from "../connect/server-address.ts";
import { Text } from "@pdpp/brand-react";

export function ServerRemoteAccess({ serverAddress }: { serverAddress: ServerAddress }) {
  const loopback = serverAddress.kind === "this-computer";
  return (
    <>
      {serverAddress.kind === "unknown" ? <Text as="p">{SERVER_ADDRESS_UNCHECKED}</Text> : (
        <Text as="p">
          {serverAddress.address
            ? <>DataConnect is reached at <span className="break-all">{serverAddress.address}</span>.{loopback ? " This address works only on this computer." : ""}</>
            : "DataConnect works only on this computer."}
        </Text>
      )}
      {loopback ? (
        <Text as="p">To reach DataConnect from another device, or to connect an assistant that runs on the internet, give this server an address the internet can reach.</Text>
      ) : null}
      {serverAddress.kind === "public" ? null : (
        <RowGroup note={loopback ? "If someone else runs this server, ask them." : undefined}>
          <Row external href={keyStorageSetupGuide} name="Server setup guide" />
        </RowGroup>
      )}
    </>
  );
}
