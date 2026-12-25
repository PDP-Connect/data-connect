// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { SCRIPT_ACCESS_LABEL } from "../../../deployment/tokens/script-access-label.ts";

import { developersTrail } from "../../../settings/settings-trail.ts";
import { requireAdminConsolePage } from "../../../settings/admin-page-guard.ts";
import { buttonClass } from "../../../components/button.tsx";
import { Caption, Eyebrow, IcTimestamp, Title } from "@pdpp/brand-react"
import { CopyButton } from "@pdpp/operator-ui/components/copy-button"
import { Callout } from "@pdpp/operator-ui/components/primitives"
import { TechnicalPage } from "../../../components/page-kinds.tsx"
import Link from "next/link"
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx"
import {
  buildOwnerBootstrapExamples,
  takeOwnerBootstrapFlow,
} from "../../../lib/operator-bootstrap.ts"
import {
  getReferencePublicOrigin,
} from "../../../lib/owner-token.ts"

export const dynamic = "force-dynamic"

interface Params {
  error?: string
  flow?: string
  notice?: string
  reproduce?: string
}

type FlowState = NonNullable<Awaited<ReturnType<typeof takeOwnerBootstrapFlow>>>
type FlowExamples = NonNullable<
  Awaited<ReturnType<typeof buildOwnerBootstrapExamples>>
>
type ReproduceFormat = "curl" | "cli"

function InlineError({ prefix, message }: { message: string; prefix: string }) {
  return (
    <Caption as="p" className="mb-4 text-destructive">
      <span className="font-medium text-destructive">{prefix}:</span>{" "}
      <span>{message}</span>
    </Caption>
  )
}

function CodeBlock({ children }: { children: string }) {
  return (
    <Caption as="pre" className="overflow-x-auto whitespace-pre-wrap break-words rounded-md border border-border/80 bg-muted/30 p-3 font-mono">
      <code>{children}</code>
    </Caption>
  )
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`
}

function OwnerAgentOnboardingCard({ entrypoint }: { entrypoint: string }) {
  const command = [
    "pdpp owner-agent onboard",
    shellQuote(entrypoint),
    "--client-name",
    shellQuote("local assistant"),
  ].join(" ")
  return (
    <section className="mb-6 border-b border-border/70 pb-5">
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 max-w-3xl">
          <Eyebrow as="p" className="text-muted-foreground">
            Recommended owner-agent path
          </Eyebrow>
          <Title as="h2" className="mt-1 text-foreground">
            Let the local agent complete onboarding
          </Title>
          <Caption as="p" className="mt-2 text-muted-foreground">
            Use this for a trusted local agent. The agent starts from the public
            entrypoint, opens the browser approval flow, and writes the owner
            credential directly to its local state. No bearer needs to be pasted
            into chat or copied out of the dashboard.
          </Caption>
        </div>
        <Link
          className={buttonClass({ tone: "outlined" })}
          href="/settings/troubleshooting"
        >
          Open Troubleshooting
        </Link>
      </div>
      <div className="mt-4 flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <CodeBlock>{command}</CodeBlock>
        </div>
        <CopyButton
          ariaLabel="Copy owner-agent onboarding command"
          value={command}
        />
      </div>
      <Caption as="p" className="mt-3 text-muted-foreground">
        The CLI stores the credential under{" "}
        <code className="font-mono">
          ~/.pdpp/owner-agents/&lt;host&gt;.json
        </code>
        . The assistant can read the top-level{" "}
        <code className="font-mono">access_token</code> for owner-level REST
        reads and should not send it to <code className="font-mono">/mcp</code>.
      </Caption>
    </section>
  )
}

/**
 * Single card that holds both the issuance form and the issued-token result.
 * SLVP convention (GitHub/Stripe/Vercel/Linear) — operator's eye stays on one
 * surface across the create-then-copy transition.
 */
function TranscriptStep({
  index,
  method,
  path,
  body,
}: {
  index: number
  method: string
  path: string
  body?: string
}) {
  return (
    <li>
      <Caption as="div" className="mb-1 inline-flex items-baseline gap-2 text-muted-foreground">
        <span className="font-mono text-foreground">
          {index}. {method} {path}
        </span>
      </Caption>
      {body ? <CodeBlock>{body}</CodeBlock> : null}
    </li>
  )
}

function Transcript({ flow }: { flow: FlowState }) {
  const start = JSON.stringify({ client_id: flow.clientId }, null, 2)
  const approve = JSON.stringify({ user_code: "<user-code>" }, null, 2)
  const exchange = JSON.stringify(
    {
      client_id: flow.clientId,
      device_code: "<device-code>",
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    },
    null,
    2
  )
  return (
    <ol className="space-y-4">
      <TranscriptStep
        body={start}
        index={1}
        method="POST"
        path="/oauth/device_authorization"
      />
      <TranscriptStep
        body={approve}
        index={2}
        method="POST"
        path="/device/approve"
      />
      <TranscriptStep
        body={exchange}
        index={3}
        method="POST"
        path="/oauth/token"
      />
    </ol>
  )
}

function IntrospectResult({ flow }: { flow: FlowState }) {
  if (!flow.introspection) {
    return (
      <Caption as="p" className="text-muted-foreground">
        This token was not checked.
      </Caption>
    )
  }
  return (
    <div>
      <Caption as="div" className="mb-1 text-muted-foreground">
        POST /introspect · checked{" "}
        {flow.introspectedAt ? (
          <IcTimestamp value={flow.introspectedAt} />
        ) : (
          "Time not available"
        )}
      </Caption>
      <CodeBlock>{JSON.stringify(flow.introspection, null, 2)}</CodeBlock>
    </div>
  )
}

function ReproduceToggle({
  flowId,
  format,
}: {
  flowId: string
  format: ReproduceFormat
}) {
  const base = `/server-checks/access-for-scripts-and-tools/technical?flow=${encodeURIComponent(flowId)}`
  return (
    <Caption as="div" className="inline-flex gap-1 rounded-md border border-border p-0.5">
      <Link
        className={`rounded px-2 py-0.5 ${format === "curl" ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
        href={`${base}&reproduce=curl`}
        prefetch={false}
      >
        curl
      </Link>
      <Link
        className={`rounded px-2 py-0.5 ${format === "cli" ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
        href={`${base}&reproduce=cli`}
        prefetch={false}
      >
        pdpp CLI
      </Link>
    </Caption>
  )
}

function ReproduceBlock({
  examples,
  format,
}: {
  examples: FlowExamples
  format: ReproduceFormat
}) {
  if (format === "cli") {
    return (
      <div className="space-y-3">
        <CodeBlock>{examples.cliLogin}</CodeBlock>
        <CodeBlock>{examples.cliIntrospect}</CodeBlock>
      </div>
    )
  }
  return (
    <div className="space-y-3">
      <CodeBlock>{examples.startCurl}</CodeBlock>
      <CodeBlock>{examples.approveCurl}</CodeBlock>
      <CodeBlock>{examples.exchangeCurl}</CodeBlock>
      <CodeBlock>{examples.introspectCurl}</CodeBlock>
      <CodeBlock>{examples.ownerReadExample}</CodeBlock>
    </div>
  )
}

function InlineNotice({ message }: { message: string }) {
  return <Caption as="p" className="mb-4 text-muted-foreground">{message}</Caption>
}

// Owner bearers and the routine MCP scoped-grant flow are two separate paths
// with two separate audiences. Tokens issued here cover the whole RS read
// surface under the operator's identity — fine for a CLI you wrote yourself,
// a backup script you run from your laptop, or a trusted local agent that
// acts on the operator's behalf. They are explicitly the wrong shape for
// ordinary MCP clients (Claude, ChatGPT, third-party agents); the hosted
// MCP endpoint rejects owner bearers by design.
function OwnerScopeCallout() {
  return (
    <Callout
      className="mb-6"
      title="Use this for operator and trusted-agent access only"
      tone="warning"
    >
      <Caption as="p" className="text-callout-warning-fg/80">
        Owner-agent credentials are owner bearers — they grant the operator’s
        full read access to <code className="font-mono">/v1/*</code>. Use them
        for the operator themselves, for CLI tools and scripts you wrote, and
        for trusted local agents that run on your behalf.
      </Caption>
      <p className="pdpp-caption mt-2 text-callout-warning-fg/80">
        Ordinary MCP clients (Claude, ChatGPT, third-party agents) should
        connect through the OAuth scoped-grant flow at{" "}
        <code className="font-mono">/mcp</code>. That path is documented in the{" "}
        <Link className="underline-offset-2 hover:underline" href="/connect-an-app">
          connect page
        </Link>
        . <code className="font-mono">/mcp</code> rejects owner bearers on
        purpose.
      </p>
    </Callout>
  )
}

/**
 * Per-client token drilldown, shown only when a client has more than one
 * active token. Lists each token with its issued/expiry facts and a per-token
 * revoke that targets exactly that bearer (not the whole client). The
 * `token_id_public` is a non-reversible digest, never a usable bearer.
 */
function FlowInspector({
  flow,
  examples,
  format,
}: {
  flow: FlowState
  examples: FlowExamples | null
  format: ReproduceFormat
}) {
  return (
    <details className="rounded-md border border-border bg-card/30">
      <summary className="rr-g-text-body cursor-pointer select-none px-4 py-3 font-medium">
        Show manual bearer wire details
        <Caption className="ml-2 text-muted-foreground">
          (real RFC 8628 wire — inspect, debug, or replay outside the dashboard)
        </Caption>
      </summary>
      <div className="space-y-6 border-border/70 border-t p-5">
        {flow.lastError ? (
          <InlineError message={flow.lastError} prefix="Last action error" />
        ) : null}

        <section>
          <Eyebrow as="h3" className="mb-3">Wire transcript</Eyebrow>
          <Transcript flow={flow} />
        </section>

        <section>
          <Eyebrow as="h3" className="mb-3">Verify</Eyebrow>
          <IntrospectResult flow={flow} />
        </section>

        {examples ? (
          <section>
            <div className="mb-3 flex items-baseline justify-between gap-3">
              <Eyebrow as="h3">Reproduce out-of-band</Eyebrow>
              <ReproduceToggle flowId={flow.flowId} format={format} />
            </div>
            <ReproduceBlock examples={examples} format={format} />
          </section>
        ) : null}
      </div>
    </details>
  )
}

export default async function DeploymentTokensPage({
  searchParams,
}: {
  searchParams: Promise<Params>
}) {
  await requireAdminConsolePage("/server-checks/access-for-scripts-and-tools/technical")
  const params = await searchParams
  const storedFlow = params.flow ? await takeOwnerBootstrapFlow(params.flow) : null
  const flow = storedFlow ? {
    ...storedFlow,
    userCode: "<user-code>",
    deviceCode: "<device-code>",
    token: storedFlow.token ? "<token>" : null,
    lastError: storedFlow.lastError ? "The last action could not be completed. Try again." : null,
    introspection: storedFlow.introspection ? Object.fromEntries(
      Object.entries(storedFlow.introspection).filter(([key]) => ["active", "client_id", "scope", "token_type", "exp", "iat", "nbf", "sub", "aud", "iss", "jti"].includes(key))
    ) : null,
  } : null
  const examples = flow ? await buildOwnerBootstrapExamples(flow) : null
  const error = params.error ?? null
  const notice = params.notice ?? null
  const format: ReproduceFormat = params.reproduce === "cli" ? "cli" : "curl"
  const entrypoint = await getReferencePublicOrigin()


  return (
    <RecordroomShellWithPalette>
      <TechnicalPage
        intro="For scripts and tools that read your data without signing in."
       
        title="Technical details for script access"
        trail={developersTrail({ href: "/server-checks/access-for-scripts-and-tools", label: SCRIPT_ACCESS_LABEL }, { label: "Technical details" })}
      >
      {error ? (
        <div className="mb-4">
          <p className="rr-g-text-small text-destructive">
            This could not be done. Try again.
          </p>
        </div>
      ) : null}
      {notice === "revoked" ? (
        <InlineNotice message="Access token revoked." />
      ) : null}
      {notice === "token_revoked" ? (
        <InlineNotice message="Access token revoked. The other access tokens still work." />
      ) : null}
      {notice === "renamed" ? (
        <InlineNotice message="Access token renamed." />
      ) : null}

      <Link className="underline" href="/server-checks/access-for-scripts-and-tools">Create and manage tokens</Link>

      <details className="mt-6 border-t border-border/70 pt-4">
        <summary className="pdpp-label min-h-11 cursor-pointer text-muted-foreground">
          Token setup and troubleshooting
        </summary>
        <div className="grid gap-5 border-b border-border/70 pb-5">
          <OwnerAgentOnboardingCard entrypoint={entrypoint} />
          <OwnerScopeCallout />
          <section>
            <Eyebrow as="h3" className="mb-2">Manual/debug bearer</Eyebrow>
            <Caption as="p" className="text-muted-foreground">
              Use this for debugging a script you control or inspecting the
              sign-in steps. Each access token is a freshly registered OAuth
              client. Revoke it to remove that client and its active
              credentials.
            </Caption>
          </section>
          {flow ? (
            <FlowInspector examples={examples} flow={flow} format={format} />
          ) : null}
        </div>
      </details>
      </TechnicalPage>
    </RecordroomShellWithPalette>
  )
}
