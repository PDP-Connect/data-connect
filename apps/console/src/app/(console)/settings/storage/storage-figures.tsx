// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ListPage } from "../../components/page-kinds.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import type { PeopleStorageModel } from "../people/people-model.ts";
import { spaceUsedWords } from "../space-used-words.ts";

/**
 * The server's total and each person's, as the admin sees them. No "of N GB": DataConnect measures what
 * it stores, not the disk it shares with everything else on the machine, so it has no honest capacity.
 */
export function StorageFigures({ storage }: { storage: PeopleStorageModel }) {
  return (
    <ListPage title="Storage">
      <RowGroup>
        <Row label="server-total" name="Server total" time={spaceUsedWords(storage.serverStorageBytes)} />
      </RowGroup>
      <RowGroup label="Space used by each person">
        {storage.people.map((person) => (
          <Row key={person.id} label="person" name={person.name} time={spaceUsedWords(person.storageBytes)} />
        ))}
      </RowGroup>
    </ListPage>
  );
}
