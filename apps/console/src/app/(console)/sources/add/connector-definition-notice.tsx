"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useActionState, useId } from "react";
import { Button } from "../../components/button.tsx";
import { connectorDefinitionWords as words, definitionOriginNote, isUncheckedDefinition, type ConnectorDefinition, type ConnectorDefinitionOrigin } from "../../lib/connector-definition.ts";
import { removeConnectorDefinitionAction, type DefinitionRemovalResult } from "./connector-definition-actions.ts";

export function DefinitionOriginNote({ origin }: { origin: ConnectorDefinitionOrigin | undefined }) {
  const note = definitionOriginNote(origin);
  return note ? <span className="block" data-testid="definition-origin">{note}</span> : null;
}

export function DefinitionRemoval({ definition, name }: { definition?: ConnectorDefinition | undefined; name: string }) {
  if (!definition?.removal || !definition.revision || !isUncheckedDefinition(definition.origin)) return null;
  return <DefinitionRemoveForm connectorId={definition.connectorId} key={`${definition.connectorId}:${definition.revision}`} revision={definition.revision} inUse={definition.removal === "in_use"} name={name} />;
}

function DefinitionRemoveForm({ connectorId, revision, inUse, name }: { connectorId: string; revision: string; inUse: boolean; name: string }) {
  const reason = useId();
  const [result, submit, pending] = useActionState(
    removeConnectorDefinitionAction.bind(null, connectorId, revision),
    null as DefinitionRemovalResult | null,
  );
  if (result?.ok) return <p role="status">{words.removed}</p>;
  const blocked = inUse || result?.reason === "in_use";
  const changed = result?.reason === "changed";
  return (
    <form action={submit} className="rr-g-stack">
      {blocked && !changed ? <p className="rr-g-second" id={reason}>{words.inUse}</p> : null}
      {changed ? <p id={reason} role="alert">{words.changed}</p> : null}
      {result?.reason === "unavailable" ? <p role="alert">{words.unavailable}</p> : null}
      <Button aria-describedby={blocked || changed ? reason : undefined} aria-label={`${words.remove}: ${name}`} disabled={blocked || changed || pending} tone="outlined" type="submit">
        {pending ? words.removing : words.remove}
      </Button>
    </form>
  );
}
