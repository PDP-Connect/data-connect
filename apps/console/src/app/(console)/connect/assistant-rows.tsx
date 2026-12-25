// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Row } from "../components/row.tsx";
import { ConnectorMark } from "../components/connector-mark.tsx";
import { offeredAssistants } from "./assistant-instructions.ts";
import { CLAUDE_ON_THE_INTERNET, IF_IT_RUNS_ON_THIS_COMPUTER, ON_THE_WEB, ON_THIS_COMPUTER, RUNS_ON_THIS_COMPUTER } from "./remote-access.ts";
const SAME_COMPUTER_LINE = { "this-computer": RUNS_ON_THIS_COMPUTER, unknown: IF_IT_RUNS_ON_THIS_COMPUTER } as const;

/** `openedHere`: an app on this computer can be added with a file. */
export function AssistantRows({ sameComputer = false, openedHere = false }: { sameComputer?: boolean; openedHere?: boolean } = {}) {
  const secondLine = (app: ReturnType<typeof offeredAssistants>[number]) => {
    if (app.addsWithFile) return ON_THIS_COMPUTER;
    // Next to the desktop app, what a person has to tell apart is where each one is used.
    if (app.id === "claude" && openedHere) return CLAUDE_ON_THE_INTERNET;
    if (app.runsOn === "internet") return ON_THE_WEB;
    return sameComputer ? SAME_COMPUTER_LINE[app.runsOn] : undefined;
  };
  return (
    <>
      {offeredAssistants(openedHere).map((app) => (
        <Row
          key={app.id}
          href={`/connect-an-app?app=${app.id}`}
          name={app.name}
          second={secondLine(app)}
          mark={<ConnectorMark connectorId={app.id} icon={app.icon} name={app.name} />}
          prefetch={false}
        />
      ))}
    </>
  );
}
