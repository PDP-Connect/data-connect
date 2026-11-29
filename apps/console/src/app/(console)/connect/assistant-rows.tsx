// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Row } from "../components/row.tsx";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { assistants } from "./assistants.ts";
export function AssistantRows() {
  return (
    <>
      {assistants.map((app) => (
        <Row
          key={app.id}
          href={`/connect?app=${app.id}`}
          name={app.name}
          mark={<ConnectorMark connectorId={app.icon} name={app.name} />}
          prefetch={false}
        />
      ))}
    </>
  );
}
