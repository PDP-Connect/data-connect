"use client"

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { CopyField } from "../components/copy-field.tsx"
import { Row } from "../components/row.tsx"
import { StateMark } from "../components/state-mark.tsx"
import { Diagnostics } from "./diagnostics.tsx"
import { useEffect, useState } from "react"
import { createDesktopPairingAction } from "./desktop-pairing-actions.ts"
import { PAIRING_CODE_FAILED, countdownLabel, secondsRemaining } from "./desktop-pairing.ts"
import { Button } from "../components/button.tsx";

interface IssuedPairing {
  code: string
  link: string
  serverOrigin: string
  serverFingerprint: string
  /** Browser-clock deadline, from the server's lifetime at receipt. */
  deadlineMs: number
}

/**
 * What the owner sees for one issued code. At zero seconds left the code and
 * link are not rendered at all: an expired secret should not sit on screen.
 */
export function DesktopPairingDisplay({
  code,
  link,
  remainingSeconds,
  serverFingerprint,
  serverOrigin,
}: {
  code: string
  link: string
  remainingSeconds: number
  serverFingerprint: string
  serverOrigin: string
}) {
  const expired = remainingSeconds <= 0

  return (
    <div className="rr-g-stack">
      <p role="status">
        {expired ? <StateMark tone="attention">{countdownLabel(remainingSeconds)}</StateMark> : <StateMark>{countdownLabel(remainingSeconds)}</StateMark>}
      </p>
      {expired ? null : (
        <>
          <CopyField label="Server address" value={serverOrigin} />
          <CopyField label="Pairing code" value={code} />
          <CopyField label="Pairing link" value={link} />
          <p className="rr-g-second">
            Server ID <span className="rr-g-value">{serverFingerprint}</span>. The desktop app shows the same ID when it connects.
          </p>
          <p>
            In the DataConnect desktop app choose Connect to a server, then
            paste the link (or the address and the code).
          </p>
        </>
      )}
    </div>
  )
}

/**
 * The "Attach a desktop app" section. The server mints the code; this holds
 * it in memory only for as long as it is valid.
 */
export function DesktopPairingSetting({ practice = false }: { practice?: boolean } = {}) {
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pairing, setPairing] = useState<IssuedPairing | null>(null)
  const [now, setNow] = useState(() => Date.now())

  const deadlineMs = pairing?.deadlineMs ?? null
  const remaining =
    pairing && deadlineMs !== null ? secondsRemaining(deadlineMs, now) : 0

  useEffect(() => {
    if (deadlineMs === null) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [deadlineMs])

  // Drop the secret from memory once it has expired; the panel keeps showing
  // the "Expired" line. Done during the render that sees the expiry, so the
  // secret is never drawn after it.
  if (pairing?.code && remaining <= 0) {
    setPairing({ ...pairing, code: "", link: "" })
  }

  async function create() {
    if (practice) { setError("This is a practice state. No computer was connected."); return }
    setBusy(true)
    setError(null)
    try {
      const result = await createDesktopPairingAction()
      if (!result.ok) {
        setError(result.message)
        return
      }
      const receivedAt = Date.now()
      setNow(receivedAt)
      setPairing({
        code: result.code,
        deadlineMs: receivedAt + result.expiresInSeconds * 1000,
        link: result.link,
        serverFingerprint: result.serverFingerprint,
        serverOrigin: result.serverOrigin,
      })
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : PAIRING_CODE_FAILED
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <Row expanded={expanded} label="pairing" name="Connect a DataConnect app on another computer" onClick={() => setExpanded(!expanded)}>
      {expanded ? (
        <div className="rr-g-stack">
          <p>Use DataConnect’s app on another computer with this data.</p>
          {error ? (
            <>
              <p role="alert">
                <StateMark tone="attention">Could not make a connection code. Try again.</StateMark>
              </p>
              <Diagnostics><pre>{error}</pre></Diagnostics>
            </>
          ) : null}
          <div>
            <Button tone="outlined" disabled={busy} onClick={() => void create()} type="button">
              {busy ? "Creating…" : "Create pairing code"}
            </Button>
          </div>
          {pairing ? (
            <DesktopPairingDisplay
              code={pairing.code}
              link={pairing.link}
              remainingSeconds={remaining}
              serverFingerprint={pairing.serverFingerprint}
              serverOrigin={pairing.serverOrigin}
            />
          ) : null}
          <p className="rr-g-second">
            A code works once and expires in 10 minutes. Paired computers appear
            under Where you’re signed in and can be signed out there.
          </p>
        </div>
      ) : null}
    </Row>
  )
}
