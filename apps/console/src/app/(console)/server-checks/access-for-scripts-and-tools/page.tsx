// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { SupportCopy } from "../../components/support-copy.tsx";
import { buttonClass } from "../../components/button.tsx";
import { CopyField } from "../../components/copy-field.tsx"
import { ListPage } from "../../components/page-kinds.tsx"
import { RowGroup } from "../../components/row.tsx"
import Link from "next/link"
import { unstable_rethrow } from "next/navigation"
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx"
import { takeOwnerBootstrapFlow } from "../../lib/operator-bootstrap.ts"
import { issueOwnerTokenAction } from "../../deployment/tokens/actions.ts"
import { loadTokenGroups } from "../../deployment/tokens/token-data.ts"
import { SCRIPT_ACCESS_LABEL } from "../../deployment/tokens/script-access-label.ts";
import { PlainTokenList } from "../../deployment/tokens/plain-token-list.tsx"
import { CreateTokenRow } from "../../deployment/tokens/create-token-row.tsx"
import {
  buildTokenPractice,
  tokenGroups,
  type TokenGroup,
} from "../../deployment/tokens/token-model.ts"
import { developersTrail } from "../../settings/settings-trail.ts"
import { readIsInvitedPerson } from "../../settings/admin-page-guard.ts"
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
export const dynamic = "force-dynamic"
export const metadata = { title: SCRIPT_ACCESS_LABEL }
export default async function TokensPage({
  searchParams,
}: {
  searchParams: Promise<{
    demo?: string
    flow?: string
    error?: string
    notice?: string
  }>
}) {
  const params = await searchParams
  const practice =
    process.env.NODE_ENV !== "production" && params.demo
      ? buildTokenPractice(params.demo)
      : null
  let groups: TokenGroup[]
  let inventoryFailed = false
  if (practice)
    groups = tokenGroups(practice.clients, practice.details, practice.owners)
  else {
    try { groups = await loadTokenGroups(); }
    catch (cause) { unstable_rethrow(cause); groups = []; inventoryFailed = true; }
  }
  // The technical page is about the whole server, so an invited person is not sent there. A failed role read is
  // the error page, never a guess either way.
  const showTechnical =
    practice !== null || !(await readIsInvitedPerson("/server-checks/access-for-scripts-and-tools"))
  // A new token is shown once: taking it is the last read, so a read that fails above leaves it for a retry.
  const flow =
    !practice && params.flow ? await takeOwnerBootstrapFlow(params.flow) : null
  const created = practice?.created ?? flow?.token
  return (
    <RecordroomShellWithPalette>
      <ListPage
        intro={
          <>
            Full access lets a script or tool read all your data without signing
            in. Give it only to something you run yourself. For ChatGPT, Claude
            and other apps, use{" "}
            <Link className="underline" href="/connect-an-app">
              Connect an app
            </Link>{" "}
            instead.
          </>
        }
        technical={
          showTechnical
            ? `/server-checks/access-for-scripts-and-tools/technical${params.flow ? `?flow=${encodeURIComponent(params.flow)}` : ""}`
            : undefined
        }
        title={SCRIPT_ACCESS_LABEL}
        trail={developersTrail({ label: SCRIPT_ACCESS_LABEL })}
      >
        {params.error || flow?.lastError ? (
          <div role="status">
            <p>This could not be done. Try again.</p>
            <SupportCopy kind="load_failed" />
          </div>
        ) : null}
        {["renamed", "revoked", "token_revoked"].includes(params.notice ?? "") ? (
          <p role="status">
            {params.notice === "renamed" ? "New name saved." : params.notice === "token_revoked" ? "Token removed. This script’s other tokens still work." : "Full access removed. Any approvals still work."}
          </p>
        ) : null}
        {inventoryFailed ? (
          <p role="status">
            Couldn’t check all scripts and tools with full access. <TryAgain />
          </p>
        ) : null}
        {created ? (
          <RowGroup label={flow?.name || (practice ? "Backup script" : "Your new token")}>
            <div className="rr-g-stack">
              <CopyField label="Token" value={created} />
              <p>Copy it now. You won’t see it again.</p>
              <Link className={buttonClass({ tone: "filled" })} href="/server-checks/access-for-scripts-and-tools">
                Done
              </Link>
            </div>
          </RowGroup>
        ) : null}
        <PlainTokenList add={created ? undefined : <CreateTokenRow action={issueOwnerTokenAction} practice={Boolean(practice)} />} groups={groups} practice={Boolean(practice)} />
      </ListPage>
    </RecordroomShellWithPalette>
  )
}
