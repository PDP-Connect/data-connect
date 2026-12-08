// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link";
import type { ReactNode } from "react";
import { TaskPage } from "../page-kinds.tsx";
import { Steps } from "../steps.tsx";
import { buttonClass } from "../button.tsx";
import { ConnectorMark } from "../connector-mark.tsx";
import type { HomeData } from "./standing-view-model.ts";
import { ADD_SOURCE_INTRO } from "./home-copy.ts";
import { NeedsBlock } from "./standing-overview.tsx";
import { SkipSetup } from "./skip-setup.tsx";
/** Home for a person with no data source yet. With one source Home is Today; see `needsHomeSetup`. */
export function HomeSetup({ data, offeredSourcesSlot, member = false }: { data: HomeData; offeredSourcesSlot?: ReactNode; member?: boolean }) {
  return (
    <TaskPage
      title="Set up DataConnect"
      intro="Connect your data, connect your assistant, then ask it something only your data can answer."
    >
      <NeedsBlock data={data} />
      <Steps
        steps={[
          {
            title: "Add a data source",
            state: "current",
            content: (
              <>
                <p className="rr-g-second">
                  {member ? "DataConnect keeps a copy of your own data on this server." : ADD_SOURCE_INTRO}
                </p>
                {offeredSourcesSlot ?? <div className="rr-g-buttons">
                  {data.offeredSources.map((source) => (
                    <ConnectorMark key={source.iconId} connectorId={source.iconId} name={source.name} />
                  ))}
                </div>}
                <Link className={buttonClass({ tone: "filled", size: "large" })} href={data.addSourceHref}>
                  Add a data source
                </Link>
              </>
            ),
          },
          { title: "Connect your assistant", state: "later" },
          { title: "Ask it something", state: "later" },
        ]}
      />
      <SkipSetup />
    </TaskPage>
  );
}
