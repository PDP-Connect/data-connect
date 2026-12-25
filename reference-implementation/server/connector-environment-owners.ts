// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Which connector may read which variable of the server's own environment. Data only; the rule that uses it is in
 * `connector-environment-access.ts`, and nothing else reads this file.
 *
 * It exists because a connector's manifest names the variables it wants, and a manifest alone cannot say that it may
 * have them. It goes away when the signed connector catalog carries this permission for each connector: then delete
 * this file and read the permission from the catalog entry.
 */

/** A connector whose app settings may come from the environment, bound to the two addresses its sign-in uses. */
export interface SignInEnvironmentOwner {
  readonly authorizationUrl: string;
  readonly connectorKey: string;
  /** The group its saved settings are kept under: the manifest's `provider_identity_group`, else the connector key. */
  readonly identityGroup: string;
  /** Setting name in the manifest (`logical_key`) to environment variable. */
  readonly settings: Readonly<Record<string, string>>;
  readonly tokenUrl: string;
}

const AUTHORIZATION_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export const SIGN_IN_ENVIRONMENT_OWNERS: readonly SignInEnvironmentOwner[] = [
  {
    authorizationUrl: AUTHORIZATION_URL,
    connectorKey: "google-calendar",
    identityGroup: "shared-google-oauth-app",
    settings: { client_id: "GOOGLE_OAUTH_CLIENT_ID", client_secret: "GOOGLE_OAUTH_CLIENT_SECRET" },
    tokenUrl: TOKEN_URL,
  },
  {
    authorizationUrl: AUTHORIZATION_URL,
    connectorKey: "google-contacts",
    identityGroup: "shared-google-oauth-app",
    settings: { client_id: "GOOGLE_OAUTH_CLIENT_ID", client_secret: "GOOGLE_OAUTH_CLIENT_SECRET" },
    tokenUrl: TOKEN_URL,
  },
  {
    authorizationUrl: AUTHORIZATION_URL,
    connectorKey: "google-maps-data-portability",
    identityGroup: "google-maps-data-portability",
    settings: {
      client_id: "GOOGLE_DATAPORTABILITY_CLIENT_ID",
      client_secret: "GOOGLE_DATAPORTABILITY_CLIENT_SECRET",
      redirect_uri: "GOOGLE_DATAPORTABILITY_REDIRECT_URI",
    },
    tokenUrl: TOKEN_URL,
  },
];

/** Variables that say where a connector's local files or its helper program are, by connector key. */
export const LOCAL_PATH_ENVIRONMENT_OWNERS: Readonly<Record<string, readonly string[]>> = {
  "claude-code": ["CLAUDE_CODE_HOME", "CLAUDE_CODE_PROJECTS_DIR"],
  codex: ["CODEX_HOME", "CODEX_SESSIONS_DIR", "CODEX_STATE_DB"],
  slack: ["SLACKDUMP_BIN"],
};

/** Groups in the settings store that belong to the server itself. No connector reads or writes them. */
export const SERVER_SETTINGS_GROUPS: readonly string[] = ["dataconnect-notifications"];
