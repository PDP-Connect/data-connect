// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { connectionDisplayName } from "../../lib/connection-display-name.ts";
import { collectorDeviceName } from "../add/connect-copy.ts";

/** The name a source goes by on its own page. The remove form asks for it, and the server checks that same name. */
export function sourceOwnName(
  source: { connector_id: string; display_name?: string | null; source_kind?: string | null },
  serviceName: string
): string {
  const saved = source.source_kind === "local_device" ? collectorDeviceName(source.display_name, serviceName) : source.display_name;
  return connectionDisplayName(saved, serviceName, source.connector_id);
}

/**
 * What a source page's head says: the title is the source's own name ("ChatGPT"), and the line below names the
 * account unless a complete inventory proved it is the service's only account. The count of
 * records has its own line (the page kind draws it), never squeezed beside the title.
 */
export interface SourceHeaderLines {
  title: string;
  /** The saved account, omitted only with proof of a singleton or when it has no name of its own. */
  account: string | null;
}

/** What may stand between the service name and the account: a middle dot, colon or bar, or a dash that has a space beside it. */
const SEPARATORS = /^(?:\s*[·:|]\s*|\s+[-–—]\s*|\s*[-–—]\s+)/u;

/** The part of a connection's display name that is not the source's name: "ChatGPT · Alex" gives "Alex". */
export function accountPartOfName(displayName: string, serviceName: string): string | null {
  const name = displayName.trim();
  const service = serviceName.trim();
  if (!name || name.toLowerCase() === service.toLowerCase()) {
    return null;
  }
  // The service name is dropped only when an explicit separator follows it: "Slackware" is not "Slack" plus "ware".
  const afterName = name.toLowerCase().startsWith(service.toLowerCase()) ? name.slice(service.length) : null;
  const rest = afterName !== null && SEPARATORS.test(afterName) ? afterName.replace(SEPARATORS, "").trim() : name;
  return rest && rest.toLowerCase() !== service.toLowerCase() ? rest : null;
}

export function sourceHeaderLines({ displayName, serviceName, sameSourceConnections }: { displayName: string; serviceName: string; sameSourceConnections?: number | undefined }): SourceHeaderLines {
  return { account: sameSourceConnections === undefined || sameSourceConnections >= 2 ? accountPartOfName(displayName, serviceName) : null, title: serviceName };
}
