// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import Link from "next/link";
import type { ReactNode } from "react";
import { TaskPage } from "../page-kinds.tsx";
import { Steps } from "../steps.tsx";
import { Row } from "../row.tsx";
import { buttonClass } from "../button.tsx";
import { ConnectorMark } from "../connector-mark.tsx";
import { AssistantRows } from "../../connect/assistant-rows.tsx";
import { SourceStatusText } from "../source-status-text.tsx";
import { sourceRecordCountLabel } from "../../lib/source-record-count.ts";
import type { HomeData } from "./standing-view-model.ts";
import { ADD_SOURCE_INTRO } from "./home-copy.ts";
import { NeedsBlock } from "./standing-overview.tsx";
import { SkipSetup } from "./skip-setup.tsx";
export function HomeSetup({ data, offeredSourcesSlot }: { data: HomeData; offeredSourcesSlot?: ReactNode }) {
  const noSources = data.firstRun || data.noSources;
  // What needs the person is above the steps, in the same box as Today; the step lists only what is fine.
  const sources = data.dataSources;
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
            state: noSources ? "current" : "done",
            content: noSources ? (
              <>
                <p className="rr-g-second">
                  {ADD_SOURCE_INTRO}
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
            ) : (
              <>
                {data.setupSourceCount > 2 || sources.length === 0 ? (
                  <Row
                    name={`${data.setupSourceCount} data source${data.setupSourceCount === 1 ? "" : "s"}`}
                    href={data.sourcesHref}
                  />
                ) : sources.map((source) => (
                  <Row
                    key={source.id}
                    name={source.name}
                    href={source.href}
                    mark={<ConnectorMark connectorId={source.source.connector_id} name={source.name} />}
                    second={<SourceStatusText status={source.status} />}
                    time={sourceRecordCountLabel(source.source)}
                  />
                ))}
                <Row name="Add another" href={data.addSourceHref} add />
              </>
            ),
          },
          {
            title: "Connect your assistant",
            state: noSources ? "later" : "current",
            content: noSources ? undefined : <AssistantRows />,
          },
          { title: "Ask it something", state: "later" },
        ]}
      />
      <SkipSetup />
    </TaskPage>
  );
}
