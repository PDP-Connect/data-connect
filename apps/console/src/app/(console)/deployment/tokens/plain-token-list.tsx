"use client"
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { IcButton, IcInput } from "@pdpp/brand-react"
import { useState } from "react"
import { useRouter } from "next/navigation"
import { revokeOwnerBearerAction } from "../../settings/owner-sessions-actions.ts"
import {
  renameOwnerTokenAction,
  revokeOwnerClientTokenAction,
  revokeOwnerTokenAction,
} from "./actions.ts"
import { madeDate, type TokenGroup, type TokenRemoval } from "./token-model.ts"
import { EmptyRows, Row, RowGroup } from "../../components/row.tsx"
import { Field } from "../../components/field.tsx"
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
    <RowGroup label="Tokens">
      {groups.length ? (
        groups.map(group => <TokenRow key={group.key} group={group} practice={practice} />)
      ) : (
        <EmptyRows note="No tokens yet." />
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
                <IcButton disabled={practice} type="submit">
                  Remove
                </IcButton>
              </form>
            ) : (
              <IcButton disabled={practice || busy} onClick={remove}>
                Remove
              </IcButton>
            )}
            <IcButton
              variant="ghost"
             
              onClick={() => setConfirm(false)}
            >
              Cancel
            </IcButton>
          </div>
        </div>
      ) : (
        <IcButton variant="ghost" onClick={() => setConfirm(true)}>
          Remove
        </IcButton>
      )}
      {error ? (
        <div role="status">
          <p>This could not be removed. Try again.</p>
          <IcButton
            variant="ghost"
            onClick={() => navigator.clipboard.writeText(error)}
          >
            Copy details for support
          </IcButton>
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
  const [show, setShow] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const [groupError, setGroupError] = useState<string | null>(null)
  const router = useRouter()
  async function removeAll() {
    try {
      for (const token of group.tokens) {
        const result = await revokeOwnerBearerAction(token.id);
        if (!result.ok) throw Error(result.message || "Removal failed");
      }
      router.refresh(); setRemove(false);
    } catch (cause) { setGroupError(cause instanceof Error ? cause.message : "Removal failed"); }
  }
  const [rename, setRename] = useState(false)
  const [remove, setRemove] = useState(false)
  const [open, setOpen] = useState(false)
  const removeLabel = group.count > 1 ? `Remove all ${group.count}` : "Remove"
  return (
    <Row
      expanded={open}
      label="token"
      name={group.name}
      onClick={() => setOpen(!open)}
      second={`Can read everything · ${madeDate(group.createdAt)}${group.count > 1 ? ` · ${group.count} tokens` : ""}`}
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
                    <IcButton disabled={practice} type="submit">
                      Save name
                    </IcButton>
                    <IcButton variant="ghost" onClick={() => setRename(false)}>
                      Cancel
                    </IcButton>
                  </div>
                </form>
              ) : null}
            </Row>
          ) : null}
          {group.count > 1 ? (
            <Row expanded={show} name={show ? "Hide them" : "Show them"} onClick={() => setShow(!show)}>
              {show ? (
                <ul className="rr-g-group__body">
                  {(showAll ? group.tokens : group.tokens.slice(0, 5)).map((token, index) => (
                    <li key={token.id}>
                      <Row
                        action={<RemoveOne token={token} name={`${group.name} token ${index + 1}`} practice={practice} />}
                        name={`Token ${index + 1}`}
                        second={madeDate(token.createdAt)}
                      />
                    </li>
                  ))}
                  {!showAll && group.tokens.length > 5 ? <li><IcButton variant="ghost" onClick={() => setShowAll(true)}>Show all {group.count}</IcButton></li> : null}
                </ul>
              ) : null}
            </Row>
          ) : null}
          {group.clientId || group.count > 1 ? (
            <Row
              expanded={remove}
              name={removeLabel}
              onClick={() => setRemove(true)}
              second={group.count > 1 ? "Anything using them stops working at once." : "Anything using it stops working at once."}
              tone="danger"
            >
              {remove && !group.clientId ? <div className="rr-g-stack" role="alertdialog" aria-label={`Remove ${group.name}`}><p>Remove all {group.count} tokens for {group.name}? Anything using them stops working at once.</p><div className="rr-g-buttons"><IcButton disabled={practice} onClick={removeAll} variant="destructive">Remove all {group.count}</IcButton><IcButton variant="ghost" onClick={() => setRemove(false)}>Cancel</IcButton></div></div> : null}
              {remove && group.clientId ? (
                <div className="rr-g-stack" role="alertdialog" aria-label={`Remove ${group.name}`}>
                  <p>Remove {group.name}? Anything using it stops working at once.</p>
                  <form action={revokeOwnerTokenAction} className="rr-g-buttons">
                    <input type="hidden" name="client_id" value={group.clientId} />
                    <IcButton disabled={practice} type="submit" variant="destructive">
                      {removeLabel}
                    </IcButton>
                    <IcButton variant="ghost" onClick={() => setRemove(false)}>
                      Cancel
                    </IcButton>
                  </form>
                </div>
              ) : null}
            </Row>
          ) : group.count === 1 && group.tokens[0] ? (
            <RemoveOne token={group.tokens[0]} name={group.name} practice={practice} />
          ) : null}
          {groupError ? <div role="status"><p>Some tokens could not be removed. Refresh this page to check before trying again.</p><IcButton variant="ghost" onClick={() => navigator.clipboard.writeText(groupError)}>Copy details for support</IcButton></div> : null}
          {group.incomplete ? (
            <p className="rr-g-second">
              Some individual tokens could not be loaded. Refresh this page to try
              again. You can still remove the whole script.
            </p>
          ) : null}
        </div>
      ) : null}
    </Row>
  )
}
