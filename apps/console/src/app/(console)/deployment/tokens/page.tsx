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
import { issueOwnerTokenAction } from "./actions.ts"
import { loadTokenGroups } from "./token-data.ts"
import { SCRIPT_ACCESS_LABEL } from "./script-access-label.ts";
import { PlainTokenList } from "./plain-token-list.tsx"
import { CreateTokenRow } from "./create-token-row.tsx"
import {
  buildTokenPractice,
  tokenGroups,
  type TokenGroup,
} from "./token-model.ts"
import { developersTrail } from "../../settings/settings-trail.ts"
export const dynamic = "force-dynamic"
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
  const flow =
    !practice && params.flow ? takeOwnerBootstrapFlow(params.flow) : null
  let groups: TokenGroup[]
  let inventoryFailed = false
  if (practice)
    groups = tokenGroups(practice.clients, practice.details, practice.owners)
  else {
    try { groups = await loadTokenGroups(); }
    catch (cause) { unstable_rethrow(cause); groups = []; inventoryFailed = true; }
  }
  const created = practice?.created ?? flow?.token
  return (
    <RecordroomShellWithPalette>
      <ListPage
        intro={
          <>
            A token lets a script or tool of yours read all your data without
            signing in. Give one only to something you run yourself. For ChatGPT,
            Claude and other apps, use{" "}
            <Link className="underline" href="/connect">
              Connect an app
            </Link>{" "}
            instead.
          </>
        }
        technical={`/deployment/tokens/technical${params.flow ? `?flow=${encodeURIComponent(params.flow)}` : ""}`}
        title={SCRIPT_ACCESS_LABEL}
        trail={developersTrail({ label: SCRIPT_ACCESS_LABEL })}
      >
        {params.error || flow?.lastError ? (
          <div role="status">
            <p>This could not be done. Try again.</p>
            <SupportCopy details={params.error || flow?.lastError || ""} />
          </div>
        ) : null}
        {["renamed", "revoked", "token_revoked"].includes(params.notice ?? "") ? (
          <p role="status">
            {params.notice === "renamed" ? "Token renamed." : params.notice === "token_revoked" ? "Token removed. Other tokens on this credential still work." : "Credential revoked. Its tokens no longer work."}
          </p>
        ) : null}
        {inventoryFailed ? (
          <p role="status">
            Some tokens could not be loaded. Refresh this page to try again.
          </p>
        ) : null}
        {created ? (
          <RowGroup label={flow?.name || (practice ? "Backup script" : "Your new token")}>
            <div className="rr-g-stack">
              <CopyField label="Token" value={created} />
              <p>Copy it now. You won’t see it again.</p>
              <Link className={buttonClass({ tone: "filled" })} href="/deployment/tokens">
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
