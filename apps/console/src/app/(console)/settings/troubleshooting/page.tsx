// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { settingsTrail } from "../settings-trail.ts";
import { requireAdminConsolePage } from "../admin-page-guard.ts";
import { CheckPage } from "../../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "@/app/(console)/components/recordroom-shell-with-palette.tsx";
import { ReferenceServerUnreachableError } from "../../lib/owner-token.ts";
import { extractReadinessInputs } from "../../components/deployment-readiness-rows.ts";
import { getDatasetSummary, getDeploymentDiagnostics, type DeploymentDiagnostics } from "../../lib/ref-client.ts";
import { ServerChecks } from "../../deployment/server-checks.tsx";
import { SupportCopy } from "../../components/support-copy.tsx";
import { buildServerPractice } from "../../deployment/plain-checks.ts";
import { getProductIdentity } from "../../lib/product-identity.ts";
import { Row, RowGroup } from "../../components/row.tsx";
import { loadStorage } from "../people/people-data.ts";
import { desktopRestartOffer } from "../desktop-restart.ts";
import { RemoteAccessSetting } from "../remote-access-setting.tsx";
import { TroubleshootingChecks } from "./troubleshooting-checks.tsx";
import { spaceUsedWords } from "../space-used-words.ts";
import { personDateWithYear } from "@pdpp/display/date-words";

export const dynamic = "force-dynamic";
export const metadata = { title: "Troubleshooting" };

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
  if (practice) return <RecordroomShellWithPalette><CheckPage technical="/server-checks/technical" title="Troubleshooting" trail={settingsTrail("Troubleshooting")}><ServerChecks inputs={practice.inputs} practice={practice} /></CheckPage></RecordroomShellWithPalette>;
  await requireAdminConsolePage("/settings/troubleshooting");
  const identity = getProductIdentity();
  const datasetPromise = getDatasetSummary().catch((error: unknown) => {
    if (error instanceof ReferenceServerUnreachableError) return null;
    throw error;
  });
  const storagePromise = loadStorage().catch((error: unknown) => {
    if (error instanceof ReferenceServerUnreachableError) return null;
    throw error;
  });
  let report: DeploymentDiagnostics | null = null;
  let unreachable = false;
  try {
    report = await getDeploymentDiagnostics();
  } catch (err) {
    if (err instanceof ReferenceServerUnreachableError) {
      unreachable = true;
    } else {
      throw err;
    }
  }

  const [storage, dataset] = await Promise.all([storagePromise, datasetPromise]);
  const computedAt = dataset?.projection?.computed_at ?? dataset?.computed_at;
  const activeSummary = dataset?.projection?.rebuild_status === "running" || dataset?.projection?.state === "rebuilding" || dataset?.projection?.state === "refreshing";
  const storageWords = storage === null ? "Couldn’t read the storage size." : spaceUsedWords(storage.serverStorageBytes ?? null, storage.serverMeasuredAt);
  const running = <RowGroup label="What is running"><Row name="DataConnect" second={identity.version} /><Row name={identity.protocolName} second="Protocol" /></RowGroup>;
  const restart = desktopRestartOffer();
  const history = report?.history_upgrade;
  const measurements = (
    <RowGroup label="Measuring and rebuilding">
      <Row name="Server storage" href="/settings/storage" time={storageWords} />
      <Row name="Storage list" second={<>{activeSummary ? "Measuring now. " : null}{computedAt ? <>Last completed <time dateTime={computedAt}>{personDateWithYear(computedAt.slice(0, 10), "en", false)}</time>.</> : "No completed measurement reported."}</>} />
      {report?.lexical.index.backfill_progress ? <Row name="Text search" second="Rebuilding the search index." /> : null}
      {report?.semantic.index.backfill_progress ? <Row name="Semantic search" second="Rebuilding the search index." /> : null}
      {history ? <Row name="Older history" second={history.state === "running" ? `Updating to the current format. ${history.percent}% done.` : <>Updated to the current format{history.completed_at ? <> on <time dateTime={history.completed_at}>{personDateWithYear(history.completed_at.slice(0, 10), "en", false)}</time></> : null}.</>} /> : null}
    </RowGroup>
  );
  if (unreachable || !report) {
    return (
      <RecordroomShellWithPalette>
        <CheckPage title="Troubleshooting" trail={settingsTrail("Troubleshooting")}>
          {running}
          <RowGroup label="Remote access"><RemoteAccessSetting appVersion={identity.version} restart={restart} technical /></RowGroup>
          {measurements}
          <p>The checks couldn’t load. <a href="/settings/troubleshooting">Check again</a>.</p>
          <SupportCopy kind="load_failed" />
        </CheckPage>
      </RecordroomShellWithPalette>
    );
  }

  return (
    <RecordroomShellWithPalette>
      <CheckPage
        technical="/server-checks/technical"
        title="Troubleshooting"
        trail={settingsTrail("Troubleshooting")}
      >
        {params.error ? (
          <p role="status">
            The stored data list couldn’t be rebuilt.{" "}
            <Link href="/server-checks/technical#server-diagnostics">See server diagnostics</Link>.
          </p>
        ) : null}
        {params.notice === "dataset_summary_rebuilt" ? <p role="status">The stored data list was rebuilt.</p> : null}
        {params.error ? <SupportCopy kind="load_failed" /> : null}
        {running}
        <TroubleshootingChecks appVersion={identity.version} desktop={process.env.PDPP_MANAGED_DESKTOP_HOST === "1"} inputs={extractReadinessInputs(report)} restart={restart}>
          {measurements}
          {/* The error's support button replaces the general one. */}
          {params.error ? null : <SupportCopy kind="technical_details" />}
        </TroubleshootingChecks>
      </CheckPage>
    </RecordroomShellWithPalette>
  );
}
