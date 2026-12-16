// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { navTrail } from "../../components/navigation-trail.ts";
import { PendingButton } from "../../components/pending-button.tsx";
import { IcInput, IcSelect, IcTimestamp } from "@pdpp/brand-react";
import { approvalConfirmation } from "@pdpp/display";
import { Callout, MetaPill, PageHeader, Section } from "@pdpp/operator-ui/components/primitives";
import { Textarea } from "@pdpp/operator-ui/components/ui/textarea";
import { approvalLabels } from "@pdpp/display";
import Link from "next/link";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { DeveloperModeGate } from "../developer-mode-gate.tsx";
import { readDashboardOwnerAccountScope } from "../../lib/owner-account-scope.ts";
import { verifyDashboardSession } from "../../lib/verify-session.ts";
import {
  buildGrantRequestExamples,
  type ConnectionPinOption,
  createDefaultGrantRequestDraft,
  getGrantRequestWorkspace,
  loadConnectionPinOptions,
} from "../../lib/operator-grant-request.ts";
import { getStagedConsentReviewRevision, REQUEST_CHANGED_MESSAGE } from "../../lib/operator-approvals.ts";
import { getOwnerLoginPath } from "../../lib/owner-token.ts";
import { stagedConsentHref } from "./authorization-link.ts";
import {
  approveGrantRequestAction,
  denyGrantRequestAction,
  registerGrantRequestClientAction,
  saveGrantRequestDraftAction,
  stageGrantRequestAction,
} from "./actions.ts";
import { buttonClass } from "../../components/button.tsx";

export const dynamic = "force-dynamic";

interface Params {
  workspace?: string;
}

type Workspace = NonNullable<ReturnType<typeof getGrantRequestWorkspace>>;
type Draft = ReturnType<typeof createDefaultGrantRequestDraft>;
type Examples = NonNullable<Awaited<ReturnType<typeof buildGrantRequestExamples>>>;

function HeaderActions({ ownerLoginUrl }: { ownerLoginUrl: string }) {
  return (
    <>
      <Link className={buttonClass({ tone: "outlined" })} href="/apps#pending-approvals">
        Pending approvals
      </Link>
      <a className={buttonClass({ tone: "outlined" })} href={ownerLoginUrl}>
        Owner access
      </a>
    </>
  );
}

function HeaderMeta({ workspace }: { workspace: Workspace | null }) {
  return (
    <>
      <MetaPill label="workspace" tone={workspace ? "human" : "neutral"} value={workspace ? "active" : "not started"} />
      <MetaPill
        label="client"
        tone={workspace?.registeredClient ? "protocol" : "neutral"}
        value={workspace?.registeredClient ? "registered" : "not registered"}
      />
      <MetaPill
        label="PAR"
        tone={workspace?.stagedRequest ? "protocol" : "neutral"}
        value={workspace?.stagedRequest ? "staged" : "not staged"}
      />
    </>
  );
}

function WorkspaceError({ message }: { message: string }) {
  return (
    <Callout className="pdpp-caption mb-6" tone="danger">
      <p className="font-medium text-destructive">The request could not be completed.</p>
      <details className="mt-2">
        <summary className="min-h-11 cursor-pointer text-muted-foreground">Details</summary>
        <p className="break-words text-muted-foreground">{message}</p>
      </details>
    </Callout>
  );
}

const ACCESS_MODE_OPTIONS = [
  { label: "single_use", value: "single_use" },
  { label: "ongoing", value: "ongoing" },
];

function DraftFormFields({ connectionOptions, draft }: { connectionOptions: ConnectionPinOption[]; draft: Draft }) {
  return (
    <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      <FormField defaultValue={draft.clientName} label="Client name" name="client_name" />
      <FormField defaultValue={draft.clientId} label="Client id" name="client_id" />
      <FormField
        defaultValue={draft.clientUri}
        label="Client uri"
        name="client_uri"
        placeholder="https://client.example"
      />
      <FormField
        defaultValue={draft.redirectUri}
        label="Redirect uri"
        name="redirect_uri"
        placeholder="https://client.example/callback"
      />
      <label className="flex min-w-0 flex-col gap-1" htmlFor="grant-request-source_kind">
        <span className="pdpp-caption font-medium text-muted-foreground">Source kind</span>
        <IcSelect
          defaultValue={draft.sourceKind}
          id="grant-request-source_kind"
          name="source_kind"
          options={[
            { label: "connector", value: "connector" },
            { label: "provider_native", value: "provider_native" },
          ]}
        />
      </label>
      <FormField defaultValue={draft.sourceId} label="Source id" name="source_id" />
      <FormField defaultValue={draft.purposeCode} label="Purpose code" name="purpose_code" />
      <FormSelect
        defaultValue={draft.accessMode}
        label="Access mode"
        name="access_mode"
        options={ACCESS_MODE_OPTIONS}
      />
      <FormField defaultValue={draft.retention} label="Retention" name="retention" />
      <FormSelect
        defaultValue={draft.retentionOnExpiry}
        label="On expiry"
        name="retention_on_expiry"
        options={[
          { label: "delete", value: "delete" },
          { label: "anonymize", value: "anonymize" },
        ]}
      />
      <FormField defaultValue={draft.streamName} label="Stream name" name="stream_name" />
      <ConnectionPinField connectionOptions={connectionOptions} draft={draft} />
      <FormField defaultValue={draft.fields} label="Fields (comma-separated)" name="fields" placeholder="id, name" />
      <FormField defaultValue={draft.view} label="View" name="view" />
      <label className="flex flex-col gap-1 md:col-span-2 xl:col-span-3" htmlFor="grant-request-purpose-description">
        <span className="pdpp-caption font-medium text-muted-foreground">Purpose description</span>
        <Textarea
          defaultValue={draft.purposeDescription}
          id="grant-request-purpose-description"
          name="purpose_description"
          rows={3}
        />
      </label>
    </div>
  );
}

const NO_CONNECTION_OPTION_VALUE = "";
const NO_CONNECTION_OPTION_LABEL = "Choose a connection";

/**
 * Per-connection pin for the addressed stream. For multiple active connector
 * connections the owner must choose one; the authorization server rejects an
 * ambiguous omission. The selected `connection_id` is serialized as
 * `streams[].instance_ids` and resolved to owner-owned instances.
 *
 * `connectionOptions` is now built from `loadConnectionPinOptions`'s EXACT
 * per-connector seam lookup (`ref-client.ts`'s `listConnectionsByConnector`
 * composed with scoped `listConnectorSummaries` calls) — there is no
 * incompleteness signal to render here anymore.
 *
 * For a single connection or a provider-native source there is no connection
 * choice, so the control collapses to a static note and posts the empty value
 * for the AS's unambiguous default resolution.
 */
function ConnectionPinField({ connectionOptions, draft }: { connectionOptions: ConnectionPinOption[]; draft: Draft }) {
  if (connectionOptions.length <= 1) {
    return (
      <label className="flex min-w-0 flex-col gap-1" htmlFor="grant-request-connection_id">
        <span className="pdpp-caption font-medium text-muted-foreground">Connection</span>
        <input name="connection_id" type="hidden" value={NO_CONNECTION_OPTION_VALUE} />
        <span
          className="pdpp-caption rounded-md border border-border/80 border-dashed bg-muted/20 px-3 py-2 text-muted-foreground"
          data-testid="connection-pin-server-resolution-only"
          id="grant-request-connection_id"
        >
          {connectionOptions.length > 0 ? "One eligible connection — the server resolves it." : "No listed connection — the server must have an explicit configured default."}
        </span>
      </label>
    );
  }
  return (
    <label className="flex min-w-0 flex-col gap-1" htmlFor="grant-request-connection_id">
      <span className="pdpp-caption font-medium text-muted-foreground">Connection</span>
      <IcSelect
        defaultValue={draft.connectionId}
        id="grant-request-connection_id"
        name="connection_id"
        options={[{ label: NO_CONNECTION_OPTION_LABEL, value: NO_CONNECTION_OPTION_VALUE }, ...connectionOptions]}
      />
      <span className="pdpp-caption text-muted-foreground">
        Choose one connection so the consent request identifies the exact account.
      </span>
    </label>
  );
}

function DraftFormActions() {
  return (
    /* P1: mobile — wrap actions, left-align on narrow screens */
    <div className="flex flex-wrap items-center gap-2 border-border/70 border-t pt-3 sm:justify-end">
      <PendingButton tone="outlined" formAction={saveGrantRequestDraftAction} type="submit" pendingLabel="Working…">
        Save draft
      </PendingButton>
      <PendingButton tone="outlined" formAction={registerGrantRequestClientAction} type="submit" pendingLabel="Working…">
        <span>Register app</span><span className="rr-g-text-small ml-2 text-muted-foreground">POST /oauth/register</span>
      </PendingButton>
      <PendingButton tone="filled" formAction={stageGrantRequestAction} type="submit" pendingLabel="Working…">
        <span>Ask for access</span><span className="rr-g-text-small ml-2 text-primary-foreground/70">POST /oauth/par</span>
      </PendingButton>
    </div>
  );
}

function DraftSection({
  connectionOptions,
  draft,
  workspace,
}: {
  connectionOptions: ConnectionPinOption[];
  draft: Draft;
  workspace: Workspace | null;
}) {
  return (
    <Section
      description="Fill out the PAR parameters, save the draft, then register the client against the AS."
      title="1. Draft request and register client"
    >
      <form className="space-y-4">
        <input name="workspace_id" type="hidden" value={workspace?.workspaceId ?? ""} />
        <DraftFormFields connectionOptions={connectionOptions} draft={draft} />
        <DraftFormActions />
      </form>
    </Section>
  );
}

function StagedRequestAuthorizationLink({ requestUri, url }: { requestUri: unknown; url: unknown }) {
  if (typeof url !== "string") {
    return <>—</>;
  }
  // The address comes from the request. Only this server's consent page for the staged request becomes a link, and
  // the link written is the console's own path to it, never the address that was sent. Any other address, a non-http
  // one or an http one for something else, is shown as text.
  const href = stagedConsentHref(url, typeof requestUri === "string" ? requestUri : null);
  if (!href) {
    return <span className="break-all">{url}</span>;
  }
  return (
    <a className="break-all underline-offset-2 hover:underline" href={href}>
      {href}
    </a>
  );
}

function StagedRequestCard({ staged }: { staged: NonNullable<Workspace["stagedRequest"]> }) {
  return (
    <DetailCard title="Staged request">
      <div className="space-y-1.5">
        <DetailRow label="request uri" value={<code className="break-all">{String(staged.request_uri ?? "—")}</code>} />
        <DetailRow
          label="authorization"
          value={<StagedRequestAuthorizationLink requestUri={staged.request_uri} url={staged.authorization_url} />}
        />
        <DetailRow label="request id" value={String(staged.request_id ?? "—")} />
        <DetailRow label="trace" value={String(staged.reference_trace_id ?? "—")} />
      </div>
    </DetailCard>
  );
}

function WorkspaceStateSection({ workspace }: { workspace: Workspace | null }) {
  return (
    <Section title="2. Workspace state">
      {workspace ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          <DetailCard title="Workspace">
            <DetailRow label="id" value={<code className="break-all">{workspace.workspaceId}</code>} />
            <DetailRow label="created" value={<IcTimestamp value={workspace.createdAt} />} />
            <DetailRow label="updated" value={<IcTimestamp value={workspace.updatedAt} />} />
          </DetailCard>
          <DetailCard title="Registered client">
            {workspace.registeredClient ? (
              <CodeBlock>{JSON.stringify(workspace.registeredClient, null, 2)}</CodeBlock>
            ) : (
              <p className="pdpp-caption text-muted-foreground italic">No client registered in this workspace yet.</p>
            )}
          </DetailCard>
          {workspace.stagedRequest ? (
            <StagedRequestCard staged={workspace.stagedRequest} />
          ) : (
            <DetailCard title="Staged request">
              <p className="pdpp-caption text-muted-foreground italic">No PAR request staged yet.</p>
            </DetailCard>
          )}
        </div>
      ) : (
        <p className="pdpp-caption text-muted-foreground">
          No workspace yet. Save a draft, register a client, or stage a request to start one.
        </p>
      )}
    </Section>
  );
}

function DriveConsentSection({ approvalRefusal, approvalReviewRevision, ownerLoginUrl, workspace }: { approvalRefusal: string | null; approvalReviewRevision: string; ownerLoginUrl: string; workspace: Workspace }) {
  const expectedRequestUri = String(workspace.stagedRequest?.request_uri ?? "");
  return (
    <Section description="Choose how to answer the staged request." title="3. Decide the request">
      <div className="grid gap-3">
        {approvalRefusal ? (
          <Callout tone="danger">
            <p className="font-medium text-destructive">{approvalRefusal}</p>
          </Callout>
        ) : (
        <details className="rounded-md border border-border p-3">
          <summary className="pdpp-label min-h-11 cursor-pointer text-foreground">Allow</summary>
          <p className="pdpp-caption my-2 text-muted-foreground">This lets the app read the requested data.</p>
          <form>
            <input name="workspace_id" type="hidden" value={workspace.workspaceId} />
            <input name="decision_confirmation" type="hidden" value="yes" />
            <input name="expected_request_uri" type="hidden" value={expectedRequestUri} />
            <input name="approval_review_revision" type="hidden" value={approvalReviewRevision} />
            <label>
              <input name="confirm_reviewed_decision" required type="checkbox" value="1" /> {approvalConfirmation}
            </label>
            <PendingButton tone="filled" formAction={approveGrantRequestAction} type="submit" pendingLabel="Working…">
              <span>Allow</span><span className="rr-g-text-small ml-2 text-primary-foreground/70">POST /consent/approve</span>
            </PendingButton>
          </form>
        </details>
        )}
        <details className="rounded-md border border-border p-3">
          <summary className="pdpp-label min-h-11 cursor-pointer text-muted-foreground">{approvalLabels.deny}</summary>
          <p className="pdpp-caption my-2 text-muted-foreground">The app will not get access to the requested data.</p>
          <form>
            <input name="workspace_id" type="hidden" value={workspace.workspaceId} />
            <input name="decision_confirmation" type="hidden" value="yes" />
            <input name="expected_request_uri" type="hidden" value={expectedRequestUri} />
            <PendingButton tone="outlined" formAction={denyGrantRequestAction} type="submit" pendingLabel="Working…">
              <span>{approvalLabels.deny}</span><span className="rr-g-text-small ml-2 text-muted-foreground">POST /consent/deny</span>
            </PendingButton>
          </form>
        </details>
        <Link
          className="pdpp-caption ml-2 text-muted-foreground underline-offset-2 hover:underline"
          href="/apps#pending-approvals"
        >
          Requests waiting for you →
        </Link>
      </div>
      <p className="pdpp-caption mt-3 text-muted-foreground">
        These buttons only work in open local-dev approval mode. If owner sign-in is enabled, open the hosted
        consent page or sign in at{" "}
        <a className="underline-offset-2 hover:underline" href={ownerLoginUrl}>
          owner access
        </a>{" "}
        first and approve there.
      </p>
    </Section>
  );
}

function EquivalentsSection({ examples }: { examples: Examples }) {
  return (
    <Section description="Copy these to reproduce the flow outside the dashboard." title="4. Equivalents">
      <div className="grid gap-4 xl:grid-cols-2">
        <div>
          <h3 className="pdpp-eyebrow mb-2">Register client</h3>
          <CodeBlock>{examples.registerCurl}</CodeBlock>
        </div>
        <div>
          <h3 className="pdpp-eyebrow mb-2">Stage request</h3>
          <CodeBlock>{examples.stageCurl}</CodeBlock>
        </div>
      </div>
    </Section>
  );
}

export default async function GrantRequestPage({ searchParams }: { searchParams: Promise<Params> }) {
  const params = await searchParams;
  await verifyDashboardSession("/apps/request");
  const account = await readDashboardOwnerAccountScope();
  if (!account?.preferencesScope.trim()) {
    throw new Error("The current person could not be verified for this workspace.");
  }
  const workspace = params.workspace ? getGrantRequestWorkspace(account.preferencesScope, params.workspace) : null;
  // biome-ignore lint/suspicious/noUnnecessaryConditions: the receiver here is a genuinely optional/nullable type per its declared interface; tsc rejects removing this guard.
  const draft = workspace?.draft ?? createDefaultGrantRequestDraft();
  const examples = workspace ? await buildGrantRequestExamples(workspace) : null;
  const connectionPinOptions = await loadConnectionPinOptions(draft);
  const error = workspace?.lastError ?? null;
  const stagedRequestUri = typeof workspace?.stagedRequest?.request_uri === "string" ? workspace.stagedRequest.request_uri : "";
  // Bind Allow only to a fetched review that still matches the staged draft
  // this page shows. A re-staged request is refused with the changed-request
  // message, and an unreadable review hides Allow, rather than either one
  // silently adopting a revision the person was not shown.
  let approvalReviewRevision = "";
  let approvalRefusal: string | null = null;
  if (stagedRequestUri && workspace) {
    try {
      const stagedReview = await getStagedConsentReviewRevision(stagedRequestUri, draft);
      if (stagedReview.changed) {
        approvalRefusal = REQUEST_CHANGED_MESSAGE;
      } else {
        approvalReviewRevision = stagedReview.revision;
      }
    } catch {
      approvalRefusal = "The request could not be read, so it cannot be approved here. Reload it before deciding.";
    }
  }
  const ownerLoginUrl = getOwnerLoginPath();

  return (
    <RecordroomShellWithPalette>
      <DeveloperModeGate title="Developer request tool">
        <PageHeader
          actions={<HeaderActions ownerLoginUrl={ownerLoginUrl} />}
          breadcrumbs={navTrail("/apps", { label: "Developer request tool" })}
          description="Set up and review a test request."
          meta={<HeaderMeta workspace={workspace} />}
          title="Developer request tool"
        />

        {error ? <WorkspaceError message={error} /> : null}

        <DraftSection connectionOptions={connectionPinOptions.options} draft={draft} workspace={workspace} />
        <WorkspaceStateSection workspace={workspace} />
        {workspace?.stagedRequest ? <DriveConsentSection approvalRefusal={approvalRefusal} approvalReviewRevision={approvalReviewRevision} ownerLoginUrl={ownerLoginUrl} workspace={workspace} /> : null}
        {examples ? <EquivalentsSection examples={examples} /> : null}
      </DeveloperModeGate>
    </RecordroomShellWithPalette>
  );
}

function FormField({
  label,
  name,
  defaultValue,
  placeholder,
}: {
  label: string;
  name: string;
  defaultValue?: string;
  placeholder?: string;
}) {
  return (
    // P1: use pdpp-caption label (sentence case, less noisy than all-caps eyebrow)
    <label className="flex min-w-0 flex-col gap-1" htmlFor={`grant-request-${name}`}>
      <span className="pdpp-caption font-medium text-muted-foreground">{label}</span>
      <IcInput
        defaultValue={defaultValue}
        id={`grant-request-${name}`}
        name={name}
        placeholder={placeholder}
        type="text"
      />
    </label>
  );
}

function FormSelect({
  label,
  name,
  defaultValue,
  options,
}: {
  label: string;
  name: string;
  defaultValue?: string;
  options: Array<{ value: string; label: string }>;
}) {
  return (
    <label className="flex min-w-0 flex-col gap-1" htmlFor={`grant-request-${name}`}>
      <span className="pdpp-caption font-medium text-muted-foreground">{label}</span>
      <IcSelect defaultValue={defaultValue} id={`grant-request-${name}`} name={name} options={options} />
    </label>
  );
}

function DetailCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-border/80 bg-muted/20 p-3">
      <h3 className="pdpp-eyebrow mb-2">{title}</h3>
      {children}
    </div>
  );
}

function DetailRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="pdpp-caption grid gap-0.5 sm:grid-cols-[6rem_minmax(0,1fr)] sm:items-baseline sm:gap-2">
      <span className="pdpp-caption text-muted-foreground">{label}</span>
      <div className="min-w-0 break-words">{value}</div>
    </div>
  );
}

function CodeBlock({ children }: { children: string }) {
  return (
    <pre className="pdpp-caption overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border/80 bg-muted/30 p-3 font-mono">
      <code>{children}</code>
    </pre>
  );
}
