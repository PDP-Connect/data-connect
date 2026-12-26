// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// The landing page. One painting runs through it: the opening's stage, the frame around the app, the band for
// your own server and the closing (apps/site/notes/paint.md). Every mark is the app's own, drawn from a
// shipped connector. The page is rendered on the server; the stage, the moving paint, the download label and the
// copy button are the only script.

import { buttonVariants, type ConnectorIconLike } from "@pdpp/brand-react";
import type { CSSProperties, ReactNode } from "react";
import { ConnectorMark } from "../../../../console/src/app/(console)/components/connector-mark.tsx";
import { offeredAssistants } from "../../../../console/src/app/(console)/connect/assistant-instructions.ts";
import { ASSISTANT_PLANS } from "../assistant-plans.ts";
import { approvalExampleHeadline, approvalExampleModel } from "../approval-example.ts";
import { CLIENT_MARKS, CLIENT_PICTURES } from "../client-marks.ts";
import { CopyButton } from "../copy-button.tsx";
import { DownloadLine, DownloadLink } from "../download-link.tsx";
import { FreshSources } from "../fresh-chips.tsx";
import { asBuilt, BUILT_AREAS, BUILT_CATALOG, BUILT_SERVICES, BUILT_WALL, builtKinds, PINNED_BUILD, STAGE_SERVICES } from "../built-catalog.tsx";
import { Legend, OpeningParagraph } from "../count-lines.tsx";
import { IN_DEVELOPMENT, NEW_CARD_LINE } from "../catalog.ts";
import { DevelopmentLine } from "../development-line.tsx";
import { DOCKER_LINES, oneLine, TUNNEL_COMMAND } from "../docker-command.ts";
import { CLIENT_GROUPS, LIFE_AREAS, momentsOnWall, offeredFirst, SAME_SERVICE, servicesOf, sourcesOf, type Source, type StageMoment } from "../life.ts";
import { KindsSentence } from "../kinds-sentence.tsx";
import { LiveCatalog } from "../live-catalog.tsx";
import { stageMoments } from "../moments.ts";
import { SAM_SERVICES } from "../sam-rows.ts";
import { listOf, UPDATES } from "../sentences.ts";
import { PaintCanvas } from "../paint-canvas.tsx";
import { ServiceMark } from "../service-mark.tsx";
import { Stage } from "../stage.tsx";
import { ThemeToggle } from "../theme-toggle.tsx";

const REPO = "https://github.com/PDP-Connect/data-connect";
const CONNECTORS_REPO = "https://github.com/PDP-Connect/data-connectors";
const SELF_HOST_GUIDE = `${REPO}/blob/main/deploy/docker/README.md`;
const TUNNEL_GUIDE = `${SELF_HOST_GUIDE}#use-a-tunnel-for-remote-mcp-access`;
const CONFORMANCE = `${REPO}/blob/main/conformance/reports/assessment.md`;

/** The pages of the app the site shows, from the practice scene for Sam (apps/site/notes/shots.md). */
const APP_VIEWS = [
  {
    alt: "DataConnect’s Home page: new records from Sam’s services in one list, beside the apps allowed to read them.",
    body: "The latest from every service since yesterday, beside the apps you have allowed to read it.",
    key: "today",
    title: "What is new",
  },
  {
    alt: "DataConnect’s Explore page: Sam’s day on one timeline: a group message, a game, two emails, a ChatGPT chat and two purchases from today, then a film, a message and an email from yesterday, with a search box and the list of nine services beside it.",
    body: "Emails, messages, orders and chats from every service on one timeline you can search.",
    key: "explore",
    title: "Everything, searchable",
  },
  {
    alt: "DataConnect’s Data sources page: Sam’s services in one list, each one synced just now.",
    body: `${UPDATES} For a service that works from a file, add a new file when you want newer records.`,
    key: "sources",
    title: "Every service in one list",
  },
] as const;

/** The pictures' own sizes, so nothing jumps as they load: the laptop's 1440x900 and the phone's 390x844, both at twice the scale (apps/site/notes/shots.md). */
const SHOT_SIZE = { laptop: { height: 1500, width: 2400 }, phone: { height: 1688, width: 780 } } as const;

/** The address a person pastes into their AI app. Theirs differs; this one only shows its shape. */
// Without the Claude desktop app: the site names it once its install was seen to work on a real computer.
const ASSISTANTS = offeredAssistants(false);
const EXAMPLE_ADDRESS = "https://your-address/mcp";

function Mark() {
  return (
    <svg aria-hidden="true" className="site-bar__mark" viewBox="0 0 832 832">
      <rect className="site-bar__mark-tile" height="832" rx="183" width="832" />
      <path className="site-bar__mark-glyph" d="M188.955 197.596C309.404 197.596 407.047 295.552 407.047 416C407.047 536.449 309.404 634.405 188.955 634.405C187.051 634.405 185.153 634.38 183.262 634.332C161.511 633.772 150.635 633.492 140.716 623.315C130.797 613.137 130.797 599.88 130.797 573.367V258.633C130.797 232.12 130.797 218.864 140.716 208.686C150.636 198.508 161.511 198.229 183.262 197.669C185.154 197.621 187.051 197.596 188.955 197.596Z" />
      <path className="site-bar__mark-glyph" d="M657.638 634.404C537.19 634.404 439.547 536.449 439.547 416.001C439.547 295.552 537.19 197.596 657.638 197.596C659.542 197.596 661.44 197.621 663.332 197.669C685.082 198.229 695.958 198.509 705.877 208.686C715.797 218.864 715.797 232.121 715.797 258.634L715.797 573.368C715.797 599.88 715.797 613.136 705.877 623.314C695.957 633.492 685.082 633.772 663.331 634.331C661.44 634.379 659.542 634.404 657.638 634.404Z" />
    </svg>
  );
}

function GitHubMark() {
  return (
    <svg aria-hidden="true" className="site-github" viewBox="0 0 24 24">
      <path d="M12 .5a11.5 11.5 0 0 0-3.64 22.41c.58.1.79-.25.79-.56v-2c-3.2.7-3.88-1.36-3.88-1.36-.52-1.33-1.28-1.69-1.28-1.69-1.05-.71.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.76 2.7 1.25 3.36.96.1-.75.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.18-3.09-.12-.29-.51-1.46.11-3.05 0 0 .97-.31 3.16 1.18a10.9 10.9 0 0 1 5.76 0c2.19-1.49 3.15-1.18 3.15-1.18.63 1.59.24 2.76.12 3.05.74.8 1.18 1.83 1.18 3.09 0 4.42-2.69 5.39-5.26 5.68.41.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 12 .5Z" />
    </svg>
  );
}

/** An AI app's mark, from client-marks.ts: the app's own component where the mark is SVG, else the official picture. */
function ClientMark({ name }: { name: string }) {
  const picture = (CLIENT_PICTURES as Readonly<Record<string, { src: string; background: string; ink?: boolean }>>)[name];
  if (picture) {
    return <img alt="" className="site-client__picture" data-bare={picture.background === "none"} data-ink={picture.ink === true} height={176} loading="lazy" src={picture.src} width={176} />;
  }
  const mark = (CLIENT_MARKS as Readonly<Record<string, { connectorId?: string; icon?: ConnectorIconLike }>>)[name];
  const key = name.toLowerCase().replace(/\s+/g, "_");
  return <ConnectorMark connectorId={mark?.connectorId ?? key} icon={mark?.icon} name={name} />;
}

/** A source's own mark, at the size its place gives it. */
function Tile({ source }: { source: Source }) {
  return <ServiceMark id={source.id} name={source.name} />;
}

function MomentCard({ moment }: { moment: StageMoment }) {
  return (
    <article className="site-moment">
      <p className="site-moment__who">{moment.who}</p>
      {moment.ask ? <p className="site-moment__ask">{moment.ask}</p> : null}
      <p className="site-moment__message">{moment.message}</p>
      {moment.nights ? (
        <figure className="site-nights">
          <div aria-hidden="true" className="site-nights__bars">
            {moment.nights.map((night, index) => (
              // Bars only tell nights apart; the sentence above carries the finding.
              // biome-ignore lint/suspicious/noArrayIndexKey: the nights are a fixed, ordered list
              <span className="site-nights__bar" data-late={night.late} key={index} style={{ "--hours": night.hours, "--n": index } as CSSProperties} />
            ))}
          </div>
          <figcaption className="site-nights__key">
            <span>Sleep, last 14 nights</span>
            <span className="site-nights__late">Ordered after 10 pm</span>
          </figcaption>
        </figure>
      ) : null}
      {moment.stats ? (
        <dl className="site-stats">
          {moment.stats.map((stat) => (
            <div className="site-stats__item" key={stat.unit}>
              <dt className="site-stats__unit">
                <Tile source={stat.source} />
                {stat.unit}
              </dt>
              <dd className="site-stats__figure site-ink">{stat.figure}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {moment.rows ? (
        <ul className="site-proof">
          {moment.rows.map((row) => (
            <li className="site-proof__row" key={row.text}>
              <Tile source={{ id: row.id, name: row.source }} />
              <span className="site-proof__text">{row.text}</span>
              {row.when ? <span className="site-proof__when">{row.when}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="site-from">
        <span aria-hidden="true" className="site-from__marks">
          {moment.sources.map((source) => (
            <span className="site-from__mark" key={source.id}>
              <Tile source={source} />
            </span>
          ))}
        </span>
        <span>
          From {listOf(moment.sources.map((source) => source.name))}
        </span>
      </p>
      <DevelopmentLine className="site-moment__development" services={asBuilt(sourcesOf(moment))} />
    </article>
  );
}

function Fact({ children, title }: { children: ReactNode; title: string }) {
  return (
    <li className="site-fact">
      <h3 className="site-fact__title">{title}</h3>
      <p className="site-fact__body">{children}</p>
    </li>
  );
}

export default async function Page() {
  // Four cards are the hand-written ones of 9 December and two are drawn from the practice person's records (moments.ts). A card shows only when
  // every service it draws on is on the wall of the catalog the page is built with; those a person can get today come first, and the others say what is not offered yet.
  const moments = offeredFirst(momentsOnWall(await stageMoments(), BUILT_SERVICES.onWall), BUILT_SERVICES.offered);
  // The opening's marks: the thirty (STAGE_SERVICES), then any service a card draws on that has none of them (it has no place on a laptop; a phone shows it).
  const marked = new Set(STAGE_SERVICES.map((source) => source.id));
  const drawnOn = moments.flatMap(sourcesOf);
  const marks: Source[] = [...STAGE_SERVICES, ...drawnOn.filter((source, index) => !marked.has(source.id) && drawnOn.findIndex((other) => other.id === source.id) === index)];
  const approvalModel = await approvalExampleModel();

  return (
    <div className="site-page">
      <header className="site-bar">
        <a className="site-bar__home" href="#top">
          <Mark />
          DataConnect
        </a>
        <nav aria-label="Site" className="site-bar__links">
          <a className="site-bar__link" href="#sources">
            Data sources
          </a>
          <a className="site-bar__link" href="#app">
            The app
          </a>
          <a className="site-bar__link" href="#with">
            Use it with
          </a>
          <a className="site-bar__link" href="#host">
            Self-host
          </a>
        </nav>
        <div className="site-bar__acts">
          <ThemeToggle className="site-bar__theme" />
          <a className="site-bar__github" href={REPO}>
            <GitHubMark />
            <span>GitHub</span>
          </a>
          <DownloadLink className={buttonVariants({ className: "site-cta site-cta--small", size: "sm" })} short />
        </div>
      </header>

      <main id="top">
        <section aria-labelledby="open-title" className="site-open" data-stage={moments.length === 0 ? "none" : undefined}>
          <div className="site-open__text">
            <h1 className="site-display" id="open-title">
              Your AI, meet <span className="site-ink">your life.</span>
            </h1>
            <p className="site-lede site-open__lede">
              <OpeningParagraph />
            </p>
            <p className="site-open__acts">
              <DownloadLink className={buttonVariants({ className: "site-cta" })} />
              <a className={buttonVariants({ className: "site-cta", variant: "ghost" })} data-star="row" href={REPO}>
                <GitHubMark />
                Star on GitHub
              </a>
            </p>
            <DownloadLine className="site-open__note" linkClassName="site-inline" />
            <p className="site-open__note">
              Free and open source (Apache-2.0). Made by PDP-Connect, a Lab of LF Decentralized Trust. Runs on your computer, or on your own server with one
              Docker command.
            </p>
            <p className="site-open__note">
              Using ChatGPT or Claude?{" "}
              <a className="site-inline" href="#plans">
                Check your plan first
              </a>
              .
            </p>
          </div>

          {/* With no card to show there is no stage: no marks and no painted panel, and "Star on GitHub" stays among the buttons. */}
          {moments.length > 0 ? (
            <>
              <figure className="site-open__picture site-paint" data-paint="sand">
                <PaintCanvas />
                <Stage
                  cards={moments.map((moment) => (
                    <MomentCard key={moment.key} moment={moment} />
                  ))}
                  drawnFrom={moments.map(servicesOf)}
                  label="Things an AI can do with your life as context"
                  tabs={moments.map((moment) => moment.tab)}
                  tiles={asBuilt(marks).map((source) => ({ id: source.id, mark: <Tile source={source} />, offered: source.offered }))}
                />
              </figure>
              <p className="site-open__star">
                <a className={buttonVariants({ className: "site-cta", variant: "ghost" })} href={REPO}>
                  <GitHubMark />
                  Star on GitHub
                </a>
              </p>
            </>
          ) : null}
        </section>

        <section aria-labelledby="sources-title" className="site-section" id="sources">
          <div className="site-head">
            {/* The two looks of a chip, explained once. */}
            <Legend />
            <h2 className="site-h2" id="sources-title">
              Your life is scattered across dozens of apps. Bring it home.
            </h2>
            <p className="site-lede">
              <KindsSentence kinds={builtKinds("wall")} which="wall" /> <KindsSentence kinds={builtKinds("files")} which="files" />
            </p>
          </div>
          <ul className="site-areas">
            {BUILT_AREAS.map((area) => (
              <li className="site-area" key={area.key}>
                <h3 className="site-area__title">{area.title}</h3>
                <p className="site-area__line">{area.line}</p>
                <ul className="site-area__sources">
                  {area.sources.map((source) => (
                    <li className="site-chip" data-key={source.id} data-tier={BUILT_WALL.tiers[source.id]} key={source.id}>
                      <Tile source={source} />
                      {source.name}
                      <span className="sr-only site-chip__status">, {IN_DEVELOPMENT}</span>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
            {/* Services the catalog lists that the wall has no place for (none until the catalog gains one), and those a newer catalog brings after this page was built; live-catalog.tsx fills it. */}
            <li className="site-area" data-area="more" hidden={BUILT_WALL.extras.length === 0}>
              <h3 className="site-area__title">New</h3>
              <p className="site-area__line">{NEW_CARD_LINE}</p>
              <FreshSources extras={BUILT_WALL.extras} />
            </li>
            <li className="site-area site-area--more">
              <h3 className="site-area__title">Yours next</h3>
              <p className="site-area__line">Every data source is a small open source connector. If a service shows you your data, one can often be written for it.</p>
              <a className="site-more" href={CONNECTORS_REPO}>
                Build a connector
              </a>
            </li>
          </ul>
          <LiveCatalog
            areas={LIFE_AREAS.map((area) => ({ sources: area.sources.map(({ id, name }) => ({ id, name })) }))}
            builtAt={BUILT_CATALOG.generated_at}
            follow={!PINNED_BUILD}
            sameService={SAME_SERVICE}
          />
        </section>

        <section aria-labelledby="app-title" className="site-section" id="app">
          <div className="site-head site-head--centre">
            <p className="site-kicker">The app</p>
            <h2 className="site-h2" id="app-title">
              One quiet place for all of it.
            </h2>
            <p className="site-lede">Search your records, see what is new, and decide which app may read what.</p>
          </div>
          {/* Three pages of the app. Each caption is also the control that shows its page; no script. */}
          <div className="site-app">
            <figure className="site-window site-paint" data-paint="sage">
              <PaintCanvas />
              <div className="site-window__frame">
                <div aria-hidden="true" className="site-window__bar">
                  <span />
                  <span />
                  <span />
                </div>
                <div className="site-window__shots">
                  {APP_VIEWS.flatMap((view, index) =>
                    (["light", "dark"] as const).flatMap((theme) =>
                      (["laptop", "phone"] as const).map((device) => (
                        // One picture per page, theme and screen; the stylesheet shows the one for the chosen page, the page's theme and the screen: on a phone the
                        // app's own phone picture of the page, at its real size, never the laptop picture made small. Pictures that are not shown are not fetched.
                        <img
                          alt={view.alt}
                          className="site-window__shot"
                          data-device={device}
                          data-n={index}
                          data-shot={theme}
                          height={SHOT_SIZE[device].height}
                          key={`${view.key}-${theme}-${device}`}
                          loading="lazy"
                          src={`/shots/${view.key}${device === "phone" ? "-phone" : ""}-${theme}.webp`}
                          width={SHOT_SIZE[device].width}
                        />
                      )),
                    ),
                  )}
                </div>
              </div>
            </figure>
            <fieldset className="site-views">
              <legend className="sr-only">A page of the app</legend>
              {APP_VIEWS.map((view, index) => (
                <label className="site-view" key={view.key}>
                  <input className="sr-only" defaultChecked={index === 0} name="app-view" type="radio" value={index} />
                  <span className="site-view__title">{view.title}</span>
                  <span className="site-view__body">{view.body}</span>
                </label>
              ))}
            </fieldset>
          </div>
          <div className="site-app__note">
            <p>The pictures show a practice account.</p>
            <DevelopmentLine services={asBuilt(SAM_SERVICES)} />
          </div>
        </section>

        <section aria-labelledby="with-title" className="site-section" id="with">
          <div className="site-head">
            <p className="site-kicker">Use it with</p>
            <h2 className="site-h2" id="with-title">
              Bring it to the AI you already use.
            </h2>
            <p className="site-lede">
              DataConnect speaks MCP, the open standard assistants use to reach tools and data. If an app can add an MCP server, it can use your life as context: the
              parts you approve, and nothing else.
            </p>
          </div>
          <h3 className="site-h3" id="plans">
            Before you set it up, check your plan
          </h3>
          <dl className="site-clients site-clients--plans">
            {ASSISTANT_PLANS.map((assistant) => (
              <div className="site-clients__group" key={assistant.name}>
                <dt className="site-clients__title">{assistant.name}</dt>
                <dd className="site-plan">
                  <p className="site-plan__works">{assistant.works}</p>
                  <p className="site-plan__more">{assistant.more}</p>
                  {assistant.help ? (
                    <a className="site-more" href={assistant.help}>
                      {assistant.name}’s own help page
                    </a>
                  ) : null}
                </dd>
              </div>
            ))}
          </dl>
          <h3 className="site-h3">Apps that say they accept an MCP server</h3>
          <p className="site-plan__more">Not every one is tested with DataConnect. Some need a paid plan. Check the app’s own help first.</p>
          <dl className="site-clients site-clients--plans">
            {CLIENT_GROUPS.map((group) => (
              <div className="site-clients__group" key={group.title}>
                <dt className="site-clients__title">
                  {group.title}
                  <span className="site-clients__line">{group.line}</span>
                </dt>
                <dd className="site-clients__apps">
                  {group.apps.map((app) => (
                    <span className="site-client" key={app}>
                      <span aria-hidden="true" className="site-client__mark">
                        <ClientMark name={app} />
                      </span>
                      {app}
                    </span>
                  ))}
                </dd>
              </div>
            ))}
          </dl>
          <div className="site-how">
            <ol className="site-steps">
              <li className="site-step">
                <span aria-hidden="true" className="site-step__number site-ink">
                  1
                </span>
                <h3 className="site-step__title">Download DataConnect</h3>
                <p className="site-step__body">Install the desktop app, or start it on a server you own.</p>
              </li>
              <li className="site-step">
                <span aria-hidden="true" className="site-step__number site-ink">
                  2
                </span>
                <h3 className="site-step__title">Sign in to your services</h3>
                <p className="site-step__body">Sign in once, or import a file you export. Your records are stored on your computer, not with us. You need no account with us.</p>
              </li>
              <li className="site-step">
                <span aria-hidden="true" className="site-step__number site-ink">
                  3
                </span>
                <h3 className="site-step__title">Add it to your AI</h3>
                <p className="site-step__body">
                  The desktop app gets an address through Tailscale, ngrok or your own domain. Paste it into your assistant, approve what it may read, and ask anything
                  about your life. That service carries the requests, and some services can read them. The app tells you which. On your own server, you set up the address yourself and
                  start the container again with new settings:{" "}
                  <a className="site-inline" href={TUNNEL_GUIDE}>
                    see the steps
                  </a>
                  .
                </p>
              </li>
            </ol>
            <figure className="site-how__picture site-paint" data-paint="dusk">
              {/* The app's own words for this step (its Connect page), so the site cannot drift from what the app tells you. */}
              <div className="site-frame site-add">
                <p className="site-add__label">Server address</p>
                <p className="site-add__address">
                  <code>{EXAMPLE_ADDRESS}</code>
                </p>
                <fieldset className="site-add__apps">
                  <legend className="sr-only">Your assistant</legend>
                  {ASSISTANTS.map((assistant, index) => (
                    <label className="site-add__app" key={assistant.name}>
                      <input className="sr-only" defaultChecked={index === 0} name="add-to" type="radio" value={index} />
                      {assistant.name}
                    </label>
                  ))}
                </fieldset>
                <div className="site-add__panels">
                  {ASSISTANTS.map((assistant, index) => (
                    <div className="site-add__panel" data-n={index} key={assistant.name}>
                      <ol className="site-add__steps">
                        {assistant.steps.map((step) => (
                          <li className="site-add__step" key={step}>
                            {step}
                          </li>
                        ))}
                      </ol>
                      {assistant.commandForAddress ? (
                        <p className="site-add__command">
                          <code>{assistant.commandForAddress(EXAMPLE_ADDRESS)}</code>
                        </p>
                      ) : null}
                      {assistant.note ? <p className="site-add__note">{assistant.note}</p> : null}
                      {assistant.help ? (
                        <a className="site-more site-add__help" href={assistant.help}>
                          {assistant.name}’s own guide
                        </a>
                      ) : null}
                    </div>
                  ))}
                </div>
              </div>
            </figure>
          </div>
        </section>

        <section aria-labelledby="host-title" className="site-band site-paint" data-paint="night" data-theme="dark" id="host">
          <PaintCanvas />
          <div className="site-band__inner">
            <div className="site-band__text">
              <p className="site-kicker">Self-host</p>
              <h2 className="site-h2" id="host-title">
                Your computer. Or your own server.
              </h2>
              <p className="site-lede">
                Run the desktop app, or put DataConnect on a home server, a NAS or a cloud machine with Docker. Same app, same data. Your records are stored on the machine you choose, not with us.
              </p>
              <p className="site-band__links">
                <a className="site-more" href={SELF_HOST_GUIDE}>
                  Self-hosting guide
                </a>
                <span className="site-band__also">Docker Compose, Fly.io and Railway files included.</span>
              </p>
            </div>
            <div className="site-terminal">
              <div className="site-terminal__bar">
                <span className="site-terminal__name">your server</span>
                <CopyButton className="site-terminal__copy" text={oneLine(DOCKER_LINES)} />
              </div>
              <pre className="site-terminal__code">
                <code>
                  {DOCKER_LINES.map((line, index) => (
                    <span className="site-terminal__line" data-first={index === 0} key={line}>
                      {line}
                    </span>
                  ))}
                </code>
              </pre>
              <p className="site-terminal__next">
                Then open <code>http://localhost:7662/setup</code> on that machine, enter the <code>setupToken</code> from the logs and choose a password.
              </p>
              <p className="site-terminal__next">
                No screen there? First run <code>{TUNNEL_COMMAND}</code> on your computer, then open the same address.
              </p>
            </div>
          </div>
        </section>

        <section aria-labelledby="trust-title" className="site-section" id="trust">
          <div className="site-trust">
            <div>
              <div className="site-head">
                <p className="site-kicker">The basics, done properly</p>
                <h2 className="site-h2" id="trust-title">
                  You hold the keys.
                </h2>
              </div>
              <ul className="site-facts">
                <Fact title="It stays with you">Your records live on your computer or your server. There is no DataConnect cloud to trust or to breach.</Fact>
                <Fact title="You approve each app">
                  Choose the data source, the kind of data and the dates. What you leave unticked stays private. What you share, the app handles under its own
                  privacy terms.
                </Fact>
                <Fact title="You can look back">Activity shows when an app read your records. Removing an app stops later reads; it cannot take back what the app already read.</Fact>
                <Fact title="Open, all the way down">
                  Apache-2.0 code on GitHub, built on PDPP, an open standard for personal data.{" "}
                  <a className="site-inline" href={CONFORMANCE}>
                    Test results so far
                  </a>
                </Fact>
              </ul>
            </div>
            <figure className="site-trust__picture site-paint" data-paint="clay">
              <div className="site-approval">
                <iframe className="site-approval__frame" inert loading="lazy" scrolling="no" src="/approval-example" tabIndex={-1} title="An example of the page DataConnect shows when an app asks to read your data" />
                <p className="sr-only">{approvalExampleHeadline(approvalModel)}</p>
              </div>
            </figure>
          </div>
        </section>

        <section aria-labelledby="close-title" className="site-close site-paint" data-paint="dusk">
          <PaintCanvas />
          <div className="site-close__inner">
            <h2 className="site-display site-display--close" id="close-title">
              Your AI is ready. Introduce it to your life.
            </h2>
            <p className="site-open__acts">
              <DownloadLink className={buttonVariants({ className: "site-cta" })} />
              <a className={buttonVariants({ className: "site-cta", variant: "ghost" })} href={REPO}>
                <GitHubMark />
                Star on GitHub
              </a>
            </p>
            <DownloadLine className="site-open__note" linkClassName="site-inline" />
          </div>
        </section>
      </main>

      <footer className="site-footer">
        <div className="site-footer__top">
          <a className="site-bar__home" href="#top">
            <Mark />
            DataConnect
          </a>
          <nav aria-label="More" className="site-footer__links">
            <a className="site-footer__link" href={REPO}>
              GitHub
            </a>
            <a className="site-footer__link" href={`${REPO}/releases/latest`}>
              Releases
            </a>
            <a className="site-footer__link" href={CONNECTORS_REPO}>
              Connectors
            </a>
            <a className="site-footer__link" href={SELF_HOST_GUIDE}>
              Self-hosting
            </a>
            <a className="site-footer__link" href="https://pdpp.dev">
              PDPP
            </a>
          </nav>
        </div>
        {/* The first two paragraphs are the words LF Decentralized Trust asked PDP-Connect to put on pdpp.dev in August 2026; this site says the same. */}
        <div className="site-footer__legal">
          <p>
            DataConnect is part of PDP-Connect, an{" "}
            <a className="site-inline" href="https://www.lfdecentralizedtrust.org/">
              LF Decentralized Trust
            </a>{" "}
            Lab.
          </p>
          <p>
            Copyright © LF Decentralized Trust Labs a Series of LF Projects, LLC. For web site terms of use, trademark policy and other project policies please see{" "}
            <a className="site-inline" href="https://lfprojects.org">
              lfprojects.org
            </a>
            .
          </p>
          <p>
            Other names and logos on this page identify the services DataConnect works with and belong to their owners. DataConnect is independent of those
            services and is not endorsed by them.
          </p>
        </div>
      </footer>
    </div>
  );
}
