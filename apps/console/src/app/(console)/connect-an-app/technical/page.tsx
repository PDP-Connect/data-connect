// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { appAccessRemovalNotice } from "../../apps/app-action-words.ts";
import { readPersonLanguage } from "../../history/server-day.ts";
import { navTrail } from "../../components/navigation-trail.ts";
import { PendingButton } from "../../components/pending-button.tsx";
import { IcField, IcInput } from "@pdpp/brand-react";
import { CopyButton } from "@pdpp/operator-ui/components/copy-button";
import { Section } from "@pdpp/operator-ui/components/primitives";
import { TechnicalPage } from "../../components/page-kinds.tsx";
import { dashboardRoutes } from "@pdpp/operator-ui/components/views/routes";
import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ServerUnreachable } from "../../components/server-unreachable.tsx";
import { ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import {
  type CimdClientDocument,
  type AppAccess,
  listCimdClientDocuments,
  listAppAccess,
} from "../../lib/ref-client.ts";
import { AppAccessList } from "../../apps/app-access-list.tsx";
import { groupGrantAccessByApp } from "../../apps/app-access.ts";
import { loadSourceNames } from "../../apps/load-source-names.ts";
import { optionalServerData, readServerData } from "../../lib/server-read.ts";
import { Row } from "../../components/row.tsx";
import { REPORTED_FAILURE_WORDS } from "../../settings/desktop-settings-words.ts";
import { keyStorageSetupGuide } from "../../sources/add/connect-copy.ts";
import { assistantInstructions, claudeCodeCommand, codexCommand } from "../../connect/assistant-instructions.ts";
import { loadServerAddress } from "../../connect/load-server-address.ts";
import { SameWifiPausedNotice } from "../../components/same-wifi-paused.tsx";
import { mcpEndpoint, SAME_COMPUTER_ADDRESS_NOTE, SERVER_ADDRESS_UNCHECKED } from "../../connect/remote-access.ts";
import type { ServerAddress } from "../../connect/server-address.ts";
import { createCimdClientIdentityAction, deleteCimdClientIdentityAction } from "../../connect/actions.ts";
import { buttonClass } from "../../components/button.tsx";

export const dynamic = "force-dynamic";

interface PageParams {
  access_removed?: string;
  client_identity?: string;
  demo?: string;
  error?: string;
  notice?: string;
  remove_error?: string;
}

interface SetupEntry {
  body: string;
  label: string;
  title: string;
  value: string;
}

function buildConnectTargets(address: string, mcpUrl: string) {
  return {
    agentEntrypoint: `${address}/llms.txt`,
    claudeCodeCommand: claudeCodeCommand(mcpUrl),
    codexCommand: codexCommand(mcpUrl),
    mcpUrl,
  };
}

function CopyRow({ body, label, title, value }: SetupEntry) {
  return (
    <li className="grid gap-2 py-4 md:grid-cols-[14rem_minmax(0,1fr)] md:gap-6">
      <div>
        <h3 className="pdpp-title text-foreground">{title}</h3>
        <p className="pdpp-caption mt-1 text-muted-foreground">{body}</p>
      </div>
      {/* P1: desktop = compact single-line pill (items-center, content-hug);
          mobile = column-stack via rr-copy-row__cmd (see components.css).
          items-center keeps the copy icon vertically centered on one line. */}
      <div className="rr-copy-row__cmd flex min-w-0 items-center overflow-hidden rounded-md border border-border/80">
        <code className="rr-copy-row__text pdpp-caption min-w-0 flex-1 overflow-x-auto bg-muted/30 px-3 py-1.5 font-mono text-foreground leading-none">
          {value}
        </code>
        {/* rr-copy-row__btn — desktop: 32px icon tap zone; mobile: ≥44px via CSS */}
        <span className="rr-copy-row__btn flex shrink-0 items-center border-border/80 border-l">
          <CopyButton
            ariaLabel={`Copy ${label}`}
            className="!h-8 !w-8 rounded-none bg-muted/30 hover:bg-muted/60"
            size="md"
            value={value}
          />
        </span>
      </div>
    </li>
  );
}

function InlineNotice({ kind, message }: { kind: "error" | "notice"; message: string }) {
  const tone =
    kind === "error"
      ? "border-destructive/30 bg-destructive/5 text-destructive"
      : "border-border/80 bg-muted/30 text-muted-foreground";
  return <div className={`pdpp-caption rounded-md border px-4 py-2.5 ${tone}`}>{message}</div>;
}

function noticeText(code?: string): string | null {
  if (code === "client_identity_created") {
    return "Identity created.";
  }
  if (code === "client_identity_deleted") {
    return "Identity removed. Access issued through it was also removed.";
  }
  return null;
}

function ClientIdentityForm() {
  return (
    <form action={createCimdClientIdentityAction} className="rounded-md border border-border/80 bg-muted/20 p-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)]">
        <IcField htmlFor="cimd-client-name" label="Client name">
          <IcInput defaultValue="Claude Code" id="cimd-client-name" name="client_name" />
        </IcField>
        <IcField htmlFor="cimd-redirect-uri" label="Redirect URI">
          <IcInput
            defaultValue="http://localhost:1455/callback"
            id="cimd-redirect-uri"
            name="redirect_uri"
            placeholder="http://localhost:<port>/callback"
          />
        </IcField>
      </div>
      <div className="mt-3 flex justify-end">
        <PendingButton tone="outlined" type="submit" pendingLabel="Working…">
          Create identity
        </PendingButton>
      </div>
    </form>
  );
}

function ClientIdentityList({
  identities,
  selectedId,
}: {
  identities: CimdClientDocument[];
  selectedId: string | null;
}) {
  if (!identities.length) {
    return (
      <p className="pdpp-caption rounded-md border border-border/80 border-dashed p-4 text-muted-foreground">
        No client identities yet.
      </p>
    );
  }
  return (
    <ul className="divide-y divide-border/70 rounded-md border border-border/80">
      {identities.map((identity) => {
        const selected = identity.document_id === selectedId;
        return (
          <li
            className={`grid gap-3 p-4 lg:grid-cols-[minmax(0,1fr)_auto] ${selected ? "bg-muted/30" : ""}`}
            key={identity.document_id}
          >
            <div className="min-w-0">
              <div className="pdpp-body font-medium">{identity.client_name ?? "Custom MCP client"}</div>
              <div className="pdpp-caption mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground">
                <code className="rr-g-text-small max-w-full overflow-x-auto font-mono">{identity.client_id}</code>
                <span aria-hidden>·</span>
                <span>{identity.redirect_uris[0] ?? "no redirect URI"}</span>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Link
                className={buttonClass({ tone: selected ? "filled" : "outlined" })}
                href={`/connect-an-app/technical?client_identity=${encodeURIComponent(identity.document_id)}`}
              >
                {selected ? "Selected" : "Use"}
              </Link>
              <details className="min-w-0">
                <summary className="rr-g-text-small flex min-h-11 cursor-pointer items-center rounded-control px-3 text-destructive underline-offset-2 hover:bg-muted hover:underline">
                  Remove identity
                </summary>
                <div className="mt-2 rounded-md border border-border-strong p-3">
                  <p className="pdpp-caption text-foreground">
                    {identity.client_name ?? "This app"} will lose its saved setup and access issued through it will
                    stop working.
                  </p>
                  <form action={deleteCimdClientIdentityAction} className="mt-3">
                    <input name="document_id" type="hidden" value={identity.document_id} />
                    <input name="confirm_delete" type="hidden" value="yes" />
                    <PendingButton tone="danger" type="submit" pendingLabel="Removing…">
                      Remove identity
                    </PendingButton>
                  </form>
                </div>
              </details>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

function SelectedIdentityCommands({
  mcpUrl,
  selected,
  targets,
}: {
  mcpUrl: string;
  selected: CimdClientDocument | null;
  targets: ReturnType<typeof buildConnectTargets>;
}) {
  if (!selected) {
    return null;
  }
  const entries: SetupEntry[] = [
    {
      body: "Default discovery; use this unless the client asks for an explicit client_id.",
      label: "Claude Code default command",
      title: "Claude Code",
      value: targets.claudeCodeCommand,
    },
    {
      body: "Pins this local client to the selected stable metadata URL.",
      label: "Claude Code CIMD command",
      title: "Claude Code + CIMD",
      value: claudeCodeCommand(mcpUrl, selected.client_id),
    },
    {
      body: "Default discovery for the hosted MCP endpoint.",
      label: "Codex default command",
      title: "Codex",
      value: targets.codexCommand,
    },
    {
      body: "Pins Codex to the selected stable metadata URL.",
      label: "Codex CIMD command",
      title: "Codex + CIMD",
      value: codexCommand(mcpUrl, selected.client_id),
    },
  ];
  return (
    <div className="mt-5">
      <div className="mb-2">
        <p className="pdpp-eyebrow">Selected identity</p>
        <p className="pdpp-caption text-muted-foreground">
          {selected.client_name ?? "Custom MCP client"} · <code className="font-mono">{selected.document_id}</code>
        </p>
      </div>
      <ul className="divide-y divide-border/70 border-border/70 border-y">
        {entries.map((entry) => (
          <CopyRow key={entry.title} {...entry} />
        ))}
      </ul>
    </div>
  );
}

/** The moment this request is served, read once and used as the page's one clock. */
const requestTime = (): number => Date.now();

export default async function ConnectPage({ searchParams }: { searchParams: Promise<PageParams> }) {
  const params = await searchParams;
  const now = requestTime();
  let serverAddress: ServerAddress;
  let identities: CimdClientDocument[] = [];
  let registrations: AppAccess[] = [];
  let sourceNames = new Map<string, string>();
  if (process.env.NODE_ENV !== "production" && (params.demo === "atlas" || params.demo === "empty")) {
    const address = "https://pdpp.example.test";
    serverAddress = { kind: "public", address, mcpUrl: mcpEndpoint(address) };
    if (params.demo === "atlas") {
      registrations = (
        await (await import("../../apps/grants-demo-data.ts")).createAppAccessDemoDataSource().listAppAccess()
      ).data;
      identities = [
        {
          client_id: "https://pdpp.example.test/oauth/clients/cli-demo",
          client_name: "Claude Code on workstation",
          created_at: "2026-07-01T12:00:00.000Z",
          document_id: "cimd_demo_cli",
          logo_uri: null,
          object: "cimd_client_metadata_document",
          redirect_uris: ["http://localhost:3118/callback"],
          token_endpoint_auth_method: "none",
          updated_at: "2026-07-01T12:00:00.000Z",
        },
      ];
    }
  } else {
    try {
      const [address, resolvedIdentities, resolvedGrants, resolvedNames] = await Promise.all([
        loadServerAddress(),
        listCimdClientDocuments(),
        listAppAccess(),
        readServerData(optionalServerData(loadSourceNames())),
      ]);
      serverAddress = address;
      identities = resolvedIdentities.data;
      registrations = resolvedGrants.data;
      if (resolvedNames.available && resolvedNames.data) {
        sourceNames = resolvedNames.data;
      }
    } catch (err) {
      if (err instanceof ReferenceServerUnreachableError) {
        return (
          <RecordroomShellWithPalette host="this server">
            <ServerUnreachable />
          </RecordroomShellWithPalette>
        );
      }
      throw err;
    }
  }
  const targets = serverAddress.kind === "unknown"
    ? null
    : buildConnectTargets(serverAddress.address, serverAddress.mcpUrl);
  const reach = serverAddress.kind;
  const connectedApps = groupGrantAccessByApp(registrations, now, [], sourceNames)
    .filter((app) => app.state === "reading");
  const sameWifiPaused = serverAddress.kind === "unknown" ? serverAddress.sameWifiPaused : undefined;
  const selected =
    identities.find((identity) => identity.document_id === params.client_identity) ?? identities[0] ?? null;
  const notice = noticeText(params.notice);
  const otherEntries: SetupEntry[] = targets ? [
    {
      body: "Add this address as a remote server in Claude Code.",
      label: "Claude Code command",
      title: "Claude Code",
      value: targets.claudeCodeCommand,
    },
    {
      body: "Add this address as a remote server in Codex.",
      label: "Codex command",
      title: "Codex",
      value: targets.codexCommand,
    },
    {
      body: "For apps that read setup instructions first.",
      label: "Instructions URL",
      title: "Instructions",
      value: targets.agentEntrypoint,
    },
  ] : [];

  return (
    <RecordroomShellWithPalette host="this server">
      <TechnicalPage intro="Addresses and settings for whoever is helping you connect an app." title="Technical details for connecting an app" trail={navTrail("/connect-an-app", { label: "Technical details" })}>

      <div className="grid gap-2">
        {params.error ? <InlineNotice kind="error" message={REPORTED_FAILURE_WORDS} /> : null}
        {appAccessRemovalNotice(params.remove_error) ? <InlineNotice kind="error" message={appAccessRemovalNotice(params.remove_error) ?? ""} /> : null}
        {params.access_removed ? <InlineNotice kind="notice" message="Access removed." /> : null}
        {notice ? <InlineNotice kind="notice" message={notice} /> : null}
      </div>

      <Section title="Assistant address">
        {targets ? (
          <CopyRow
            body={reach === "public" ? "Copy this address into an assistant to connect it to your data." : "Use this address with an assistant on this computer."}
            label="assistant address"
            title="DataConnect address"
            value={targets.mcpUrl}
          />
        ) : sameWifiPaused !== undefined ? (
          <SameWifiPausedNotice reason={sameWifiPaused} technical />
        ) : (
          <>
            <p className="rr-g-text-small text-muted-foreground">
              {SERVER_ADDRESS_UNCHECKED}
            </p>
            <Row external href={keyStorageSetupGuide} name="Server setup guide" />
          </>
        )}
        {targets && reach === "this-computer" ? (
          <p className="rr-g-text-small text-muted-foreground">
            {SAME_COMPUTER_ADDRESS_NOTE} Set up{" "}
            <Link className="text-primary underline-offset-2 hover:underline" href="/settings/remote-access">
              Remote access
            </Link>{" "}
            to use it elsewhere.
          </p>
        ) : null}
      </Section>

      {reach === "public" ? assistantInstructions.filter((assistant) => assistant.runsOn === "internet").map((assistant) => (
        <Section key={assistant.id} title={assistant.name}>
          <ol className="rr-g-text-small list-decimal space-y-1 pl-5 text-muted-foreground" data-prose>
            {assistant.steps.map((step) => <li key={step}>{step}</li>)}
          </ol>
          {assistant.note ? <p className="rr-g-text-small text-muted-foreground">{assistant.note}</p> : null}
          {assistant.help ? <Row external href={assistant.help} name={`${assistant.name} help`} /> : null}
        </Section>
      )) : null}

      <details className="group border-y border-border py-3">
        <summary className="rr-g-text-body flex min-h-11 cursor-pointer list-none items-center gap-2 text-foreground [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden="true" className="rr-g-row__chevron group-open:rotate-90" />
          Other apps
        </summary>
        {targets ? (
          <>
            <p className="pdpp-caption text-muted-foreground">
              Use owner credentials for your own trusted tools. To connect an assistant, use the server address above and sign in when prompted.
            </p>
            <ul className="divide-y divide-border/70 border-border/70 border-y">
              {otherEntries.map((entry) => (
                <CopyRow key={entry.title} {...entry} />
              ))}
            </ul>
          </>
        ) : null}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Link
            className="rr-g-text-body text-primary underline-offset-2 hover:underline"
            href={dashboardRoutes.section.addSource}
          >
            Add a data source
          </Link>
          <Link className="rr-g-text-body text-primary underline-offset-2 hover:underline" href="/server-checks/access-for-scripts-and-tools">
            Owner credentials
          </Link>
        </div>
        <details className="mt-4 border-t border-border pt-3">
          <summary className="pdpp-label min-h-11 cursor-pointer text-muted-foreground">
            Technical details
          </summary>
          <Section title="Connection details">
            <p className="pdpp-caption text-muted-foreground">
              Use the address for ChatGPT, Claude.ai, and remote MCP clients. Browser clients use PKCE; some clients use
              the device-code flow. Claude Code adds a remote Streamable HTTP MCP server. Codex uses the same endpoint
              without a separate bearer token.
            </p>
            <p className="pdpp-caption mt-3 text-muted-foreground">
              Assistants use the OAuth flow at <code className="font-mono">/mcp</code>.{" "}
              That flow returns a scoped client token, never the owner bearer.
            </p>
          </Section>
          <Section title="Owner credentials">
            <Link
              className="rr-g-text-body mt-2 inline-block text-primary underline-offset-2 hover:underline"
              href="/server-checks/access-for-scripts-and-tools"
            >
              Manage owner credentials
            </Link>
          </Section>
        </details>
        <Section title="Stable local client identity">
          <p className="pdpp-caption mb-3 text-muted-foreground">
            Create one only when a local app needs a fixed identity. The return address must match the app’s callback.
          </p>
          <div className="grid gap-4">
            <ClientIdentityForm />
            <ClientIdentityList identities={identities} selectedId={selected?.document_id ?? null} />
          </div>
          {targets ? <SelectedIdentityCommands mcpUrl={targets.mcpUrl} selected={selected} targets={targets} /> : null}
        </Section>
      </details>

      {connectedApps.length ? (
        <Section title="Connected apps">
          <AppAccessList apps={connectedApps} language={await readPersonLanguage()} now={now} />
        </Section>
      ) : null}
      </TechnicalPage>
    </RecordroomShellWithPalette>
  );
}
