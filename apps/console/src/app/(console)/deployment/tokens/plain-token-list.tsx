"use client"
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { countWords, formatCount } from "@pdpp/display/plain-words";
import { PendingButton } from "../../components/pending-button.tsx";
import { IcInput } from "@pdpp/brand-react";
import { useRef, useState } from "react"
import { useRouter } from "next/navigation"
import { revokeOwnerBearerAction } from "../../settings/owner-sessions-actions.ts"
import {
  renameOwnerTokenAction,
  revokeOwnerClientTokenAction,
  revokeOwnerClientTokenResultAction,
  revokeOwnerTokenAction,
} from "./actions.ts"
import { usePersonDate } from "../../history/person-date-context.tsx"
import { useViewerTimeZone } from "../../explore/use-viewer-time-zone.ts"
import { madeDate, type TokenGroup, type TokenRemoval } from "./token-model.ts"
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx"
import { Field } from "../../components/field.tsx"
import { Button } from "../../components/button.tsx";
import { TryAgain } from "@/app/(console)/components/try-again.tsx";
export function PlainTokenList({
  groups,
  practice = false,
  add,
}: {
  groups: TokenGroup[]
  practice?: boolean
  /** The list's add row, last (GRAMMAR.md 8). */
  add?: React.ReactNode
}) {
  return (
    <RowGroup label="Scripts and tools">
      {groups.length ? (
        groups.map(group => <TokenRow key={group.key} group={group} practice={practice} />)
      ) : (
        <EmptyRows note="No script or tool has full access yet." />
      )}
      {add}
    </RowGroup>
  )
}
function RemoveOne({
  token,
  name,
  practice,
}: {
  token: TokenRemoval
  name: string
  practice: boolean
}) {
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const router = useRouter()
  async function remove() {
    setBusy(true)
    try {
      const result = await revokeOwnerBearerAction(token.id)
      if (!result.ok) {
        setError(result.message || "Removal failed")
        return
      }
      router.refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Removal failed")
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="rr-g-stack">
      {confirm ? (
        <div className="rr-g-stack" role="alertdialog" aria-label={`Remove ${name}`}>
          <p>Remove {name}? Anything using it stops working at once.</p>
          <div className="rr-g-buttons">
            {token.clientId ? (
              <form action={revokeOwnerClientTokenAction}>
                <input type="hidden" name="client_id" value={token.clientId} />
                <input type="hidden" name="token_id_public" value={token.id} />
                <PendingButton tone="filled" disabled={practice} type="submit" pendingLabel="Removing…">
                  Remove
                </PendingButton>
              </form>
            ) : (
              <Button tone="filled" disabled={practice || busy} onClick={remove}>
                Remove
              </Button>
            )}
            <Button tone="outlined"

              onClick={() => setConfirm(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : (
        <Button tone="outlined" onClick={() => setConfirm(true)}>
          Remove
        </Button>
      )}
      {error ? (
        <div role="status">
          <p>This could not be removed. Try again.</p>
          <Button tone="outlined"
            onClick={() => navigator.clipboard.writeText(error)}
          >
            Copy details for support
          </Button>
        </div>
      ) : null}
    </div>
  )
}
function TokenRow({
  group,
  practice,
}: {
  group: TokenGroup
  practice: boolean
}) {
  const zone = useViewerTimeZone(0)
  const { language } = usePersonDate()
  const [show, setShow] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [groupError, setGroupError] = useState<string | null>(null)
  const [removingAll, setRemovingAll] = useState(false)
  // Keys already removed in this row: a retry after a partial failure (or
  // before the refresh lands) must not re-request them and then report
  // them as remaining when the repeat request fails.
  const removedIds = useRef(new Set<string>())
  const router = useRouter()
  async function removeAll() {
    if (removingAll) return
    setRemovingAll(true)
    try {
    // Bulk removal is the single Remove repeated per key: a key with a
    // registered app goes through the per-token client revoke, a key
    // without one through the bearer revoke. (Posting only the client_id
    // to the whole-client action never sent a request for unregistered
    // keys, so they silently survived "Remove all".) Attempt every key,
    // then name any that remain.
    const remaining: string[] = [];
    const details: string[] = [];
    for (const [index, token] of group.tokens.entries()) {
      if (removedIds.current.has(token.id)) continue;
      const name = `${group.name} token ${index + 1}`;
      try {
        const result = token.clientId
          ? await revokeOwnerClientTokenResultAction(token.clientId, token.id)
          : await revokeOwnerBearerAction(token.id);
        if (result.ok) {
          removedIds.current.add(token.id);
        } else {
          remaining.push(name);
          details.push(`${name}: ${result.message || "Removal failed"}`);
        }
      } catch (cause) {
        remaining.push(name);
        details.push(`${name}: ${cause instanceof Error ? cause.message : "Removal failed"}`);
      }
    }
    router.refresh();
    if (remaining.length) {
      setGroupError(
        `These keys were not removed and still work: ${remaining.join(", ")}.\n${details.join("\n")}`,
      );
    } else {
      setGroupError(null);
      setRemove(false);
    }
    } finally {
      setRemovingAll(false)
    }
  }
  const [rename, setRename] = useState(false)
  const [remove, setRemove] = useState(false)
  const [open, setOpen] = useState(false)
  const multiple = group.count > 1
  const removeLabel = multiple ? `Remove all ${formatCount(group.count, language)}` : "Remove"
  return (
    <Row
      expanded={open}
      label="token"
      name={group.name}
      onClick={() => setOpen(!open)}
      second={`Can read everything · ${madeDate(group.createdAt, zone, language)}${multiple ? ` · ${countWords(group.count, { one: "token", other: "tokens" }, language)}` : ""}`}
    >
      {open ? (
        <div className="rr-g-group__body">
          {group.clientId ? (
            <Row name="Rename" onClick={() => setRename(!rename)} second="The name shown in DataConnect" expanded={rename}>
              {rename ? (
                <form action={renameOwnerTokenAction} className="rr-g-form">
                  <input type="hidden" name="client_id" value={group.clientId} />
                  <Field id={`rename-${group.key}`} label={`Name for ${group.name}`}>
                    <IcInput id={`rename-${group.key}`} name="client_name" defaultValue={group.name} required />
                  </Field>
                  <div className="rr-g-form__submit">
                    <PendingButton tone="filled" disabled={practice} type="submit" pendingLabel="Saving…">
                      Save name
                    </PendingButton>
                    <Button tone="outlined" onClick={() => setRename(false)}>
                      Cancel
                    </Button>
                  </div>
                </form>
              ) : null}
            </Row>
          ) : null}
          {multiple ? (
            <Row expanded={show} name={show ? "Hide them" : "Show them"} onClick={() => setShow(!show)}>
              {show ? (
                <ul className="rr-g-group__body">
                  {(showAll ? group.tokens : group.tokens.slice(0, 5)).map((token, index) => (
                    <li key={token.id}>
                      <Row
                        action={<RemoveOne token={token} name={`${group.name} token ${index + 1}`} practice={practice} />}
                        name={`Token ${index + 1}`}
                        second={madeDate(token.createdAt, zone, language)}
                      />
                    </li>
                  ))}
                  {!showAll && group.tokens.length > 5 ? <li><Button tone="outlined" onClick={() => setShowAll(true)}>Show all {group.count}</Button></li> : null}
                </ul>
              ) : null}
            </Row>
          ) : null}
          {group.clientId || multiple ? (
            <Row
              expanded={remove}
              name={removeLabel}
              onClick={() => setRemove(true)}
              second={multiple ? "Anything using them stops working at once." : "Anything using it stops working at once."}
              tone="danger"
            >
              {remove && !(group.clientId && group.incomplete) ? <div className="rr-g-stack" role="alertdialog" aria-label={`Remove ${group.name}`}><p>Remove all {group.count} tokens for {group.name}? Anything using them stops working at once.</p><div className="rr-g-buttons"><Button tone="danger" disabled={practice || removingAll} onClick={removeAll}>Remove all {group.count}</Button><Button tone="outlined" onClick={() => setRemove(false)}>Cancel</Button></div></div> : null}
              {remove && group.clientId && group.incomplete ? (
                <div className="rr-g-stack" role="alertdialog" aria-label={`Remove ${group.name}`}>
                  <p>Remove {group.name}? Anything using it stops working at once.</p>
                  <form action={revokeOwnerTokenAction} className="rr-g-buttons">
                    <input type="hidden" name="client_id" value={group.clientId} />
                    <PendingButton tone="danger" disabled={practice} type="submit" pendingLabel="Working…">
                      {removeLabel}
                    </PendingButton>
                    <Button tone="outlined" onClick={() => setRemove(false)}>
                      Cancel
                    </Button>
                  </form>
                </div>
              ) : null}
            </Row>
          ) : group.count === 1 && group.tokens[0] ? (
            <RemoveOne token={group.tokens[0]} name={group.name} practice={practice} />
          ) : null}
          {groupError ? <div role="status"><p>{groupError.split("\n")[0]}</p><TryAgain /><Button tone="outlined" onClick={() => navigator.clipboard.writeText(groupError)}>Copy details for support</Button></div> : null}
          {group.incomplete ? (
            <>
            <p className="rr-g-second">
              Some individual tokens could not be loaded. You can still remove the whole script.
            </p>
            <TryAgain />
            </>
          ) : null}
        </div>
      ) : null}
    </Row>
  )
}
