// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { CheckPage } from "../components/page-kinds.tsx";
import { Row, RowGroup } from "../components/row.tsx";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ReferenceServerUnreachableError } from "../lib/owner-token.ts";
import { extractReadinessInputs } from "../components/deployment-readiness-rows.ts";
import { getDeploymentDiagnostics, type DeploymentDiagnostics } from "../lib/ref-client.ts";
import { ServerChecks } from "./server-checks.tsx";
import { SupportCopy } from "../components/support-copy.tsx";
import { buildServerPractice } from "./plain-checks.ts";
import { settingsTrail } from "../settings/settings-trail.ts"

export const dynamic = "force-dynamic";

interface DeploymentPageParams {
  demo?: string;
  error?: string;
  notice?: string;
}

// Operator-facing diagnostics for the reference deployment. Not a PDPP
// protocol surface — this page consumes /_ref/deployment and renders the
// report the RS already redacted. The goal is "why isn't retrieval working"
// answered in one glance, without the operator reading logs or SSHing in.
//
// Spec: openspec/changes/make-semantic-retrieval-operational/
//       specs/reference-implementation-architecture/spec.md
export default async function DeploymentPage({ searchParams }: { searchParams: Promise<DeploymentPageParams> }) {
  const params = await searchParams;
  const practice = process.env.NODE_ENV !== "production" && params.demo ? buildServerPractice(params.demo) : null;
  if (practice) return <RecordroomShellWithPalette><CheckPage technical="/deployment/technical" title="Server checks" trail={settingsTrail("Server checks")}><ServerChecks inputs={practice.inputs} practice={practice} /><ServerSettingsRows /></CheckPage></RecordroomShellWithPalette>;
  let report: DeploymentDiagnostics | null = null;
  let unreachable = false;
  let loadError = "Server checks could not be loaded";
  try {
    report = await getDeploymentDiagnostics();
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      unreachable = true;
      loadError = err.message;
    } else {
      throw err;
    }
  }

  if (unreachable || !report) {
    return (
      <RecordroomShellWithPalette>
        <CheckPage title="Server checks" trail={settingsTrail("Server checks")}><p>This could not be loaded. <Link href="/deployment">Try again</Link>.</p><SupportCopy details={loadError} /></CheckPage>
      </RecordroomShellWithPalette>
    );
  }

  return (
    <RecordroomShellWithPalette>
      <CheckPage technical="/deployment/technical" title="Server checks" trail={settingsTrail("Server checks")}>
        {params.error ? <div role="status"><p>This could not be completed. Try again from Technical details.</p><SupportCopy details={params.error} /></div> : null}
        {params.notice === "dataset_summary_rebuilt" ? <p role="status">The stored data list was rebuilt.</p> : null}
        <ServerChecks desktop={process.env.PDPP_MANAGED_DESKTOP_HOST === "1"} inputs={extractReadinessInputs(report)} />
        <ServerSettingsRows />
      </CheckPage>
    </RecordroomShellWithPalette>
  );
}

/** The two pages Server leads to, as rows. */
function ServerSettingsRows() {
  return (
    <nav aria-label="Server settings">
      <RowGroup>
        <Row href="/deployment/provider-apps" name="Sign-in apps for data sources" />
        <Row href="/deployment/tokens" name="Tokens for scripts and tools" />
      </RowGroup>
    </nav>
  );
}
