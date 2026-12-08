// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The landing page. Words sit on paper; every picture is the app's own components drawn with Sam's records
// (e2e/scenes/scenes/site-person.ts). The one painting is confined to the opening's picture
// (apps/site/public/paint/MAKING.md). Pictures are not controls: no link, button or field inside one.

import { approvalHeadline, approvalLabels, approvalPickerNote } from "@pdpp/display";
import { Check } from "lucide-react";
import type { ReactNode } from "react";
import { SAM_QUESTION, SAM_TRUTH, AMAZON_ORDER_ID, UBER_ID, VENMO_ID } from "../../../../e2e/scenes/scenes/site-person.ts";
import { ConnectorMark } from "../../../console/src/app/(console)/components/connector-mark.tsx";
import { Row, RowGroup } from "../../../console/src/app/(console)/components/row.tsx";
import { buttonClass } from "../../../console/src/app/(console)/components/button.tsx";
import { DownloadLink } from "./download-link.tsx";
import { type MomentView, momentViews, sliceView } from "./moments.ts";
import { Rail } from "./rail.tsx";
import { connectorIdOf, dollars, type SamRow, samRows } from "./sam-rows.ts";

/**
 * The approval screen's name for a stream with no label in its manifest: humanizeStreamLabel in
 * reference-implementation/server/routes/as-consent-ui-helpers.ts. Amazon's manifest streams are
 * orders, order_items and profile, none with a display label.
 */
const streamLabel = (name: string): string => {
  const words = name.split(/[\s_-]+/).filter(Boolean);
  const [first = "", ...rest] = words.map((word) => word.toLowerCase());
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(" ");
};

const sentence = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);
const id = (value: string | undefined): string => {
  if (!value) throw new Error("Missing record id in site-person.ts");
  return value;
};

/** The rows of records, drawn by the app's own row. The name wraps: nothing that matters is cut. */
function RecordRows({ label, rows }: { label?: string; rows: readonly SamRow[] }) {
  return (
    <RowGroup label={label}>
      {rows.map((row) => (
        <Row
          aria-label={`${row.name}, ${row.amount} ${row.date}`.trim()}
          key={row.key}
          mark={<ConnectorMark connectorId={row.connectorId} name={row.source} />}
          name={<span className="rr-g-record-name">{row.name}</span>}
          second={<span className="rr-g-record-second">{row.second}</span>}
          time={
            <span>
              {row.amount ? <span className="rr-g-record-figure">{row.amount}</span> : null}
              {row.date}
            </span>
          }
        />
      ))}
    </RowGroup>
  );
}

const listOf = (names: readonly string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** "Read from": the overlapping marks of every service one message read, and their names. */
function ReadFrom({ services }: { services: readonly { connectorId: string; name: string }[] }) {
  return (
    <p className="site-from">
      <span aria-hidden="true" className="site-from__marks">
        {services.map((service) => (
          <span className="site-from__mark" key={service.connectorId}>
            <ConnectorMark connectorId={service.connectorId} name={service.name} />
          </span>
        ))}
      </span>
      <span>Read from {listOf(services.map((service) => service.name))}</span>
    </p>
  );
}

function Moment({ view }: { view: MomentView }) {
  return (
    <li className="site-rail__item">
      <figure className="site-rail__picture">
        <div className="site-frame site-card">
          {/* TRUTH GATE: weekly check needs one assistant tested end to end */}
          <p className="site-who">{view.startedBy === "asked" ? `Sam asked ${view.assistant}` : `${view.assistant} \u00B7 weekly check, Monday`}</p>
          <p className="site-card__message">{view.message}</p>
          <ReadFrom services={view.services} />
          <div className="site-card__rows">
            <RecordRows rows={view.rows} />
          </div>
        </div>
      </figure>
      <h3 className="site-rail__title">{view.title}</h3>
      <p className="site-rail__why">{view.why}</p>
    </li>
  );
}

function Mark() {
  return (
    <svg aria-hidden="true" className="site-bar__mark" viewBox="0 0 832 832">
      <rect className="site-bar__mark-tile" height="832" rx="183" width="832" />
      <path className="site-bar__mark-glyph" d="M188.955 197.596C309.404 197.596 407.047 295.552 407.047 416C407.047 536.449 309.404 634.405 188.955 634.405C187.051 634.405 185.153 634.38 183.262 634.332C161.511 633.772 150.635 633.492 140.716 623.315C130.797 613.137 130.797 599.88 130.797 573.367V258.633C130.797 232.12 130.797 218.864 140.716 208.686C150.636 198.508 161.511 198.229 183.262 197.669C185.154 197.621 187.051 197.596 188.955 197.596Z" />
      <path className="site-bar__mark-glyph" d="M657.638 634.404C537.19 634.404 439.547 536.449 439.547 416.001C439.547 295.552 537.19 197.596 657.638 197.596C659.542 197.596 661.44 197.621 663.332 197.669C685.082 198.229 695.958 198.509 705.877 208.686C715.797 218.864 715.797 232.121 715.797 258.634L715.797 573.368C715.797 599.88 715.797 613.136 705.877 623.314C695.957 633.492 685.082 633.772 663.331 634.331C661.44 634.379 659.542 634.404 657.638 634.404Z" />
    </svg>
  );
}

function Claim({ children, title }: { children: ReactNode; title: string }) {
  return (
    <li className="site-claim">
      <h3 className="site-claim__title">{title}</h3>
      <p className="site-claim__body">{children}</p>
    </li>
  );
}

export default async function Page() {
  // The opening's records: one per part of the answer that has a row of its own.
  const openingRows = await samRows([
    id(SAM_TRUTH.parts[0]?.ids[0]),
    id(AMAZON_ORDER_ID.mattress),
    id(VENMO_ID.help),
    id(UBER_ID["uber-oct18-oak"]),
  ]);
  const views = await momentViews();
  const slice = sliceView();

  return (
    <div className="site-page">
      <header className="site-bar">
        <a className="site-bar__home" href="#top">
          <Mark />
          DataConnect
        </a>
        <nav aria-label="Site" className="site-bar__links">
          <a className="site-bar__link" href="#range">
            What it can do
          </a>
          <a className="site-bar__link" href="#control">
            Privacy
          </a>
        </nav>
      </header>

      <main id="top">
        <section aria-labelledby="open-title" className="site-open">
          <div className="site-open__text">
            <h1 className="site-headline" id="open-title">
              The answers are already in your records.
            </h1>
            <p className="site-lede">
              DataConnect keeps your orders, payments, rides and chats on your computer, and lets ChatGPT or Claude answer from the parts you approve.
            </p>
            <p className="site-open__act">
              <DownloadLink className={buttonClass({ size: "large", tone: "filled" })} />
            </p>
            <p className="site-open__privacy">Your records stay on your computer. ChatGPT or Claude reads only what you approve.</p>
          </div>

          <figure className="site-open__picture">
            <div className="site-paint">
              <div className="site-frame site-open__frame">
                <div className="site-said">
                  <p className="site-who">Sam asked</p>
                  <p className="site-question">{SAM_QUESTION}</p>
                </div>
                <div className="site-said">
                  <p className="site-who">
                    ChatGPT answered <span className="site-tag">Placeholder answer</span>
                  </p>
                  {/* PLACEHOLDER ANSWER: never ships. The lead replaces it with a word-for-word run against Sam's records. */}
                  <p className="site-answer site-open__wide">Your move to Portland cost {dollars(SAM_TRUTH.totalCents)}, all in.</p>
                  <p className="site-answer site-answer--big site-open__narrow">{dollars(SAM_TRUTH.totalCents)}, all in.</p>
                  <dl className="site-parts site-open__wide">
                    {SAM_TRUTH.parts.map((part) => (
                      <div className="site-parts__line" key={part.name}>
                        <dt>{sentence(part.name)}</dt>
                        <dd>{dollars(part.cents)}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
                <div className="site-open__narrow site-said">
                  <ReadFrom services={["Chase", "Amazon", "Venmo", "Uber"].map((name) => ({ connectorId: connectorIdOf(name), name }))} />
                </div>
                <div className="site-open__sources">
                  <RecordRows label="Records it read" rows={openingRows} />
                </div>
              </div>
            </div>
            <figcaption className="site-caption">Example data. Sam is not a real person.</figcaption>
          </figure>
        </section>

        <section aria-labelledby="range-title" className="site-section" id="range">
          <h2 className="site-title" id="range-title">
            What your assistant can do once it has your records.
          </h2>
          <p className="site-section__lede">
            ChatGPT and Claude do the work. DataConnect gives them your orders, payments, rides and chats, from every service at once.
          </p>
          <Rail label="Things your assistant can do">
            {views.map((view) => (
              <Moment key={view.key} view={view} />
            ))}
          </Rail>
          <p className="site-caption">Example data. Sam is not a real person.</p>
        </section>

        <section aria-labelledby="control-title" className="site-section" id="control">
          <h2 className="site-title" id="control-title">
            You choose what it can read.
          </h2>
          <div className="site-control">
            <ul className="site-claims">
              <Claim title="Your records stay on your computer.">DataConnect keeps them on a computer you choose.</Claim>
              <Claim title="Your assistant reads only what you approve.">You pick the source, the kind of data and the dates. Anything you leave unticked stays private.</Claim>
              <Claim title="You can see what it read, and take its access away.">
                Taking access away stops later reads. It does not take back what the assistant already read.
              </Claim>
            </ul>
            <figure className="site-control__picture">
              <div className="site-frame site-approval">
                <h3 className="site-approval__title">{approvalHeadline(slice.app, slice.sources.map((source) => source.name))}</h3>
                <RowGroup label={approvalLabels.read} note={approvalPickerNote}>
                  {/* The approval page's own words, drawn from the app's rows. Ticks are drawings, not fields. */}
                  {[
                    { name: streamLabel("orders"), on: true, second: `from ${slice.since}` },
                    { name: streamLabel("order_items"), on: false, second: undefined },
                    { name: streamLabel("profile"), on: false, second: undefined },
                  ].map((stream) => (
                    <Row
                      key={stream.name}
                      mark={<ConnectorMark connectorId={slice.sources[0]?.connectorId ?? ""} name={slice.sources[0]?.name ?? ""} />}
                      name={
                        <span className="site-tick" data-on={stream.on}>
                          <span aria-hidden="true" className="site-tick__box">
                            {stream.on ? <Check className="site-tick__check" /> : null}
                          </span>
                          {stream.name}
                          <span className="sr-only">{stream.on ? ", ticked" : ", not ticked"}</span>
                        </span>
                      }
                      second={stream.second}
                    />
                  ))}
                </RowGroup>
                <p className="site-approval__limit">Limit fields or dates</p>
              </div>
              <figcaption className="site-caption">{slice.title}. Example data.</figcaption>
            </figure>
          </div>
        </section>

        <section aria-labelledby="close-title" className="site-section site-close">
          <h2 className="site-title" id="close-title">
            Your records, on your computer. Ready when your assistant asks.
          </h2>
          <p className="site-open__act">
            <DownloadLink className={buttonClass({ size: "large", tone: "filled" })} />
          </p>
        </section>
      </main>

      <footer className="site-footer">
        <p>
          DataConnect is a project of LF Decentralized Trust Labs, a Series of LF Projects, LLC. For terms of use, trademark policy and other project
          policies, see{" "}
          <a className="site-footer__link" href="https://lfprojects.org">
            lfprojects.org
          </a>
          .
        </p>
        <p>ChatGPT is a trademark of OpenAI. Claude is a trademark of Anthropic. Other names belong to their owners.</p>
      </footer>
    </div>
  );
}
