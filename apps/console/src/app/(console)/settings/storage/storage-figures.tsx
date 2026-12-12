// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ListPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import type { PeopleStorageModel } from "../people/people-model.ts";
import { spaceUsedWords } from "../space-used-words.ts";

/** Stored things are content-addressed, so two people's sources can keep one; each person's size counts it. */
export const SHARED_STORAGE_LINE =
  "Something kept once can count for more than one person, so these can add up to more than the total.";

const COUNTED_WITHOUT_PERSON =
  "Some of this total belongs to no one on this server, so it isn’t in any person’s size.";
const UNCOUNTED_WITHOUT_SOURCE = "Some data on this server belongs to no one and isn’t counted here.";
const OTHER_UNCOUNTED_WITHOUT_SOURCE = "Other data that belongs to no one isn’t counted here at all.";

/**
 * The server's total and each person's, as the admin sees them. The total is what is stored, each thing
 * once; it is not the people's sizes added. No "of N GB": DataConnect measures what it stores, not the
 * disk it shares with everything else on the machine, so it has no honest capacity. With sign-in off the
 * server sends only the open administrator's own figure and no total, so there is no total row.
 */
export function StorageFigures({ storage }: { storage: PeopleStorageModel }) {
  let unownedNote: string | null = null;
  if (storage.countedWithoutPerson && storage.serverStorageBytes != null) {
    unownedNote = storage.uncountedWithoutSource
      ? `${COUNTED_WITHOUT_PERSON} ${OTHER_UNCOUNTED_WITHOUT_SOURCE}`
      : COUNTED_WITHOUT_PERSON;
  } else if (storage.uncountedWithoutSource) {
    unownedNote = UNCOUNTED_WITHOUT_SOURCE;
  }
  return (
    <ListPage title="Storage">
      {storage.serverStorageBytes === undefined ? null : (
        <RowGroup>
          <Row label="server-total" name="Server total" time={spaceUsedWords(storage.serverStorageBytes, storage.serverMeasuredAt)} />
          {unownedNote ? <p className="text-muted-foreground" data-note="unowned-storage">{unownedNote}</p> : null}
        </RowGroup>
      )}
      <RowGroup label="Space used by each person">
        {storage.people.map((person) => (
          <Row key={person.id} label="person" name={person.name} time={spaceUsedWords(person.storageBytes, person.storageMeasuredAt)} />
        ))}
      </RowGroup>
      {storage.people.length > 1 ? (
        <p className="text-muted-foreground" data-note="shared-storage">
          {SHARED_STORAGE_LINE}
        </p>
      ) : null}
    </ListPage>
  );
}
