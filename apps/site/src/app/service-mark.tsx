// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// A service's mark wherever the page draws one: the wall's chips, the opening's marks and its cards. It is the app's own mark for the
// service's connector, except for the services life.ts holds to the letter tile (`letterTile`), which draw as the app draws a service
// with no logo. The hold is the entry's, read by id here, so no place that draws a mark has to know of it.

import { ConnectorMark } from "../../../console/src/app/(console)/components/connector-mark.tsx";
import { connectorLetterTile } from "../../../console/src/app/(console)/lib/resolve-connector-icon.ts";
import { LETTER_TILE_IDS } from "./life.ts";

export function ServiceMark({ id, name }: { id: string; name: string }) {
  return <ConnectorMark connectorId={id} icon={LETTER_TILE_IDS.has(id) ? connectorLetterTile() : undefined} name={name} />;
}
