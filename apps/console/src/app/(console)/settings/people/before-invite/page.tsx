// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { navTrail } from "../../../components/navigation-trail.ts";
import { TaskPage } from "../../../components/page-kinds.tsx";
import { RecordroomShellWithPalette } from "../../../components/recordroom-shell-with-palette.tsx";
import { requireAdminConsolePage } from "../../admin-page-guard.ts";
import { loadOwnerPasswordSet } from "../../owner-password-data.ts";
import { BeforeInviteCheck } from "../before-invite-check.tsx";
import { loadFirstInvite } from "../people-data.ts";
import { BEFORE_INVITE_PATH, INVITE_DIALOG_PATH, PEOPLE_PATH } from "../people-model.ts";

const title = "Before you invite someone";
const trail = navTrail("/settings", { href: PEOPLE_PATH, label: "People" }, { label: title });
export const metadata: Metadata = { title };

export default async function BeforeInvitePage() {
  await requireAdminConsolePage(BEFORE_INVITE_PATH);
  const state = await loadFirstInvite(BEFORE_INVITE_PATH);
  if (!state) {
    return (
      <RecordroomShellWithPalette>
        <TaskPage title={title} trail={trail}>
          <p>
            Couldn’t load this check. <Link href={BEFORE_INVITE_PATH}>Try again</Link>.
          </p>
        </TaskPage>
      </RecordroomShellWithPalette>
    );
  }
  // Already done: nothing to read here, the invite form opens.
  if (state.invitingAllowed) {
    redirect(INVITE_DIALOG_PATH);
  }
  return (
    <RecordroomShellWithPalette>
      <BeforeInviteCheck passwordSet={await loadOwnerPasswordSet()} state={state} title={title} trail={trail} />
    </RecordroomShellWithPalette>
  );
}
