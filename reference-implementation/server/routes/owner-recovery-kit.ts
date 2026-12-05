// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { encodeRecoveryKitV2 } from "../recovery-kit-codec.ts"
import { getStorageBackendKind } from "../postgres-storage.ts"
import { resolveCredentialEncryptionKey } from "../stores/credential-encryption.ts"
import { resolveDatabaseEncryptionKey } from "../sqlite-encryption.ts"
import { resolveReadAuthority, type ReadAuthorityDeps, type ReadAuthorityRequest } from "../read-authority.ts"
import type { OwnerLoginRateLimitRequest } from "../owner-login-rate-limit.ts"
import { type OwnerPasswordCheck, passOwnerPasswordGate } from "../owner-password-check.ts"
import type { MiddlewareHandler, RouteArg } from "./_route-contract.ts"

interface RouteRequest {
  readonly body?: unknown
  readonly headers?: OwnerLoginRateLimitRequest["headers"]
}

interface RouteResponse {
  json: (body: unknown) => unknown
  setHeader?: (name: string, value: string) => unknown
  status: (code: number) => RouteResponse
}

type RouteHandler = (req: RouteRequest, res: RouteResponse) => unknown | Promise<unknown>

interface AppLike {
  post: (path: string, ...args: RouteArg<RouteHandler>[]) => AppLike
}

export type { OwnerPasswordCheck } from "../owner-password-check.ts"

export interface ServerRecoveryKitExporter {
  exportCode: () => string
}

export interface ServerRecoveryKitExporterOptions {
  env?: NodeJS.ProcessEnv
  getStorageBackend?: () => string
}

/**
 * The database key the server's recovery kit carries: the SQLite key when the server stores data in SQLite
 * with an encryption key set, otherwise none (PostgreSQL has no key in the kit). One rule for the kit itself
 * and for what an invite page may say about it.
 */
export function recoveryKitDatabaseKey(
  env: NodeJS.ProcessEnv = process.env,
  getStorageBackend: () => string = getStorageBackendKind,
): string | null {
  return getStorageBackend() === "sqlite" ? resolveDatabaseEncryptionKey(env.PDPP_DATABASE_ENCRYPTION_KEY) : null
}

export function createServerRecoveryKitExporter({
  env = process.env,
  getStorageBackend = getStorageBackendKind,
}: ServerRecoveryKitExporterOptions = {}): ServerRecoveryKitExporter {
  return {
    exportCode() {
      const credentialEncryptionKey = resolveCredentialEncryptionKey(env)
      if (!credentialEncryptionKey) {
        throw new Error("Credential encryption key is not configured; no server recovery kit can be exported.")
      }
      const databaseEncryptionKey = recoveryKitDatabaseKey(env, getStorageBackend)
      return encodeRecoveryKitV2({ credentialEncryptionKey, databaseEncryptionKey })
    },
  }
}

export interface MountOwnerRecoveryKitContext {
  exporter: ServerRecoveryKitExporter
  handleError: (res: unknown, err: unknown) => void
  /** Re-asks for the password before every export; see POST contract below. Runs after `requireAdmin`. */
  ownerPassword: OwnerPasswordCheck
  /** Admin-only gate: an admin's own sign-in, no password (the re-ask above is the second gate). */
  requireAdmin: MiddlewareHandler
}

export async function recoveryKitAdminRefusal(
  deps: ReadAuthorityDeps,
  req: ReadAuthorityRequest,
  verifyProof: (person: NonNullable<Awaited<ReturnType<ReadAuthorityDeps["people"]["findBySubject"]>>>) => Promise<boolean>,
) {
  if (req.tokenInfo && req.tokenInfo.pdpp_token_kind !== "owner") {
    return { status: 403, code: "permission_error", message: "Owner token required." }
  }
  const answer = await resolveReadAuthority(deps, { source: "request", purpose: "person_data", req })
  if (!answer.ok) return answer.refusal
  if (answer.authority.access !== "own_data" || !["person_session", "person_token"].includes(answer.authority.reader.kind)) {
    return { status: 403, code: "server_pages_need_session", message: "Server pages need an admin's own sign-in." }
  }
  const person = await deps.people.findBySubject(answer.authority.dataOwner)
  if (!person || person.removedAt !== null) return { status: 401, code: "person_removed", message: "This person was removed." }
  if (!person.isAdmin) return { status: 403, code: "not_admin", message: "Only an admin can open server pages." }
  if (!(await verifyProof(person))) return { status: 403, code: "fresh_proof_required", message: "Enter your current password to export recovery keys." }
  return null
}

export function mountOwnerRecoveryKit(app: AppLike, ctx: MountOwnerRecoveryKitContext): void {
  app.post(
    "/v1/owner/recovery-kit/export",
    ctx.requireAdmin,
    async (req: RouteRequest, res: RouteResponse) => {
      try {
        if (!(await passOwnerPasswordGate(ctx.ownerPassword, req, res))) return
        const code = ctx.exporter.exportCode()
        res.json({ data: { code }, object: "recovery_kit_export" })
      } catch (err) {
        ctx.handleError(res, err)
      }
    }
  )
}
