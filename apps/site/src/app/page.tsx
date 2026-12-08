// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { ConnectorMark } from "../../../console/src/app/(console)/components/connector-mark.tsx";
import { Row, RowGroup } from "../../../console/src/app/(console)/components/row.tsx";

const SOURCES = [
  { connectorId: "amazon", name: "Amazon", second: "Orders and returns", time: "2 min ago" },
  { connectorId: "chase", name: "Chase", second: "Card transactions", time: "1 hour ago" },
  { connectorId: "uber", name: "Uber", second: "Trips and receipts", time: "Yesterday" },
] as const;

export default function Page() {
  return (
    <main className="site-page">
      <h1 className="site-headline">Your data, in one place you own.</h1>
      <p className="site-lede">A made-up page that draws the app's own rows.</p>
      <figure aria-describedby="spike-caption" className="site-frame" inert>
        <RowGroup label="Data sources">
          {SOURCES.map((source) => (
            <Row
              key={source.connectorId}
              mark={<ConnectorMark connectorId={source.connectorId} name={source.name} />}
              name={source.name}
              second={source.second}
              time={source.time}
            />
          ))}
        </RowGroup>
        <RowGroup label="Recent records">
          <Row mark={<ConnectorMark connectorId="amazon" name="Amazon" />} name="Order 114-2093" second="Amazon" time="Mar 3" />
          <Row mark={<ConnectorMark connectorId="chase" name="Chase" />} name="Coffee shop" second="Chase" time="Mar 2" />
        </RowGroup>
      </figure>
      <p className="site-caption" id="spike-caption">
        Three data sources and two records, drawn by the app's own components with made-up values.
      </p>
    </main>
  );
}
