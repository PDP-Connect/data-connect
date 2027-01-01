// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords, formatCount, joinList } from "@pdpp/display/plain-words";
import Link from "next/link";
import type { ViewerTimeZone } from "../explore/record-calendar-day.ts";
import { AppReadRecordsUnavailable, VISIBLE_READ_RECORDS } from "../components/app-read-records.tsx";
import { ViewerZoneRecordRows } from "../components/viewer-zone-record-rows.tsx";
import { TaskPage } from "../components/page-kinds.tsx";
import { usePersonDate } from "../history/person-date-context.tsx";
import { Row, RowGroup } from "../components/row.tsx";
import { Steps, type SetupStep } from "../components/steps.tsx";
import { CopyField } from "../components/copy-field.tsx";
import { OpenExternalLink } from "../components/open-external-link.tsx";
import { SameWifiPausedNotice } from "../components/same-wifi-paused.tsx";
import { StateMark } from "../components/state-mark.tsx";
import { SIGNED_OUT_VERDICT, SignInAgainLink } from "../components/signed-out.tsx";
import { Button, buttonClass } from "../components/button.tsx";
import { approvalConfirmation, approvalIdentity, approvalLabels, saysItIs } from "@pdpp/display";
import { appSecondLine } from "../apps/app-rows.tsx";
import { appIdentityLine, MORE_REQUESTS, RETURNS_TO_THIS_COMPUTER, knownAppPlace } from "../apps/app-access-words.ts";
import { FailureNotice } from "../components/failure-notice.tsx";
import { TRY_AGAIN_LABEL, TryAgainLink } from "../components/try-again.tsx";
import { askSentence, keyStorageSetupGuide } from "../sources/add/connect-copy.ts";
import type { AppAccess } from "../apps/app-access.ts";
import { appSourceCount } from "../apps/unused-apps.ts";
import { type ReactNode, useState } from "react";
import { approvedFromWait } from "./connect-status.ts";
import { AssistantRows } from "./assistant-rows.tsx";
import { AddWithFile, OPENED_ELSEWHERE } from "./add-with-file.tsx";
import { assistantNeedsAddressKind, inlineAssistantName, namedAssistantName, selectedAssistant } from "./assistants.ts";
import { ADDRESS_AFTER_PASSWORD, awaitingCopyValue, LOCAL_APP_GUIDANCE, MEMBER_ADDRESS_ASK, SAME_COMPUTER_ADDRESS_NOTE, SERVER_ADDRESS_UNCHECKED, worksWhileAwake } from "./remote-access.ts";
import type { ServerAddress } from "./server-address.ts";
import type { LatestAppRead } from "./use-connect-status.ts";
import { QuestionRow } from "./question-row.tsx";
import { completionSourceSummary } from "./completion-source-summary.ts";
import type { PasswordStatus } from "../settings/password-gate.ts";
import { ProviderSignInHint } from "./provider-sign-in-hint.tsx";
import { CHOOSE_PASSWORD, PASSWORD_EFFECT, PASSWORD_PROMPT } from "../settings/password-prompt.ts";
import { type OtherSignIns, showPasswordEffect } from "../settings/other-sign-ins.ts";
import { StayOnNotice } from "../settings/stay-on-notice.tsx";
import { DATACONNECT_NOT_RUNNING, NOT_ON_WINDOWS } from "../settings/reachability-errors.ts";

const primaryActionClass = buttonClass({ tone: "filled", size: "large" });

// Without a heading above it, the sentence is the only thing that says what failed.
// Shown instead of setup advice when it is not known whether this person runs the server.
function AddressUnread({ href }: { href: string }) {
  return <FailureNotice retry={<TryAgainLink href={href} />}>{SERVER_ADDRESS_UNCHECKED}</FailureNotice>;
}
/** Said before the address: an app added now would reach a permission page with nothing to allow. */
export const noSourcesNote = (name: string) => `You have no data sources yet, so there is nothing for ${name} to read.`;
function NoSourcesNote({ name }: { name: string }) {
  return (
    <p className="rr-g-second" role="note">
      {noSourcesNote(name)} <Link className="underline" href="/sources/add">Add a data source</Link> first.
    </p>
  );
}
export function ConnectView({
  apps,
  appId,
  openedHere = false,
  questions = [],
  latestRead,
  latestReadFailed = false,
  moreApprovals = 0,
  noSources = false,
  readFailed = false,
  signedOut = false,
  remoteAccess,
  serverAddress,
  waited = [],
  zone = 0,
  outcome,
  onStartAgain,
  passwordGate,
}: {
  apps: AppAccess[];
  appId?: string;
  /** An app on this computer can be added with a file: the person opened the DataConnect app's pages there. */
  openedHere?: boolean;
  questions?: string[];
  latestRead?: LatestAppRead | undefined;
  latestReadFailed?: boolean;
  moreApprovals?: number;
  /** The person has no data source yet: the app would have nothing to read. */
  noSources?: boolean;
  readFailed?: boolean;
  /** The owner's session ended while this view stayed open. */
  signedOut?: boolean;
  remoteAccess?: ReactNode;
  serverAddress: ServerAddress;
  waited?: string[];
  /** The person's zone as the server read it, for the first paint of the dated rows. */
  zone?: ViewerTimeZone;
  onStartAgain?: () => void;
  passwordGate?: { status: PasswordStatus; serviceDown?: boolean; systemUnsupported?: boolean; returned: boolean; setPassword: () => void; checkAgain: () => void; error?: string | null; otherSignIns?: OtherSignIns | "loading" };
  outcome?: { state: "waiting" | "approved" | "refused" | "expired"; name: string | null; address: string | null; clientId?: string | null } | null;
}) {
  const [showSetupSteps, setShowSetupSteps] = useState(false);
  const { language } = usePersonDate();
  const assistant = selectedAssistant(appId);
  const sameComputer = serverAddress.kind === "this-computer";
  const unknownServer = serverAddress.kind === "unknown";
  const member = serverAddress.member === true;
  // The read that says whether this person runs the server did not come back: say so, and offer a retry.
  const unread = serverAddress.unread === true;
  const sameWifiPaused = serverAddress.kind === "unknown" ? serverAddress.sameWifiPaused : undefined;
  const mcpUrl = serverAddress.mcpUrl;
  if (signedOut) {
    return <TaskPage title={SIGNED_OUT_VERDICT} submit={<SignInAgainLink className={primaryActionClass} />} />;
  }
  if (outcome?.state === "expired") {
    // Only the app can send a new request, so the page names it and sends the person there, or on to Home.
    return <TaskPage
      title="The request from an app ran out."
      intro="Nothing was shared. Go back to the app and ask again."
      submit={<Link className={primaryActionClass} href="/">{approvalLabels.home}</Link>}>
      <p className="rr-g-second"><bdi>{saysItIs(outcome.name)}</bdi></p>
    </TaskPage>;
  }
  if (outcome?.state === "refused") {
    const startAgainHref = assistant ? `/connect-an-app?app=${encodeURIComponent(assistant.id)}` : "/connect-an-app";
    return <TaskPage
      title="You did not allow this app."
      intro="This app can’t read your data. Nothing was shared."
      submit={<Link className={primaryActionClass} href={startAgainHref} onClick={onStartAgain}>Start again</Link>}>
      <p className="rr-g-second"><bdi>{saysItIs(outcome.name)}</bdi></p>
    </TaskPage>;
  }
  if (!assistant)
    return (
      <TaskPage
        title="Connect an app"

        intro="Choose the assistant you use. It reads only what you allow."
      >
        <RowGroup label="Your assistant">
          <AssistantRows openedHere={openedHere} sameComputer={sameComputer} />
        </RowGroup>
        {unknownServer && sameWifiPaused === undefined && member ? <p className="rr-g-second">{MEMBER_ADDRESS_ASK}</p> : null}
        {unknownServer && unread ? <AddressUnread href="/connect" /> : null}
        {unknownServer && sameWifiPaused === undefined && !member && !unread ? (
          remoteAccess ? <p className="rr-g-second">{SERVER_ADDRESS_UNCHECKED}</p> : (
            <RowGroup note={SERVER_ADDRESS_UNCHECKED}>
              <Row external href={keyStorageSetupGuide} name="Server setup guide" />
            </RowGroup>
          )
        ) : null}
      </TaskPage>
    );
  // The assistant chosen here selects instructions only. A request is shown as what it says it is, never matched to it.
  const approvedApps = approvedFromWait(apps, waited);
  const accessSummary = (app: AppAccess) => {
    const names = app.sources.slice(0, 2);
    const remaining = app.sources.length - names.length;
    if (remaining > 0) names.push(`${formatCount(remaining, language)} more data sources`);
    return joinList(names, language);
  };
  const accessRow = (app: AppAccess) => {
    const local = !app.verifiedHost && app.place === "this computer";
    return (
      <Row
        key={app.hrefId}
        name={local ? app.name : accessSummary(app) || "Review access"}
        second={appSecondLine(app, [appIdentityLine(app), local ? RETURNS_TO_THIS_COMPUTER : ""].filter(Boolean).join(" · "))}
        href={`/apps/${encodeURIComponent(app.hrefId)}`}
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
      {pending.map((app) => {
        const identity = approvalIdentity({
          name: app.name,
          verifiedHost: app.verifiedHost,
          setUpOnServer: app.setUpOnServer === true,
          returnHost: knownAppPlace(app.place),
          checked: app.identityChecked !== false,
        });
        return (
          // Each request is one stack, so it keeps the group's row spacing under "Review requests".
          <div className="rr-g-stack" key={app.pendingId}>
            <p className="rr-g-second"><bdi>{identity.title}</bdi></p>
            {identity.address ? <p className="rr-g-second"><bdi>{identity.address}</bdi></p> : null}
            {identity.warning ? <p className="rr-g-second">{identity.warning}</p> : null}
            <Link className={primaryActionClass} href={`/apps/approvals/${encodeURIComponent(app.pendingId!)}`} onClick={() => {
              const url = new URL(window.location.href);
              url.searchParams.set("request", app.pendingId!);
              window.history.replaceState(window.history.state, "", url);
            }}>See what it wants to read</Link>
          </div>
        );
      })}
      {moreApprovals > 0 ? <Row name={countWords(moreApprovals, MORE_REQUESTS, language)} href="/apps" /> : null}
    </>
  );
  const [approvedApp] = approvedApps;
  const outcomeClientId = outcome?.state === "approved" ? outcome.clientId : null;
  const outcomeApp = outcomeClientId
    ? apps.find((app) => app.state === "reading" && app.clientIds.includes(outcomeClientId))
    : undefined;
  // While an approved outcome is shown, only its own app may own the page; another app approved earlier never does.
  const readApp = outcome?.state === "approved" ? outcomeApp : approvedApp;
  // A name DataConnect checked, or none: an app nobody verified only says its name, and a stand-in made from its
  // address is not even that. The page never states either as a fact.
  const readAppName = readApp?.verified && readApp.nameGiven !== false ? readApp.name : null;
  const inlineName = inlineAssistantName(assistant);
  const connectedSteps = readApp ? <Steps steps={[
    { title: "Set up DataConnect", state: "done" },
    // Once an app has answered, the page names it one way: by its checked name, else as "this app".
    { title: `Add DataConnect in ${readAppName ?? "this app"}`, state: "done" },
    { title: `Choose what ${readAppName ?? "this app"} may read`, state: "done", content: <><p>{readAppName ?? "This app"} can read {countWords(appSourceCount(readApp), { one: "data source", other: "data sources" }, language)}.</p><Link className={buttonClass({ tone: "outlined" })} href="/apps">See it in Apps</Link></> },
  ]} /> : null;
  const questionRows = questions.length ? (
    <RowGroup label="Try asking">
      {questions.map((question) => (
        <QuestionRow key={question} question={question} />
      ))}
    </RowGroup>
  ) : null;
  if (readApp && latestRead && (!outcome || outcome.state === "approved" && outcomeApp)) {
    const names = latestRead.sourceNames.slice(0, 2);
    const otherSources = latestRead.sourceNames.length - names.length;
    if (otherSources > 0) {
      names.push(`${formatCount(otherSources, language)} more data sources`);
    }
    const from = names.length ? ` from ${joinList(names, language)}` : "";
    const countLine = `It read ${countWords(latestRead.count, { one: "record", other: "records" }, language)}${from}.`;
    const title = `${readAppName ?? "This app"} just read your data`;
    const recordsFailed = latestRead.recordsFailed || latestReadFailed;
    if (!latestRead.records.length && !recordsFailed) {
      return <TaskPage title={title} intro={countLine}>{connectedSteps}{questionRows}</TaskPage>;
    }
    const records = latestRead.records.toSorted((a, b) => b.displayAt.localeCompare(a.displayAt));
    const more = latestRead.count - Math.min(records.length, VISIBLE_READ_RECORDS);
    return (
      <TaskPage
        title={title}
        intro={countLine}
        submit={<Link className={primaryActionClass} href="/">Done</Link>}
      >
        {connectedSteps}
        {questionRows}
        {records.length ? (
          <div>
            <RowGroup>
              <ViewerZoneRecordRows records={records} now={latestRead.now} zone={zone} />
            </RowGroup>
            {more > 0 && !recordsFailed ? <p className="rr-g-group__note">and {formatCount(more, language)} more</p> : null}
          </div>
        ) : null}
        {recordsFailed ? <AppReadRecordsUnavailable /> : null}
        <p className="rr-g-second">Everything an app reads is listed in <Link className="underline" href="/activity">Activity</Link>.</p>
      </TaskPage>
    );
  }
  if (approvedApp || outcome?.state === "approved") {
    // A fresh load after approval has no wait list, so the outcome's client selects the app.
    // An approved outcome that names no client lists no app, never one approved earlier.
    const outcomeApps = outcomeClientId
      ? apps.filter((app) => app.state === "reading" && app.clientIds.includes(outcomeClientId))
      : outcome?.state === "approved" ? [] : approvedApps;
    const readIsBound = outcome?.state !== "approved" || Boolean(outcomeApp?.grantIds.length);
    // One rule for the headline, the steps and the read title: a checked name, else "this app".
    const approvedName = readAppName ?? "This app";
    return (
      <TaskPage
        title={`${approvedName} can read your data now`}
        intro={readIsBound
          ? "This page will show what it reads."
          : "Your data remains under your control."}
      >
        {outcome?.state === "approved" ? <p className="rr-g-second"><bdi>{saysItIs(outcome.name)}</bdi></p> : null}
        {connectedSteps}
        {questionRows}
        {latestReadFailed ? <p className="rr-g-second" role="status">Couldn’t load what it reads.</p> : null}
        <RowGroup>
          {assistant.url ? <Row name={`Open ${assistant.name}`} href={assistant.url} external /> : null}
          {outcomeApps.map((app) => (
            <Row
              key={app.hrefId}
              name="What it can read"
              second={completionSourceSummary(app.sources, language)}
              href={`/apps/${encodeURIComponent(app.hrefId)}`}
            />
          ))}
        </RowGroup>
        {pendingRows}
      </TaskPage>
    );
  }
  const assistantName = namedAssistantName(assistant);
  // An app added with a file uses the address this page was opened at, whatever address the server gives other apps.
  const withFile = assistant.addsWithFile;
  // An app added with a file is added on DataConnect's own computer; anywhere else the page only says so.
  const elsewhere = Boolean(withFile) && !openedHere;
  const blocked = !withFile && (!mcpUrl || assistantNeedsAddressKind(assistant.id, serverAddress.kind));
  // An assistant on this computer that has its address needs nothing from remote access, so its trouble does not stop the steps.
  const needsRemoteAccess = blocked || assistant.runsOn !== "this-computer";
  const serviceDown = passwordGate?.serviceDown === true && needsRemoteAccess;
  const systemUnsupported = passwordGate?.systemUnsupported === true;
  const steps: SetupStep[] = [];
  const passwordMissing = passwordGate?.status === "missing";
  const setupBlocked = blocked || passwordMissing || elsewhere;
  // `remoteAccess` is given only where DataConnect runs in the desktop app, on a computer that sleeps.
  const awakeNote = remoteAccess && assistant.runsOn === "internet" ? <p className="rr-g-second">{worksWhileAwake(assistant.name)}</p> : null;
  const addLink = mcpUrl && serverAddress.kind === "public" && mcpUrl.startsWith("https://") ? assistant.addLinkForAddress?.(mcpUrl) : undefined;
  if (passwordGate && !elsewhere && !systemUnsupported && (passwordGate.status !== "set" || passwordGate.returned)) {
    steps.push({
      title: CHOOSE_PASSWORD,
      state: passwordGate.status === "set" ? "done" : "current",
      content: passwordGate.status === "missing" ? (
        <>
          <p className="rr-g-second">{PASSWORD_PROMPT}</p>
          {showPasswordEffect(passwordGate.otherSignIns ?? "unknown") ? <p className="rr-g-second">{PASSWORD_EFFECT}</p> : null}
          <Button tone="outlined" onClick={passwordGate.setPassword} type="button">{CHOOSE_PASSWORD}</Button>
          {passwordGate.error ? <p role="alert">{passwordGate.error}</p> : null}
        </>
      ) : passwordGate.status === "unknown" ? (
        <>
          <p className="rr-g-second">DataConnect could not check whether a password is set.</p>
          <Button tone="outlined" onClick={passwordGate.checkAgain} type="button">Check again</Button>
        </>
      ) : undefined,
    });
  }
  if (sameWifiPaused !== undefined && !withFile) {
    steps.push({
      title: "Server address",
      state: "current",
      content: <SameWifiPausedNotice reason={sameWifiPaused} />,
    });
  } else if (blocked && unread) {
    steps.push({
      title: "Couldn’t check how this server is reached",
      state: "current",
      content: <div className="rr-g-buttons"><TryAgainLink href={`/connect?app=${encodeURIComponent(assistant.id)}`} /></div>,
    });
  } else if (blocked && member) {
    // Setting up the server's address is the job of the person who runs it, not a member's.
    steps.push({
      title: `${assistantName ?? "Your app"} can’t reach this server yet`,
      state: "current",
      content: (
        <p className="rr-g-second">
          {MEMBER_ADDRESS_ASK} An address does not open your data. An app still has to ask, and you still have to allow it.
        </p>
      ),
    });
  } else if (blocked && remoteAccess && passwordMissing) {
    // Remote access asks for the password too. Step 1 already asks for it, so this step waits.
    steps.push({
      title: `Get an address ${inlineName} can reach`,
      state: "later",
      content: <p className="rr-g-second">{ADDRESS_AFTER_PASSWORD}</p>,
    });
  } else if (blocked) {
    const explainLoopback = sameComputer && assistant.runsOn === "internet";
    // The desktop app gets its address from the list above these words: there is no server to set up, and no guide to read.
    const explainServer = explainLoopback && !remoteAccess;
    steps.push({
      title: unknownServer ? "Check the server address" : `Get an address ${inlineName} can reach`,
      state: "current",
      content: (
        <>
          {remoteAccess}
          <p className="rr-g-second">
            An address does not open your data. An app still has to ask, and you still have to allow it.
          </p>
          {explainLoopback ? (
            <>
              <p className="rr-g-second">{assistant.name} runs on the internet. It cannot reach an address that works only on this computer.</p>
              {explainServer ? <p className="rr-g-second">To use {assistant.name}, give this server a public address that starts with https://. The server setup guide shows how.{askSentence("admin") ? ` ${askSentence("admin")}` : ""}</p> : null}
            </>
          ) : null}
          {unknownServer ? <p className="rr-g-second">{SERVER_ADDRESS_UNCHECKED}</p> : null}
          {unknownServer && assistant.runsOn === "internet" ? (
            <p className="rr-g-second">{assistant.name} runs on the internet, so it needs a public address that starts with https://.</p>
          ) : null}
          {awakeNote}
          {remoteAccess ? null : (
            <RowGroup note={explainLoopback || unknownServer ? undefined : askSentence("admin") || undefined}>
              <Row external href={keyStorageSetupGuide} name="Server setup guide" />
            </RowGroup>
          )}
          {explainLoopback ? (
            <p className="rr-g-second">
              <Link className="underline" href="/connect-an-app">{LOCAL_APP_GUIDANCE}</Link>
            </p>
          ) : null}
        </>
      ),
    });
  }
  if (withFile) steps.push(openedHere ? {
    title: `Add DataConnect to ${inlineName}`,
    state: passwordMissing ? "later" : "current",
    content: passwordMissing ? undefined : (
      <>
        {noSources ? <NoSourcesNote name={inlineName} /> : null}
        <AddWithFile get={withFile.get} help={assistant.help} />
      </>
    ),
  } : { title: `Add DataConnect to ${inlineName}`, state: "current", content: <p className="rr-g-second">{OPENED_ELSEWHERE}</p> });
  else steps.push({
    title: `Add DataConnect in ${inlineName}`,
    state: setupBlocked ? "later" : "current",
    content: setupBlocked || !mcpUrl ? (
      <p className="rr-g-second">{awaitingCopyValue(assistant.commandForAddress ? "command" : "address", steps.length)}</p>
    ) : (
      <>
        {noSources ? <NoSourcesNote name={inlineName} /> : null}
        {sameComputer ? <p className="rr-g-second">{SAME_COMPUTER_ADDRESS_NOTE}</p> : null}
        {addLink ? (
          <>
            <OpenExternalLink className={primaryActionClass} href={addLink} rel="noreferrer" target="_blank">Add to {assistant.name}</OpenExternalLink>
            <p className="rr-g-second">{assistant.name} opens with this address filled in. Check it, add it, then connect.</p>
            {assistant.addLinkNote ? <p className="rr-g-second">{assistant.addLinkNote}</p> : null}
            <p className="rr-g-second">Or add it by hand:</p>
          </>
        ) : null}
        <ol className="rr-g-steps">
          {assistant.steps.map((step) => (
            <li key={step}>{step.replace("address above", "address below")}</li>
          ))}
        </ol>
        {assistant.note ? <p className="rr-g-second">{assistant.note}</p> : null}
        {assistant.commandForAddress
          ? <CopyField value={assistant.commandForAddress(mcpUrl)} label="Command" />
          : <CopyField value={mcpUrl} label="Server address" />}
        {awakeNote}
        {assistant.url ? <Row name={`Open ${assistant.name}`} href={assistant.url} external /> : null}
        {assistant.help ? <Row name={`${assistant.name} help`} href={assistant.help} external /> : null}
      </>
    ),
  });
  let requestStatus = pendingRows;
  if (readFailed) {
    requestStatus = (
      <form action="/connect-an-app" method="get">
        <input name="app" type="hidden" value={assistant.id} />
        <p><StateMark tone="attention">Couldn’t load app requests.</StateMark></p>
        <Button tone="outlined" type="submit">Try again</Button>
      </form>
    );
  } else if (!pending.length) {
    requestStatus = (
      <>
        {withFile ? <p className="rr-g-second">Your browser opens. Choose what {inlineName} can read, tick “{approvalConfirmation}”, then press “{approvalLabels.allow}”.</p> : null}
        <StateMark tone="accent">Waiting for {inlineName} to ask to read your data.</StateMark>
        <p className="rr-g-second">This page updates when {inlineName} asks.</p>
        <ProviderSignInHint />
      </>
    );
  }
  steps.push({
    title: `Choose what ${inlineName} may read`,
    state: pending.length ? "current" : setupBlocked ? "later" : "waiting",
    content: setupBlocked && !pending.length
      ? <p className="rr-g-second">Add DataConnect in {inlineName} first. Then {inlineName} can ask to read your data.</p>
      : requestStatus,
  });
  return (
    <TaskPage title={`Connect ${withFile ? "the " : ""}${assistantName ?? "another app"}`} technical="/connect-an-app/technical">
      {/* Remote access is the job of the person who runs the server: a member, or a person whose role was not read, gets no notice and makes no read of it. */}
      {member || unread || passwordGate?.serviceDown || systemUnsupported ? null : <StayOnNotice />}
      {pending.length ? (
        <>
          <RowGroup label="Review requests">{pendingRows}</RowGroup>
          <RowGroup>
            <Row expanded={showSetupSteps} name={showSetupSteps ? "Hide setup steps" : "Show setup steps"} onClick={() => setShowSetupSteps(!showSetupSteps)}>
              {showSetupSteps ? <Steps steps={steps.slice(0, -1).map((step) => ({ ...step, state: "done" }))} /> : null}
            </Row>
          </RowGroup>
        </>
      ) : systemUnsupported && needsRemoteAccess ? (
        <FailureNotice>{NOT_ON_WINDOWS}</FailureNotice>
      ) : serviceDown ? (
        // One cause, said once in place of the steps: no step shows a failure of its own.
        <FailureNotice retry={<Button tone="outlined" onClick={passwordGate?.checkAgain} type="button">{TRY_AGAIN_LABEL}</Button>}>
          {DATACONNECT_NOT_RUNNING}
        </FailureNotice>
      ) : <Steps steps={steps} />}
      {namedApps.length ? (
        <RowGroup label={namedAppsVerified ? `${assistant.name} can already read` : `Apps that say they are ${assistant.name}`}>
          {namedApps.map(accessRow)}
        </RowGroup>
      ) : null}
    </TaskPage>
  );
}
