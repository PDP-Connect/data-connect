// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Row } from "../components/row.tsx";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { assistantNeedsAddressKind, assistants } from "./assistants.ts";
export function AssistantRows({ sameComputer = false }: { sameComputer?: boolean } = {}) {
  return (
    <>
      {assistants.map((app) => (
        <Row
          key={app.id}
          href={`/connect?app=${app.id}`}
          name={app.name}
          second={sameComputer && !assistantNeedsAddressKind(app.id, "this-computer") ? "Works with this address" : undefined}
          mark={<ConnectorMark connectorId={app.icon} name={app.name} />}
          prefetch={false}
        />
      ))}
    </>
  );
}
