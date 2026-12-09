// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Row } from "../components/row.tsx";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { assistants } from "./assistants.ts";
export function AssistantRows({ sameComputer = false }: { sameComputer?: boolean } = {}) {
  return (
    <>
      {assistants.map((app) => (
        <Row
          key={app.id}
          href={`/connect-an-app?app=${app.id}`}
          name={app.name}
          second={sameComputer && app.runsOn === "this-computer" ? "Works with this address" : undefined}
          mark={<ConnectorMark connectorId={app.id} icon={app.icon} name={app.name} />}
          prefetch={false}
        />
      ))}
    </>
  );
}
