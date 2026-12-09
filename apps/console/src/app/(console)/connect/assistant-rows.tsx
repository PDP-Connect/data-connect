// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Row } from "../components/row.tsx";
import { ConnectorIcon } from "@pdpp/brand-react";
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
          mark={<ConnectorIcon icon={app.icon} name={app.icon ? app.name : Array.from(app.name.trim())[0] ?? "?"} />}
          prefetch={false}
        />
      ))}
    </>
  );
}
