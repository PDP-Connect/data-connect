"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import { ReviewAppRemoval } from "../../apps/remove-access-confirmation.tsx";
import { Button } from "../../components/button.tsx";
import { removeCimdIdentityAction, reviewCimdRemovalAction } from "../../connect/actions.ts";
import { personDateWithYear, personDay } from "../../history/day-cut.ts";
import { usePersonDate } from "../../history/person-date-context.tsx";

interface Identity {
  documentId: string;
  name: string;
  /** The data source each permission is for, by grant id. */
  sources: Readonly<Record<string, string>>;
}

/** "Remove identity": the same keep-or-delete question as removing an app's access, then the removal. */
export function RemoveIdentity(identity: Identity) {
  const [asking, setAsking] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  if (!asking) {
    return (
      <Button tone="danger" onClick={() => setAsking(true)} ref={opener} type="button">
        Remove identity
      </Button>
    );
  }
  return <RemoveIdentityQuestion {...identity} onClose={() => setAsking(false)} returnFocus={() => opener.current} />;
}

function RemoveIdentityQuestion({
  documentId,
  name,
  sources,
  onClose,
  returnFocus,
}: Identity & { onClose: () => void; returnFocus: () => HTMLElement | null }) {
  const router = useRouter();
  const { language, zone } = usePersonDate();
  return (
    <div className="w-full" data-removal-question>
      <ReviewAppRemoval
        app={name}
        clientIds={[documentId]}
        id={`remove-identity-${documentId}`}
        sentence={`Remove this identity? ${name} will lose its saved setup and access issued through it will stop working.`}
        submitLabel="Remove identity"
        removesWithoutAccess
        review={reviewCimdRemovalAction}
        end={removeCimdIdentityAction}
        sourceName={(grant) => sources[grant.grant_id] ?? "Data source"}
        date={(issuedAt) =>
          Number.isFinite(Date.parse(issuedAt)) ? personDateWithYear(personDay(issuedAt, zone), language, true) : "on an unknown date"
        }
        onCancel={onClose}
        returnFocus={returnFocus}
        onComplete={() => {
          onClose();
          router.replace("/connect-an-app/technical?notice=client_identity_deleted");
        }}
      />
    </div>
  );
}
