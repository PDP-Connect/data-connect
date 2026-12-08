// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { requireAdminConsolePage } from "../settings/owner-sessions-data.ts";
import Link from "next/link";
import { developersTrail } from "../settings/settings-trail.ts";
import { CheckPage } from "../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ReferenceServerUnreachableError } from "../lib/owner-token.ts";
import { extractReadinessInputs } from "../components/deployment-readiness-rows.ts";
import { getDeploymentDiagnostics, type DeploymentDiagnostics } from "../lib/ref-client.ts";
import { ServerChecks } from "../deployment/server-checks.tsx";
import { SupportCopy } from "../components/support-copy.tsx";
import { buildServerPractice } from "../deployment/plain-checks.ts";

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
  await requireAdminConsolePage("/server-checks");
  const params = await searchParams;
  const practice = process.env.NODE_ENV !== "production" && params.demo ? buildServerPractice(params.demo) : null;
  if (practice) return <RecordroomShellWithPalette><CheckPage technical="/server-checks/technical" title="Server checks" trail={developersTrail({ label: "Server checks" })}><ServerChecks inputs={practice.inputs} practice={practice} /></CheckPage></RecordroomShellWithPalette>;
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
        <CheckPage technicalFold={<SupportCopy kind="load_failed" />} title="Server checks" trail={developersTrail({ label: "Server checks" })}>
          <p>Server checks couldn’t load. <a href="/server-checks">Try again</a>.</p>
        </CheckPage>
      </RecordroomShellWithPalette>
    );
  }

  return (
    <RecordroomShellWithPalette>
      <CheckPage
        technical="/server-checks/technical"
        technicalFold={params.error ? <SupportCopy kind="load_failed" /> : null}
        title="Server checks"
        trail={developersTrail({ label: "Server checks" })}
      >
        {params.error ? (
          <p role="status">
            The stored data list couldn’t be rebuilt.{" "}
            <Link href="/server-checks/technical#server-diagnostics">See server diagnostics</Link>.
          </p>
        ) : null}
        {params.notice === "dataset_summary_rebuilt" ? <p role="status">The stored data list was rebuilt.</p> : null}
        <ServerChecks desktop={process.env.PDPP_MANAGED_DESKTOP_HOST === "1"} inputs={extractReadinessInputs(report)} />
      </CheckPage>
    </RecordroomShellWithPalette>
  );
}
