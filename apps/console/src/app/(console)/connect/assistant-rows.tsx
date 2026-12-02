// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Row } from "../components/row.tsx";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { assistantNeedsAddress, assistants } from "./assistants.ts";
export function AssistantRows({ localOrigin }: { localOrigin?: string } = {}) {
  return (
    <>
      {assistants.map((app) => (
        <Row
          key={app.id}
          href={`/connect?app=${app.id}`}
          name={app.name}
          second={localOrigin && !assistantNeedsAddress(app.id, localOrigin) ? "Works with this address" : undefined}
          mark={<ConnectorMark connectorId={app.icon} name={app.name} />}
          prefetch={false}
        />
      ))}
    </>
  );
}
