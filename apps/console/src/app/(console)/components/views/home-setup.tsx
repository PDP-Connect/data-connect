// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { productNouns, productPageNames } from "@pdpp/display/product-words";
import Link from "next/link";
import type { ReactNode } from "react";
import { TaskPage } from "../page-kinds.tsx";
import { Steps } from "../steps.tsx";
import { buttonClass } from "../button.tsx";
import { ConnectorMark } from "../connector-mark.tsx";
import type { HomeData } from "./standing-view-model.ts";
import { ADD_SOURCE_INTRO, INVITED_ADD_SOURCE_INTRO } from "./home-copy.ts";
import { NeedsBlock } from "./standing-overview.tsx";
import { SkipSetup } from "./skip-setup.tsx";
/** Home for a person with no data source yet. With one source it is StandingOverview; see `needsHomeSetup`. */
export function HomeSetup({ data, offeredSourcesSlot, invited = false }: { data: HomeData; offeredSourcesSlot?: ReactNode; invited?: boolean }) {
  return (
    <TaskPage
      title={productPageNames.setup}
      intro="Connect your data, connect your assistant, then ask it something only your data can answer."
    >
      <NeedsBlock data={data} allowPrimary={false} />
      <Steps
        steps={[
          {
            title: productPageNames.addDataSource,
            state: "current",
            content: (
              <>
                <p className="rr-g-second">
                  {invited ? INVITED_ADD_SOURCE_INTRO : ADD_SOURCE_INTRO}
                </p>
                {offeredSourcesSlot ?? <div className="rr-g-buttons">
                  {data.offeredSources.map((source) => (
                    <ConnectorMark key={source.iconId} connectorId={source.iconId} name={source.name} />
                  ))}
                </div>}
                <Link className={buttonClass({ tone: "filled", size: "large" })} href={data.addSourceHref}>
                  {productPageNames.addDataSource}
                </Link>
              </>
            ),
          },
          { title: `Connect your ${productNouns.assistant.one}`, state: "later" },
          { title: "Ask it something", state: "later" },
        ]}
      />
      <SkipSetup />
    </TaskPage>
  );
}
