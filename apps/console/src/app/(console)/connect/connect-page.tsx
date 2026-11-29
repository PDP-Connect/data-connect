// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link";
import { TaskPage } from "../components/page-kinds.tsx";
import { Row, RowGroup } from "../components/row.tsx";
import { Steps, type SetupStep } from "../components/steps.tsx";
import { CopyField } from "../components/copy-field.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { buttonClass } from "../components/button.tsx";
import { appPlaceLine } from "../grants/app-access-words.ts";
import type { AppAccess } from "../grants/app-access.ts";
import type { ReactNode } from "react";
import { claudeCodeCommand } from "./assistant-instructions.ts";
import { AssistantRows } from "./assistant-rows.tsx";
import { assistantNeedsAddress, selectedAssistant } from "./assistants.ts";
import { mcpEndpoint } from "./remote-access.ts";
import { questionsForKinds } from "./questions.ts";
import { QuestionRow } from "./question-row.tsx";

const TRAIL = [
  { href: "/grants", label: "Apps" },
  { href: "/connect", label: "Connect an app" },
];
const primaryActionClass = buttonClass({ tone: "filled", size: "large" });
export function ConnectView({
  origin,
  apps,
  appId,
  heldKinds = [],
  moreApprovals = 0,
  readFailed = false,
  remoteAccess,
}: {
  origin: string;
  apps: AppAccess[];
  appId?: string;
  heldKinds?: string[];
  moreApprovals?: number;
  readFailed?: boolean;
  remoteAccess?: ReactNode;
}) {
  const assistant = selectedAssistant(appId);
  if (!assistant)
    return (
      <TaskPage
        title="Connect an app"
        trail={TRAIL}
        intro="Choose the assistant you use. It reads only what you allow."
      >
        <RowGroup label="Your assistant">
          <AssistantRows />
        </RowGroup>
      </TaskPage>
    );
  // Names are display metadata supplied by the client, not proof of identity. Exact names only; never guess from a hostname.
  const matching = apps.filter((app) => app.name.toLowerCase() === assistant.name.toLowerCase());
  const connectedApps = matching.filter((app) => app.state === "reading");
  const connected = connectedApps[0];
  const pending = matching.filter((app) => app.state === "waiting" && app.pendingId);
  const pendingRows = (
    <>
      {pending.map((app) => (
        <div key={app.pendingId}>
          <p className="rr-g-second">Asked from {app.place || "no address given"}{app.verified ? "" : " · not verified"}</p>
          <Link className={primaryActionClass} href={`/grants/approvals/${encodeURIComponent(app.pendingId!)}`}>Review the request</Link>
        </div>
      ))}
      {moreApprovals > 0 ? <Row name={`${moreApprovals} more requests`} href="/grants" /> : null}
    </>
  );
  if (connected) {
    const questions = questionsForKinds(heldKinds);
    return (
      <TaskPage
        title={`${assistant.name} is connected`}
        trail={TRAIL}
        intro={`It can read ${connected.sources.join(", ") || "the data you allowed"}.`}
        submit={
          <Link className={primaryActionClass} href="/">
            Done
          </Link>
        }
      >
        {questions.length ? (
          <RowGroup label="Ask it something only your data can answer">
            {questions.map((row) => (
              <QuestionRow key={row.kind} question={row.question} />
            ))}
          </RowGroup>
        ) : null}
        <RowGroup label={assistant.name}>
          {connectedApps.map((app) => (
            <Row
              key={app.hrefId}
              name="What it can read"
              second={[connectedApps.length > 1 ? appPlaceLine(app) : "", app.sources.join(", ")].filter(Boolean).join(" · ")}
              href={`/grants/${encodeURIComponent(app.hrefId)}`}
            />
          ))}
          {assistant.url ? <Row name={`Open ${assistant.name}`} href={assistant.url} external /> : null}
        </RowGroup>
        {pendingRows}
      </TaskPage>
    );
  }
  const blocked = !pending.length && assistantNeedsAddress(assistant.id, origin);
  const steps: SetupStep[] = [];
  if (blocked)
    steps.push({
      title: `Get an address ${assistant.name} can reach`,
      state: "current",
      content: (
        <>
          <p className="rr-g-second">
            An address does not open your data. An app still has to ask, and you still have to allow it.
          </p>
          {remoteAccess}
          <Row name="Other ways" href="/settings/remote-access" />
        </>
      ),
    });
  steps.push({
    title: `Add DataConnect in ${assistant.name}`,
    state: pending.length ? "done" : blocked ? "later" : "current",
    content: blocked || pending.length ? undefined : (
      <>
        <ol className="rr-g-steps">
          {assistant.steps.map((step) => (
            <li key={step}>{step.replace("address above", "address below")}</li>
          ))}
        </ol>
        <CopyField value={mcpEndpoint(origin)} label="Server address" />
        {assistant.id === "claude-code" ? <CopyField value={claudeCodeCommand(origin)} label="Command" /> : null}
        {assistant.url ? <Row name={`Open ${assistant.name}`} href={assistant.url} external /> : null}
        {assistant.help ? <Row name={`${assistant.name} help`} href={assistant.help} external /> : null}
      </>
    ),
  });
  steps.push({
    title: `Choose what ${assistant.name} may read`,
    state: pending.length ? "current" : blocked ? "later" : "waiting",
    content: blocked ? undefined : (
      <>
        {readFailed ? (
          <StateMark tone="attention">Requests could not be checked. Trying again.</StateMark>
        ) : pending.length ? (
          pendingRows
        ) : (
          <StateMark tone="accent">Waiting for {assistant.name} to ask</StateMark>
        )}
        {!pending.length ? <p className="rr-g-second">This page updates when {assistant.name} asks.</p> : null}
      </>
    ),
  });
  return (
    <TaskPage title={`Connect ${assistant.name}`} trail={TRAIL} technical="/connect/technical">
      <Steps steps={steps} />
    </TaskPage>
  );
}
