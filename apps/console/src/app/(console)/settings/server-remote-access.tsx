// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { keyStorageSetupGuide } from "../sources/add/connect-copy.ts";
import { Row, RowGroup } from "../components/row.tsx";
import { addressReach } from "../connect/remote-access.ts";
import { Text } from "@pdpp/brand-react";
export function ServerRemoteAccess({ address }: { address: string | null }) {
  const reach = addressReach(address ?? "").kind;
  const loopback = reach === "this-computer";
  return (
    <>
      {reach === "unusable" ? null : (
        <Text as="p">
          DataConnect is reached at <span className="break-all">{address}</span>.{loopback ? " This address works only on this computer." : ""}
        </Text>
      )}
      {loopback ? (
        <Text as="p">To reach DataConnect from another device, or to connect an assistant that runs on the internet, give this server an address the internet can reach.</Text>
      ) : null}
      {reach === "public" ? null : (
        <RowGroup note="If someone else runs this server, ask them.">
          <Row external href={keyStorageSetupGuide} name="Server setup guide" />
        </RowGroup>
      )}
    </>
  );
}
