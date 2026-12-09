"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useActionState, useId } from "react";
import { Button } from "../../components/button.tsx";
import { connectorDefinitionWords as words, isUncheckedDefinition, type ConnectorDefinition, type ConnectorDefinitionOrigin } from "../../lib/connector-definition.ts";
import { removeConnectorDefinitionAction, type DefinitionRemovalResult } from "./connector-definition-actions.ts";

export function DefinitionOriginNote({ origin }: { origin: ConnectorDefinitionOrigin | undefined }) {
  return isUncheckedDefinition(origin) ? <span className="block" data-testid="definition-origin">{words.unchecked}</span> : null;
}

export function DefinitionRemoval({ definition, name }: { definition?: ConnectorDefinition | undefined; name: string }) {
  if (!definition?.removal || !isUncheckedDefinition(definition.origin)) return null;
  return <DefinitionRemoveForm definition={definition} name={name} />;
}

function DefinitionRemoveForm({ definition, name }: { definition: ConnectorDefinition; name: string }) {
  const reason = useId();
  const [result, submit, pending] = useActionState(
    removeConnectorDefinitionAction.bind(null, definition.connectorId),
    null as DefinitionRemovalResult | null,
  );
  if (result?.ok) return <p role="status">{words.removed}</p>;
  const blocked = definition.removal === "in_use" || result?.reason === "in_use";
  return (
    <form action={submit} className="rr-g-stack">
      {blocked ? <p className="rr-g-second" id={reason}>{words.inUse}</p> : null}
      {result?.reason === "unavailable" ? <p role="alert">{words.unavailable}</p> : null}
      <Button aria-describedby={blocked ? reason : undefined} aria-label={`${words.remove}: ${name}`} disabled={blocked || pending} tone="outlined" type="submit">
        {pending ? words.removing : words.remove}
      </Button>
    </form>
  );
}
