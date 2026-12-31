// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { BoundedLoading, BROWSER_OPENING_DELAY_MS } from "../../../components/bounded-loading.tsx";
import { RecordroomShellWithPalette } from "../../../components/recordroom-shell-with-palette.tsx";
import { RunInteractionForm } from "../interaction-form.tsx";
import type { CredentialInteractionField } from "../credential-interaction.ts";
import { NoAssistanceRunPoller } from "./no-assistance-run-poller.tsx";
import { RunResolutionPoller } from "./run-resolution-poller.tsx";
import type { ReactNode } from "react";
import { ConnectTask, ConnectWorkingMark } from "../../../sources/add/connect-parts.tsx";
import type { ConnectorContext } from "./connector-context-resolution.ts";

export function SignInFrame({ children, connector, title, step = true, opening = false }: { children?: ReactNode; opening?: boolean; connector: ConnectorContext | null; title: string; step?: boolean | string }) {
  const task = <ConnectTask lastCrumb={connector?.connectorId ? { href: `/data-sources/${encodeURIComponent(connector.connectorId)}`, label: connector.displayName } : { href: "/data-sources", label: "Sign-in" }} connectorKey={connector?.connectorId ?? ""} icon={connector?.icon} name={connector?.displayName ?? "the data source"} title={title} step={typeof step === "string" ? step : step ? "Step 1 of 2: Sign in" : undefined}><div className="rr-g-stack">{children}</div></ConnectTask>;
  return <RecordroomShellWithPalette>{opening ? <BoundedLoading delayMs={BROWSER_OPENING_DELAY_MS}>{task}</BoundedLoading> : task}</RecordroomShellWithPalette>;
}

export function PreparingBrowserSurface({ connector, poll = true, runId }: { connector: ConnectorContext | null; poll?: boolean; runId: string }) {
  return <SignInFrame connector={connector} opening title={`Opening ${connector?.displayName ?? "the data source"}…`}><ConnectWorkingMark label="Opening" />{poll ? <NoAssistanceRunPoller runId={runId} /> : null}<p className="text-muted-foreground">This can take a minute. Keep this page open; the sign-in page will appear here.</p></SignInFrame>;
}
export function ExternalApprovalSurface({ connector, message, poll = true, runId }: { connector: ConnectorContext | null; message: string; poll?: boolean; runId: string }) {
  return <SignInFrame connector={connector} title={`Approve the sign-in to ${connector?.displayName ?? "the data source"}`}>{poll ? <NoAssistanceRunPoller runId={runId} /> : null}<p className="text-muted-foreground">{message}</p><p className="text-muted-foreground">DataConnect carries on by itself once you approve. There is nothing to do on this page.</p></SignInFrame>;
}

export function SignInDetailsSurface({ connector, fields, kind = "credentials", message, interactionId, runId, preview = false, previewError }: { connector: ConnectorContext | null; fields: CredentialInteractionField[]; kind?: "credentials" | "otp"; message: string; interactionId: string; runId: string; preview?: boolean; previewError?: string }) {
  return <SignInFrame connector={connector} title={kind === "otp" ? "Enter the security code" : `${connector?.displayName ?? "The data source"} needs your sign-in details`}>
    {kind === "otp" && !preview && <RunResolutionPoller runId={runId} />}
    <RunInteractionForm fields={fields} heading={false} interactionId={interactionId} kind={kind} message={message} preview={preview} previewError={previewError} returnHref={`/sync-history/${encodeURIComponent(runId)}/stream`} runId={runId} serviceName={connector?.displayName} />
  </SignInFrame>;
}
