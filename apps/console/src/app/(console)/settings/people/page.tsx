// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import Link from "next/link";
import { ListPage } from "../../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../../components/recordroom-shell-with-palette.tsx";
import { requireAdminConsolePage } from "../admin-page-guard.ts";
import { isManagedDesktopHost } from "../settings-host.ts";
import { cancelInvite, changePerson, helpSignIn } from "./people-actions.ts";
import { loadPeople, peopleInviteTarget } from "./people-data.ts";
import { PeopleInvite } from "./people-invite.tsx";
import { PEOPLE_PATH } from "./people-model.ts";
import { PeopleRoster } from "./people-roster.tsx";

export const metadata: Metadata = { title: "People" };

export default async function PeoplePage({ searchParams }: { searchParams: Promise<{ invite?: string | string[] }> }) {
  const { enabled } = await requireAdminConsolePage(PEOPLE_PATH);
  const [data, { invite }] = await Promise.all([loadPeople(), searchParams]);
  if (!data) {
    return (
      <RecordroomShellWithPalette>
        <ListPage title="People">
          <p>
            Couldn’t load People. <Link href={PEOPLE_PATH}>Try again</Link>.
          </p>
        </ListPage>
      </RecordroomShellWithPalette>
    );
  }

  const inviteTarget = enabled ? await peopleInviteTarget() : null;
  return (
    <RecordroomShellWithPalette>
      <PeopleRoster
        cancelInvite={cancelInvite}
        changePerson={changePerson}
        helpSignIn={helpSignIn}
        inviteAction={inviteTarget
          ? <PeopleInvite
              canInvite={inviteTarget.kind !== "unavailable"}
              desktop={isManagedDesktopHost(null)}
              inviterId={data.roster.people.find((person) => person.current)?.id ?? ""}
              invitingAllowed={data.firstInvite.invitingAllowed}
              outside={inviteTarget.kind !== "unavailable" && inviteTarget.outside}
              startOpen={invite === "1"}
            />
          : <p>To invite other people, turn on sign-in. See <Link href="/settings/how-people-sign-in">How people sign in</Link> in Settings.</p>}
        inviteOffered={inviteTarget !== null}
        roster={data.roster}
      />
    </RecordroomShellWithPalette>
  );
}
