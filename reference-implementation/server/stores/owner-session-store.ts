// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { accessTokenFingerprint } from "../../lib/access-token-id.ts";
import { getDb } from "../db.ts";
import { isPostgresStorageBackend, postgresQuery, withPostgresTransaction } from "../postgres-storage.ts";
import {
  lockOwnerPasswordVerifierRevision,
  ownerPasswordVerifierRevision,
} from "./owner-password-verifier-store.ts";
import { activePersonWhere, forPostgres } from "./people-store.ts";
import type { OwnerBearerSummary, OwnerSessionRecord, OwnerSessionStore } from "../owner-session.ts";
import { CONSOLE_OWNER_CLIENT_ID, LEGACY_POLYFILL_OWNER_CLIENT_ID, LEGACY_POLYFILL_OWNER_DEFAULT_NAME, LEGACY_POLYFILL_OWNER_KEY_LABEL } from "../reference-local-defaults.ts";
import { zoneStoredUtcTimestamp } from "../utc-timestamp.ts";

interface SessionRow {
  created_at: number | string;
  device_key: string | null;
  expires_at: number | string;
  id_hash: string;
  ip_address: string | null;
  label: string;
  last_seen_at: number | string;
  revoked_at: number | string | null;
  session_id: string;
  subject_id: string;
  user_agent: string | null;
}

interface OwnerBearerRow {
  client_id: string | null;
  client_name: string | null;
  created_at: string;
  expires_at: string | null;
  internal_owner_bearer: boolean | number;
  owner_session_expires_at: number | string | null;
  token_id: string;
}

interface VerifierFenceRow {
  verifier_json: string;
}

/** Session admission requires its person to exist and be active. Same SQL on both backends. */
const HAS_ACTIVE_PERSON =
  `EXISTS (SELECT 1 FROM people p WHERE p.subject_id = owner_sessions.subject_id AND ${activePersonWhere("p")})`;

function toSessionRecord(row: SessionRow): OwnerSessionRecord {
  return {
    idHash: row.id_hash,
    publicId: row.session_id,
    sub: row.subject_id,
    iat: Number(row.created_at),
    exp: Number(row.expires_at),
    label: row.label,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
    deviceKey: row.device_key,
    lastSeenAt: Number(row.last_seen_at),
    revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
  };
}

function publicBearerId(tokenId: string): string {
  return `tok_${accessTokenFingerprint(tokenId)}`;
}

function effectiveBearerExpiry(row: OwnerBearerRow): number {
  const tokenExpiry = row.expires_at === null ? Infinity : Date.parse(row.expires_at);
  return row.owner_session_expires_at === null
    ? tokenExpiry
    : Math.min(tokenExpiry, Number(row.owner_session_expires_at) * 1000);
}

function projectBearer(row: OwnerBearerRow): OwnerBearerSummary {
  const expiry = effectiveBearerExpiry(row);
  return {
    id: publicBearerId(row.token_id),
    ...(row.client_id ? { clientId: row.client_id } : {}),
    // The mark that the server set decides, not the client id.
    ...(!row.internal_owner_bearer ? {} : row.client_id === CONSOLE_OWNER_CLIENT_ID ? { ownPages: true } : { internal: true }),
    label: row.client_id === LEGACY_POLYFILL_OWNER_CLIENT_ID && (!row.client_name || row.client_name === LEGACY_POLYFILL_OWNER_DEFAULT_NAME)
      ? LEGACY_POLYFILL_OWNER_KEY_LABEL
      : row.client_name || row.client_id || "Command line app",
    createdAt: zoneStoredUtcTimestamp(row.created_at),
    expiresAt: row.owner_session_expires_at === null ? zoneStoredUtcTimestamp(row.expires_at) : new Date(expiry).toISOString(),
  };
}

function selectOwnerBearerSql(consoleSession = false, requireConsoleOwnerSessionBinding = false): string {
  const sessionJoin = `LEFT JOIN owner_sessions AS s
          ON s.id_hash = t.owner_session_id_hash AND s.subject_id = t.subject_id AND s.revoked_at IS NULL`;
  const hasSession = "(t.owner_session_id_hash IS NULL OR s.id_hash IS NOT NULL)";
  const postgres = isPostgresStorageBackend();
  // A concurrent older writer can still create a NULL-bound Console row after migration.
  const consoleBindingFilter = requireConsoleOwnerSessionBinding
    ? `AND (t.client_id IS NULL OR t.client_id <> '${CONSOLE_OWNER_CLIENT_ID}' OR t.owner_session_id_hash IS NOT NULL)`
    : "";
  const sessionFilter = !consoleSession ? "" : postgres
    ? "AND t.client_id = $2 AND t.owner_session_id_hash IS NOT DISTINCT FROM $3"
    : "AND t.client_id = ? AND t.owner_session_id_hash IS ?";
  return postgres
    ? `SELECT t.token_id, t.client_id, t.created_at, t.expires_at, t.internal_owner_bearer, s.expires_at AS owner_session_expires_at,
              COALESCE(NULLIF(o.metadata_json->>'client_name', ''), NULLIF(o.metadata_json->>'name', '')) AS client_name
         FROM tokens AS t
         LEFT JOIN oauth_clients AS o ON o.client_id = t.client_id
         ${sessionJoin}
        WHERE t.subject_id = $1 AND t.token_kind = 'owner' AND t.revoked = FALSE AND ${hasSession}
          ${consoleBindingFilter} ${sessionFilter}
        ORDER BY t.created_at::timestamp DESC`
    : `SELECT t.token_id, t.client_id, t.created_at, t.expires_at, t.internal_owner_bearer, s.expires_at AS owner_session_expires_at,
              COALESCE(NULLIF(json_extract(o.metadata_json, '$.client_name'), ''), NULLIF(json_extract(o.metadata_json, '$.name'), '')) AS client_name
         FROM tokens AS t
         LEFT JOIN oauth_clients AS o ON o.client_id = t.client_id
         ${sessionJoin}
        WHERE t.subject_id = ? AND t.token_kind = 'owner' AND t.revoked = 0 AND ${hasSession}
          ${consoleBindingFilter} ${sessionFilter}
        ORDER BY julianday(t.created_at) DESC`;
}

/**
 * A link made before links carried a client has none. The service has just signed this person in under the active
 * client, and the subject it proved is the one on the link, so the link is that client's: say so, in the write that makes
 * the session. It touches only a link that still has no client, still belongs to this person and still names the
 * subject the service proved. Should the active client have changed meanwhile, the subquery finds none and the link
 * keeps none.
 */
function provenLinkStamp([revision, issuer, oidcSubject, personSubject]: string[]): string {
  return `UPDATE people_oidc_identities SET client_id = (
      SELECT c.client_id FROM people_oidc_config c
      WHERE c.slot = 'active' AND c.revision = ${revision} AND c.issuer = people_oidc_identities.issuer
    )
    WHERE issuer = ${issuer} AND oidc_subject = ${oidcSubject} AND client_id IS NULL
      AND person_id = (SELECT p.person_id FROM people p WHERE p.subject_id = ${personSubject})`;
}

function providerLinkQuery([revision, issuer, oidcSubject, personSubject]: string[]): string {
  return `SELECT 1 FROM people_oidc_config c
    JOIN people_oidc_identities i ON i.issuer = c.issuer AND i.client_id = c.client_id
    JOIN people p ON p.person_id = i.person_id
    WHERE c.slot = 'active' AND c.revision = ${revision} AND i.issuer = ${issuer}
      AND i.oidc_subject = ${oidcSubject} AND p.subject_id = ${personSubject}`;
}

export async function isCurrentConsoleBearer(
  subjectId: string,
  sessionIdHash: string | null,
  publicId: string,
): Promise<boolean> {
  const args = [subjectId, CONSOLE_OWNER_CLIENT_ID, sessionIdHash];
  const sql = selectOwnerBearerSql(true);
  const rows = isPostgresStorageBackend()
    ? (await postgresQuery<OwnerBearerRow>(sql, args)).rows
    : getDb().prepare(sql).all<OwnerBearerRow>(...args);
  const now = Date.now();
  return rows.some(row => effectiveBearerExpiry(row) > now && publicBearerId(row.token_id) === publicId);
}

interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

/** Runs the statements in order in one transaction, and returns how many rows the last one changed. */
async function runTogether(statements: readonly Statement[]): Promise<number> {
  let changed = 0;
  if (isPostgresStorageBackend()) {
    return await withPostgresTransaction(async (client) => {
      for (const { params, sql } of statements) changed = (await client.query(forPostgres(sql), [...params])).rowCount ?? 0;
      return changed;
    });
  }
  return getDb()
    .transaction(() => {
      for (const { params, sql } of statements) changed = getDb().prepare(sql).run(...params).changes;
      return changed;
    })
    .immediate();
}

/**
 * Ends the marks of all a person's known browsers. It goes with every sign-out of a device from their account: a browser
 * that stays signed in gets a new mark when it is next used. It comes before the sessions, because `createSession`
 * locks the person's row first too.
 */
const END_BROWSER_MARKS = "UPDATE people SET known_browser_revision = known_browser_revision + 1 WHERE subject_id = ?";

function createDatabaseOwnerSessionStore(): OwnerSessionStore {
  return {
    async createSession(record, expectedCredentialRevision, providerProof): Promise<boolean> {
      if (isPostgresStorageBackend()) {
        return await withPostgresTransaction(async (client) => {
          // Match the password-change lock order, then hold the person's row
          // until the session write commits. Pause or removal can then revoke it.
          if (expectedCredentialRevision !== undefined) await lockOwnerPasswordVerifierRevision(client);
          if (providerProof) {
            // Activation excludes writers of the config before taking People locks.
            await client.query("LOCK TABLE people_oidc_config IN ROW EXCLUSIVE MODE");
          }
          const person = await client.query(`SELECT 1 FROM people WHERE subject_id = $1 AND ${activePersonWhere()} FOR NO KEY UPDATE`, [record.sub]);
          if (person.rows.length === 0) return false;
          if (providerProof) {
            await client.query(provenLinkStamp(["$1", "$2", "$3", "$4"]), [
              providerProof.revision, providerProof.issuer, providerProof.subject, record.sub,
            ]);
            const link = await client.query(providerLinkQuery(["$1", "$2", "$3", "$4"]), [
              providerProof.revision, providerProof.issuer, providerProof.subject, record.sub,
            ]);
            if (!link.rowCount) return false;
          }
          if (expectedCredentialRevision !== undefined) {
            const row = (
              await client.query<VerifierFenceRow>(
                `SELECT verifier_json FROM people WHERE subject_id = $1 AND verifier_json IS NOT NULL AND ${activePersonWhere()} FOR UPDATE`,
                [record.sub]
              )
            ).rows[0];
            if (!row || ownerPasswordVerifierRevision(row.verifier_json) !== expectedCredentialRevision) return false;
          }
          await client.query(
            `INSERT INTO owner_sessions(id_hash, session_id, subject_id, device_key, label, user_agent, ip_address, created_at, expires_at, last_seen_at, revoked_at)
           VALUES($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NULL)
           ON CONFLICT(subject_id, device_key) DO UPDATE SET
             id_hash = EXCLUDED.id_hash, label = EXCLUDED.label, user_agent = EXCLUDED.user_agent,
             ip_address = EXCLUDED.ip_address, created_at = EXCLUDED.created_at,
             expires_at = EXCLUDED.expires_at, last_seen_at = EXCLUDED.last_seen_at, revoked_at = NULL`,
            [record.idHash, record.publicId, record.sub, record.deviceKey, record.label, record.userAgent, record.ipAddress, record.iat, record.exp, record.lastSeenAt]
          );
          return true;
        });
      }
      return getDb()
        .transaction(() => {
          if (!getDb().prepare(`SELECT 1 AS found FROM people WHERE subject_id = ? AND ${activePersonWhere()}`).get(record.sub)) return false;
          if (providerProof) {
            getDb().prepare(provenLinkStamp(["?", "?", "?", "?"])).run(
              providerProof.revision, providerProof.issuer, providerProof.subject, record.sub,
            );
          }
          if (providerProof && !getDb().prepare(providerLinkQuery(["?", "?", "?", "?"])).get(
            providerProof.revision, providerProof.issuer, providerProof.subject, record.sub,
          )) return false;
          if (expectedCredentialRevision !== undefined) {
            const row = getDb()
              .prepare(`SELECT verifier_json FROM people WHERE subject_id = ? AND verifier_json IS NOT NULL AND ${activePersonWhere()}`)
              .get<VerifierFenceRow>(record.sub);
            if (!row || ownerPasswordVerifierRevision(row.verifier_json) !== expectedCredentialRevision) return false;
          }
          getDb()
          .prepare(
            `INSERT INTO owner_sessions(id_hash, session_id, subject_id, device_key, label, user_agent, ip_address, created_at, expires_at, last_seen_at, revoked_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
             ON CONFLICT(subject_id, device_key) DO UPDATE SET
               id_hash = excluded.id_hash, label = excluded.label, user_agent = excluded.user_agent,
               ip_address = excluded.ip_address, created_at = excluded.created_at,
               expires_at = excluded.expires_at, last_seen_at = excluded.last_seen_at, revoked_at = NULL`
          )
            .run(record.idHash, record.publicId, record.sub, record.deviceKey, record.label, record.userAgent, record.ipAddress, record.iat, record.exp, record.lastSeenAt);
          return true;
        })
        .immediate();
    },
    // A session is admitted only while its person exists and has not been removed.
    async readSession(idHash, nowSeconds): Promise<OwnerSessionRecord | null> {
      const row = isPostgresStorageBackend()
        ? (await postgresQuery<SessionRow>(
            `SELECT * FROM owner_sessions WHERE id_hash = $1 AND revoked_at IS NULL AND expires_at > $2 AND ${HAS_ACTIVE_PERSON}`,
            [idHash, nowSeconds]
          )).rows[0]
        : getDb()
            .prepare(`SELECT * FROM owner_sessions WHERE id_hash = ? AND revoked_at IS NULL AND expires_at > ? AND ${HAS_ACTIVE_PERSON}`)
            .get<SessionRow>(idHash, nowSeconds);
      return row ? toSessionRecord(row) : null;
    },
    async revokeSession(idHash, nowSeconds): Promise<void> {
      if (isPostgresStorageBackend()) {
        await postgresQuery("UPDATE owner_sessions SET revoked_at = $1 WHERE id_hash = $2 AND revoked_at IS NULL", [nowSeconds, idHash]);
      } else {
        getDb().prepare("UPDATE owner_sessions SET revoked_at = ? WHERE id_hash = ? AND revoked_at IS NULL").run(nowSeconds, idHash);
      }
    },
    async touchSession(idHash, nowSeconds, rolling): Promise<void> {
      // Only a live session of an active person is touched, so using a session never revives one that ended.
      const staleBefore = nowSeconds - 30;
      if (isPostgresStorageBackend()) {
        const live = `WHERE id_hash = $2 AND last_seen_at <= $3 AND revoked_at IS NULL AND expires_at > $1 AND ${HAS_ACTIVE_PERSON}`;
        await postgresQuery(
          rolling
            ? `UPDATE owner_sessions SET last_seen_at = $1,
                 expires_at = GREATEST(expires_at, LEAST($1 + $4::bigint, created_at + $5::bigint))
               ${live}`
            : `UPDATE owner_sessions SET last_seen_at = $1 ${live}`,
          rolling
            ? [nowSeconds, idHash, staleBefore, rolling.idleSeconds, rolling.absoluteMaxSeconds]
            : [nowSeconds, idHash, staleBefore]
        );
      } else {
        const live = `WHERE id_hash = ? AND last_seen_at <= ? AND revoked_at IS NULL AND expires_at > ? AND ${HAS_ACTIVE_PERSON}`;
        if (rolling) {
          getDb()
            .prepare(
              `UPDATE owner_sessions SET last_seen_at = ?,
                 expires_at = MAX(expires_at, MIN(? + ?, created_at + ?))
               ${live}`
            )
            .run(nowSeconds, nowSeconds, rolling.idleSeconds, rolling.absoluteMaxSeconds, idHash, staleBefore, nowSeconds);
        } else {
          getDb().prepare(`UPDATE owner_sessions SET last_seen_at = ? ${live}`).run(nowSeconds, idHash, staleBefore, nowSeconds);
        }
      }
    },
    async listSessions(subjectId, nowSeconds): Promise<readonly OwnerSessionRecord[]> {
      const rows = isPostgresStorageBackend()
        ? (await postgresQuery<SessionRow>(
            "SELECT * FROM owner_sessions WHERE subject_id = $1 AND revoked_at IS NULL AND expires_at > $2 ORDER BY created_at DESC",
            [subjectId, nowSeconds]
          )).rows
        : getDb()
            .prepare("SELECT * FROM owner_sessions WHERE subject_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC")
            .all<SessionRow>(subjectId, nowSeconds);
      return rows.map(toSessionRecord);
    },
    async revokeOtherSessions(subjectId, keepIdHash, nowSeconds): Promise<void> {
      await runTogether([
        { sql: END_BROWSER_MARKS, params: [subjectId] },
        {
          sql: "UPDATE owner_sessions SET revoked_at = ? WHERE subject_id = ? AND id_hash <> ? AND revoked_at IS NULL",
          params: [nowSeconds, subjectId, keepIdHash],
        },
      ]);
    },
    async revokeAllSessions(subjectId, nowSeconds): Promise<void> {
      await runTogether([
        { sql: END_BROWSER_MARKS, params: [subjectId] },
        { sql: "UPDATE owner_sessions SET revoked_at = ? WHERE subject_id = ? AND revoked_at IS NULL", params: [nowSeconds, subjectId] },
      ]);
    },
    async revokeByPublicId(subjectId, publicId, nowSeconds): Promise<boolean> {
      const ended = await runTogether([
        // Two sign-outs of one session take turns, so the second finds it ended. SQLite has one writer at a time.
        ...(isPostgresStorageBackend()
          ? [{ sql: "SELECT 1 FROM people WHERE subject_id = ? FOR NO KEY UPDATE", params: [subjectId] }]
          : []),
        // A session that has already ended changes nothing.
        {
          sql: `${END_BROWSER_MARKS} AND EXISTS (
            SELECT 1 FROM owner_sessions WHERE subject_id = ? AND session_id = ? AND revoked_at IS NULL)`,
          params: [subjectId, subjectId, publicId],
        },
        {
          sql: "UPDATE owner_sessions SET revoked_at = ? WHERE subject_id = ? AND session_id = ? AND revoked_at IS NULL",
          params: [nowSeconds, subjectId, publicId],
        },
      ]);
      return ended > 0;
    },
    async listOwnerBearers(
      subjectId,
      nowSeconds,
      requireConsoleOwnerSessionBinding = false
    ): Promise<readonly OwnerBearerSummary[]> {
      const query = selectOwnerBearerSql(false, requireConsoleOwnerSessionBinding);
      const rows = isPostgresStorageBackend()
        ? (await postgresQuery<OwnerBearerRow>(query, [subjectId])).rows
        : getDb().prepare(query).all<OwnerBearerRow>(subjectId);
      return rows
        .filter((row) => effectiveBearerExpiry(row) > nowSeconds * 1000)
        .map(projectBearer);
    },
    async revokeOwnerBearer(subjectId, publicId, nowSeconds): Promise<boolean> {
      const rows = isPostgresStorageBackend()
        ? (await postgresQuery<OwnerBearerRow>(selectOwnerBearerSql(), [subjectId])).rows
        : getDb().prepare(selectOwnerBearerSql()).all<OwnerBearerRow>(subjectId);
      const token = rows.find(
        (row) => effectiveBearerExpiry(row) > nowSeconds * 1000 && publicBearerId(row.token_id) === publicId
      )?.token_id;
      if (!token) return false;
      if (isPostgresStorageBackend()) {
        const result = await postgresQuery(
          "UPDATE tokens SET revoked = TRUE WHERE token_id = $1 AND subject_id = $2 AND token_kind = 'owner' AND revoked = FALSE",
          [token, subjectId]
        );
        return (result.rowCount ?? 0) > 0;
      }
      return getDb()
        .prepare("UPDATE tokens SET revoked = 1 WHERE token_id = ? AND subject_id = ? AND token_kind = 'owner' AND revoked = 0")
        .run(token, subjectId).changes > 0;
    },
  };
}

let cachedStore: OwnerSessionStore | null = null;

export function getOwnerSessionStore(): OwnerSessionStore {
  cachedStore ??= createDatabaseOwnerSessionStore();
  return cachedStore;
}
