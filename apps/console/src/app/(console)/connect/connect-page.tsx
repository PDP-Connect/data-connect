// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link";
import { TaskPage } from "../components/page-kinds.tsx";
import { Row, RowGroup } from "../components/row.tsx";
import { Steps, type SetupStep } from "../components/steps.tsx";
import { CopyField } from "../components/copy-field.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { Button, buttonClass } from "../components/button.tsx";
import { appAccessLines, appPlaceLine, waitingRequestLine } from "../grants/app-access-words.ts";
import type { AppAccess } from "../grants/app-access.ts";
import type { ReactNode } from "react";
import { approvedFromWait } from "./connect-status.ts";
import { claudeCodeCommand } from "./assistant-instructions.ts";
import { AssistantRows } from "./assistant-rows.tsx";
import { assistantNeedsAddress, selectedAssistant } from "./assistants.ts";
import { mcpEndpoint } from "./remote-access.ts";
import { questionsForKinds } from "./questions.ts";
import { QuestionRow } from "./question-row.tsx";

const primaryActionClass = buttonClass({ tone: "filled", size: "large" });
export function ConnectView({
  origin,
  apps,
  appId,
  heldKinds = [],
  moreApprovals = 0,
  readFailed = false,
  remoteAccess,
  waited = [],
}: {
  origin: string;
  apps: AppAccess[];
  appId?: string;
  heldKinds?: string[];
  moreApprovals?: number;
  readFailed?: boolean;
  remoteAccess?: ReactNode;
  waited?: string[];
}) {
  const assistant = selectedAssistant(appId);
  if (!assistant)
    return (
      <TaskPage
        title="Connect an app"

        intro="Choose the assistant you use. It reads only what you allow."
      >
        <RowGroup label="Your assistant">
          <AssistantRows />
        </RowGroup>
      </TaskPage>
    );
  // The assistant chosen here selects instructions only. A request is shown as what it says it is, never matched to it.
  const approvedApps = approvedFromWait(apps, waited);
  const accessRow = (app: AppAccess) => {
    const place = ["this computer", "no address given", app.name].includes(app.place) ? "" : app.place;
    return (
      <Row
        key={app.hrefId}
        name={appAccessLines(app).join(" · ") || "Review access"}
        second={[place, app.verified ? "" : "Identity not verified"].filter(Boolean).join(" · ")}
        href={`/grants/${encodeURIComponent(app.hrefId)}`}
      />
    );
  };
  const namedApps = apps.filter((app) => app.state === "reading" && app.name.toLowerCase() === assistant.name.toLowerCase());
  const assistantOrigin = assistant.url ? URL.parse(assistant.url)?.origin ?? null : null;
  // A name or a return address alone does not establish who runs the app.
  const namedAppsVerified = assistantOrigin !== null && namedApps.every((app) =>
    app.verified && app.clientIds.length > 0 && app.clientIds.every((id) => URL.parse(id)?.origin === assistantOrigin));
  const pending = apps.filter((app) => app.state === "waiting" && app.pendingId);
  const pendingRows = (
    <>
      {pending.map((app) => (
        <div key={app.pendingId}>
          <p className="rr-g-second">{waitingRequestLine(app)}</p>
          <Link className={primaryActionClass} href={`/grants/approvals/${encodeURIComponent(app.pendingId!)}`}>See what it wants to read</Link>
        </div>
      ))}
      {moreApprovals > 0 ? <Row name={`${moreApprovals} more requests`} href="/grants" /> : null}
    </>
  );
  if (approvedApps.length) {
    const questions = questionsForKinds(heldKinds);
    return (
      <TaskPage
        title="You allowed an app"

        intro="See which data the app can read."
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
        <RowGroup label="Approved from this page">
          {approvedApps.map((app) => (
            <Row
              key={app.hrefId}
              name="What it can read"
              second={[appPlaceLine(app), app.sources.join(", ")].filter(Boolean).join(" · ")}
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
    state: blocked ? "later" : "current",
    content: blocked ? undefined : (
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
  let requestStatus = pendingRows;
  if (readFailed) {
    requestStatus = (
      <form action="/connect" method="get">
        <input name="app" type="hidden" value={assistant.id} />
        <p><StateMark tone="attention">Couldn’t load app requests.</StateMark></p>
        <Button tone="outlined" type="submit">Reload</Button>
      </form>
    );
  } else if (!pending.length) {
    requestStatus = (
      <>
        <StateMark tone="accent">Waiting for {assistant.name} to ask to read your data.</StateMark>
        <p className="rr-g-second">This page updates when {assistant.name} asks.</p>
      </>
    );
  }
  steps.push({
    title: `Choose what ${assistant.name} may read`,
    state: pending.length ? "current" : blocked ? "later" : "waiting",
    content: blocked ? undefined : requestStatus,
  });
  return (
    <TaskPage title={`Connect ${assistant.name}`} technical="/connect/technical">
      <Steps steps={steps} />
      {namedApps.length ? (
        <RowGroup label={namedAppsVerified ? `${assistant.name} can already read` : `Apps listed as ${assistant.name}`}>
          {namedApps.map(accessRow)}
        </RowGroup>
      ) : null}
    </TaskPage>
  );
}
