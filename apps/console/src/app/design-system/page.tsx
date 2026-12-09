// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * /design-system — Ink Carbon component showcase.
 *
 * Renders every Ink Carbon component in the dark and light themes for
 * visual design review. This route is the foundation's visual test suite.
 *
 * The page renders two columns: dark (left) and light (right) by
 * applying [data-theme] directly on each panel. Each component section
 * matches its preview/*.html specimen from the spec.
 *
 * Access at: /design-system — a top-level ungated route (sibling of
 * /consent, /owner, /device), deliberately OUTSIDE the owner console
 * tree so it is not caught by the connector-redirect catch-all nor the
 * owner-session DAL gate. (A folder name without a leading underscore is required —
 * App Router treats _-prefixed folders as private and excludes them
 * from routing, which is why /_design 404s.)
 */

import { Band, BandCell, Body, BodyLg, Caption, Carbon, Copyline, DataRow, DataRowDetail, DataRowMeta, DataRowWho, Display, DisplayMd, Endorse, Eyebrow, Heading, HumanSurface, IcField, IcInput, KV, KVRow, Label, Monogram, ProtocolSurface, Scope, Sheet, SheetBody, SheetFoot, SheetHead, SheetSerial, SheetTitle, Table, TableCell, TableHeader, TableHeaderRow, TableRow, Tag, Title, Typed, TypedSm } from "@pdpp/brand-react";
import { approvalLabels } from "@pdpp/display";
import { relativeTime } from "@pdpp/display/relative-time";
import { NEEDS_YOU, needsYouOf, recordsKept } from "@pdpp/display/standing-words";
import type { Metadata } from "next";
import { buttonClass } from "../(console)/components/button.tsx";
import { navTrail } from "../(console)/components/navigation-trail.ts";
import { Steps } from "../(console)/components/steps.tsx";
import { RecordRow } from "../(console)/components/record-row.tsx";
import { CopyField } from "../(console)/components/copy-field.tsx";
import { CheckPage, DocumentPage, ListPage, TaskPage, TechnicalPage, ThingPage } from "../(console)/components/page-kinds.tsx";
import { Field } from "../(console)/components/field.tsx";
import { EmptyRows, Row, RowGroup } from "../(console)/components/row.tsx";
import { StateMark } from "../(console)/components/state-mark.tsx";
import { Button } from "../(console)/components/button.tsx";

export const metadata: Metadata = {
  robots: { follow: false, index: false },
  title: "Ink Carbon — Design showcase",
};

// ─── Specimen panel ───────────────────────────────────────────────

/** Sample times are fixed against a fixed clock, so the specimen reads the same on every visit. */
const DEMO_NOW = Date.UTC(2026, 11, 8, 12);
function demoAgo(ms: number): string {
  return relativeTime(DEMO_NOW - ms, { now: DEMO_NOW, language: "en-US", zone: 0 });
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section style={{ marginBottom: "2.5rem" }}>
      <div
        style={{
          borderBottom: "1px solid var(--border)",
          color: "var(--muted-foreground)",
          fontFamily: "var(--font-mono)",
          fontSize: "0.625rem",
          fontWeight: 500,
          letterSpacing: "0.1em",
          marginBottom: "0.75rem",
          paddingBottom: "0.375rem",
          textTransform: "uppercase",
        }}
      >
        {title}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>{children}</div>
    </section>
  );
}

// ─── Grammar specimens ────────────────────────────────────────────
// Every shape in every variant. A page file supplies only what these take.

const Tile = ({ letter }: { letter: string }) => (
  <span
    aria-hidden="true"
    style={{
      alignItems: "center",
      background: "var(--muted)",
      border: "1px solid var(--border)",
      borderRadius: "26%",
      display: "inline-flex",
      fontWeight: 600,
      justifyContent: "center",
    }}
  >
    {letter}
  </span>
);

/** One specimen: what it is, when to use it, then the shape itself. */
function Spec({ name, use, children }: { name: string; use: string; children: React.ReactNode }) {
  return (
    <RowGroup label={name} note={use}>
      <div className="rr-g-stack">{children}</div>
    </RowGroup>
  );
}

function GrammarSpecimens() {
  return (
    <div style={{ display: "grid", gap: "3rem" }}>
      <Spec name="ListPage" use="A page that lists things (Data sources, Apps, Tokens, Settings). At most one head button: the add.">
        <ListPage action={<a className={buttonClass()} href="#add">Add a data source</a>} summary={`3 sources, ${needsYouOf("1")}`} technical="#technical" title="List page">
          <RowGroup action={<a href="#all">See all</a>} label="Rows: every trailing" note="A group's one optional line under its label.">
            <Row href="#source" mark={<Tile letter="V" />} name="Link row with a mark" second={<StateMark tone="attention">Sign in again</StateMark>} />
            <Row href="#time" name="Link row with a time" second="Second line" time={demoAgo(2 * 3_600_000)} />
            <Row action={<Button tone="outlined">Pause</Button>} name="Row with one action" second={<StateMark tone="accent">Syncing now</StateMark>} />
            <Row control={<input aria-label="Switch" type="checkbox" />} name="Row with a switch" second="Stored in this browser" />
            <Row external href="#release" name="DataConnect 0.7.63" second="See the latest version" />
            <Row name="Plain row" second="No trailing" />
          </RowGroup>
          <RowGroup label="Empty list, with its add row">
            <EmptyRows add={{ href: "#create", label: "Create a token" }} note="Tokens you create appear here." />
          </RowGroup>
          <RowGroup label="Empty list, nothing to add here">
            <EmptyRows note="No app has read your data yet." />
          </RowGroup>
        </ListPage>
      </Spec>
      <Spec name="ThingPage" use="One thing (a source, an app, a sync, a record). Its mark and name, a state line with its one action, then groups; actions are rows, Remove is the last group.">
        <ThingPage
          mark={<Tile letter="V" />}
          state={<><StateMark tone="attention">{NEEDS_YOU}: sign in again</StateMark><a className={buttonClass({ tone: "filled" })} href="#sign-in">Sign in again</a></>}
          technical="#technical"
          title="Thing page"
          trail={navTrail("/data-sources", { label: "Venmo" })}
        >
          <RowGroup label="Manage">
            <Row href="#rename" name="Rename" second="The name shown in DataConnect" />
            <Row href="#again" name="Copy everything again" second={`Starts over. ${recordsKept("en-US", ["records", "sign-in"])}`} />
          </RowGroup>
          <RowGroup label="Remove">
            <Row href="#keep" name="Disconnect" second={`Syncing stops. ${recordsKept("en-US")}`} />
            <Row href="#remove" name="Delete Venmo" second="Deletes its records from this computer." tone="danger" />
          </RowGroup>
        </ThingPage>
      </Spec>
      <Spec name="TaskPage" use="Something the person does once (add a source, a setup step, approve a request). The facts to decide are on the page, never folded; one filled button, last; full width only on a phone.">
        <TaskPage
          intro="One sentence about the task."
          submit={<><Button size="large" tone="filled">Allow</Button><Button size="large" tone="outlined">{approvalLabels.deny}</Button></>}
          title="Task page"
          trail={navTrail("/apps")}
        >
          <RowGroup label="What will be shared">
            <Row mark={<Tile letter="G" />} name="Gmail" second="Messages, labels" />
          </RowGroup>
          <RowGroup label="Copy field">
            <CopyField label="Server address" value="https://x.example" />
          </RowGroup>
        </TaskPage>
      </Spec>
      <Spec name="CheckPage" use="What went wrong or how things stand (Server, What arrived). A one-sentence verdict, then a row per check; a check that is not fine carries its fix as the row's action.">
        <CheckPage technical="#technical" title="Check page" verdict={`${needsYouOf("One thing")}: the background service is stopped.`}>
          <RowGroup label="Checks">
            <Row action={<Button tone="outlined">Start it</Button>} name="Background service" second={<StateMark tone="danger">Stopped</StateMark>} />
            <Row name="Database" second={<StateMark>Fine</StateMark>} />
          </RowGroup>
        </CheckPage>
      </Spec>
      <Spec name="TechnicalPage" use="The page Technical details opens: ids, raw answers and logs. The one kind that sets raw values in monospace and may fold.">
        <TechnicalPage intro="For whoever is helping with a problem." title="Technical details" trail={navTrail("/settings", { label: "Technical details" })}>
          <RowGroup label="Ids">
            <Row name="Connection" second={<code>conn_8f2a91</code>} />
          </RowGroup>
          <RowGroup label="Last answer">
            <pre>{'{ "status": "ok", "records": 1204 }'}</pre>
          </RowGroup>
        </TechnicalPage>
      </Spec>
      <Spec name="DocumentPage" use="Something to read (Privacy): headings and paragraphs at reading width.">
        <DocumentPage title="Document page">
          <h2>What leaves this computer</h2>
          <p>Only what you choose to share, with the apps you choose.</p>
        </DocumentPage>
      </Spec>
      <Spec name="Button" use="Regular (36px) for every button; large (44px) only for a Task's one filled button and the action of a needs-you row. Tone: filled is the page's one main action; outlined for the rest; danger for removal; quiet for a toggle or Show all; link for an action inside a sentence. Width is the label's. A link drawn as a button takes buttonClass({ size, tone }).">
        <div className="rr-g-buttons">
          <Button size="large" tone="filled">Large filled</Button>
          <Button size="large" tone="outlined">Large outlined</Button>
          <Button size="large" tone="danger">Large danger</Button>
        </div>
        <div className="rr-g-buttons">
          <Button tone="filled">Regular filled</Button>
          <Button tone="outlined">Regular outlined</Button>
          <Button tone="danger">Remove</Button>
          <Button tone="quiet">Show all 12</Button>
          <Button tone="link">Limit what it sees</Button>
          <Button disabled tone="outlined">Disabled</Button>
        </div>
        <div className="rr-g-buttons">
          <a className={buttonClass({ tone: "filled" })} href="#link">A link drawn filled</a>
          <a className={buttonClass()} href="#link">A link drawn outlined</a>
        </div>
      </Spec>
      <Spec name="Field" use="Every form: label above, a 40px control, one help line under, the submit right under the fields at the regular size.">
        <form className="rr-g-form">
          <Field help="The name shown in DataConnect." id="ds-name" label="Name">
            <input defaultValue="Venmo personal" id="ds-name" />
          </Field>
          <Field id="ds-password" label="Password">
            <input id="ds-password" placeholder="At least 15 characters" type="password" />
          </Field>
          <Field id="ds-select" label="How often">
            <select defaultValue="hour" id="ds-select"><option value="hour">Every hour</option><option value="day">Every day</option></select>
          </Field>
          <Field help="A number is drawn narrow." id="ds-number" label="Days to copy">
            <input defaultValue={30} id="ds-number" type="number" />
          </Field>
          <Field id="ds-text" label="Why are you changing this?">
            <textarea id="ds-text" rows={2} />
          </Field>
          <label className="rr-g-check" htmlFor="ds-check">
            <input id="ds-check" type="checkbox" />
            <span>A choice is a box and its sentence on one line.</span>
          </label>
          <div className="rr-g-form__submit">
            <Button tone="filled" type="button">Save</Button>
            <Button tone="outlined" type="button">Cancel</Button>
          </div>
        </form>
      </Spec>
      <Spec name="CopyField" use="A value the person copies (an address, a command): the value in tabular type and a small Copy inside the field.">
        <CopyField label="Server address" value="https://dataconnect.example" />
      </Spec>
      <Spec name="StateMark" use={`One way to say state: attention (${NEEDS_YOU.toLowerCase()}), accent (happening now), danger (only a failure that lost something, and removal), none. Never a typed ! or a bordered box.`}>
        <div className="rr-g-buttons">
          <StateMark tone="attention">Attention</StateMark>
          <StateMark tone="accent">Accent</StateMark>
          <StateMark tone="danger">Danger</StateMark>
          <StateMark>None</StateMark>
        </div>
      </Spec>
      <Spec name="Small marks" use="A filter chip (32px, one height), the page tag above a title, a value shown once to be kept.">
        <div className="rr-g-buttons">
          <span className="rr-g-chip">Last 7 days</span>
          <span className="rr-g-tag">Experimental</span>
        </div>
        <pre className="rr-g-code">ABCD-EFGH-IJKL-MNOP</pre>
      </Spec>
    </div>
  );
}

function ThemePanel({ theme, label }: { theme: "dark" | "light"; label: string }) {
  return (
    <div
      className={theme === "dark" ? "dark" : undefined}
      data-theme={theme}
      style={{
        background: "var(--background)",
        color: "var(--foreground)",
        flex: 1,
        fontFamily: "var(--font-sans)",
        minWidth: 0,
        padding: "2rem",
      }}
    >
      <div style={{ marginBottom: "2rem" }}>
        <Eyebrow>{label}</Eyebrow>
      </div>

      {/* ─── Grammar: the shapes every page is made of (GRAMMAR.md) ─── */}
      <Section title="Grammar — page kinds">
        <GrammarSpecimens />
        <RowGroup label="Steps"><Steps steps={[{ title: "Add a data source", state: "done" }, { title: "Connect your assistant", state: "current", content: <Row name="ChatGPT" href="/connect-an-app?app=chatgpt" /> }, { title: "Ask it something", state: "later" }]} /></RowGroup>
        <RowGroup label="Record row"><RecordRow language="en-US" now={Date.parse("2026-11-28T12:00:00Z")} zone={0} entry={{connectorId:"steam",connectionId:"example",connectionDisplayName:"Steam",recordId:"example",stream:"owned_games",kind:"titled",displayIsSemantic:true,displayAt:"2026-11-28T11:58:00Z",emittedAt:"2026-11-28T11:58:00Z",preview:{kind:"titled",title:"Portal 2"}}} /></RowGroup>
      </Section>

      {/* ─── Type scale ─── */}
      <Section title="Type scale">
        <Display as="div">Display lg</Display>
        <DisplayMd as="div">Display md</DisplayMd>
        <Heading as="div">Heading</Heading>
        <Title as="div">Title / card header</Title>
        <BodyLg as="div">Body large — intro paragraph</BodyLg>
        <Body as="div">Body — standard body text</Body>
        <Label as="div">Label — UI label</Label>
        <Caption as="div">Caption — helper text</Caption>
        <Typed as="div">typed · protocol · voice · 2026-01-15</Typed>
        <TypedSm as="div">grant_abc123def456 · typed-sm</TypedSm>
        <Eyebrow>Eyebrow — section marker</Eyebrow>
      </Section>

      {/* ─── Endorsements (status badges) ─── */}
      <Section title="Endorsements — spent color">
        <div style={{ alignItems: "center", display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
          <Endorse status="active" />
          <Endorse status="continuous" />
          <Endorse status="expiring" />
          <Endorse status="revoked" />
          <Endorse status="denied" />
        </div>
        <div style={{ alignItems: "center", display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
          <Endorse label="recorded" status="active" />
          <Endorse label="expires in 3 days" status="expiring" />
          <Endorse label="open-ended" status="continuous" />
        </div>
      </Section>

      {/* ─── Tags ─── */}
      <Section title="Tags — taxonomy labels">
        <div style={{ display: "flex", flexWrap: "wrap", gap: "0.5rem" }}>
          <Tag>statements</Tag>
          <Tag>transactions</Tag>
          <Tag>identity</Tag>
          <Tag>read-only</Tag>
          <Tag>v1.2.0</Tag>
        </div>
      </Section>

      {/* ─── Inputs ─── */}
      <Section title="Inputs + Fields">
        <IcInput placeholder="grant_abc123def456" />
        <IcField hint="The OAuth client identifier issued at registration." htmlFor="client-id-demo" label="Client ID">
          <IcInput defaultValue="client_1a2b3c4d5e6f" id="client-id-demo" />
        </IcField>
        <IcField htmlFor="redirect-demo" label="Redirect URI">
          <IcInput id="redirect-demo" placeholder="https://app.example.com/callback" />
        </IcField>
      </Section>

      {/* ─── Sheet ─── */}
      <Section title="Sheet — paper artifact">
        <Sheet>
          <SheetHead>
            <SheetTitle>Acme Data Corp</SheetTitle>
            <SheetSerial>grant_abc123def456</SheetSerial>
          </SheetHead>
          <SheetBody>
            <KV>
              <KVRow k="status">
                <Endorse status="active" />
              </KVRow>
              <KVRow k="issued">2026-01-15T09:00:00Z</KVRow>
              <KVRow k="expires">2026-09-01T00:00:00Z</KVRow>
              <KVRow k="scopes">read:statements · read:transactions</KVRow>
            </KV>
          </SheetBody>
          <SheetFoot>
            <Copyline />
            <Button tone="danger">
              Revoke
            </Button>
          </SheetFoot>
        </Sheet>
      </Section>

      {/* ─── Carbon duplicate ─── */}
      <Section title="Carbon — server's retained copy (max 2/screen)">
        <Carbon>
          <Sheet>
            <SheetHead>
              <SheetTitle>Pending consent — Acme Data Corp</SheetTitle>
              <SheetSerial>req_pending_xyz</SheetSerial>
            </SheetHead>
            <SheetBody>
              <Scope
                description="Your financial statements and balances."
                name="read:statements"
                terms="read · 90 days"
              />
              <Scope description="Individual transaction records." name="read:transactions" terms="read · 90 days" />
              <Scope description="Your name and contact details." name="read:identity" off terms="read · session" />
            </SheetBody>
            <SheetFoot>
              <Copyline>Carbon pressed — your copy stays here</Copyline>
              <div style={{ display: "flex", gap: "0.5rem" }}>
                <Button tone="outlined">
                  Refuse all
                </Button>
                <Button tone="filled">
                  Approve 2 streams
                </Button>
              </div>
            </SheetFoot>
          </Sheet>
        </Carbon>
      </Section>

      {/* ─── KV block ─── */}
      <Section title="KV — typed record block">
        <div style={{ maxWidth: 340 }}>
          <KV>
            <KVRow k="grant id">grant_abc123def456</KVRow>
            <KVRow k="client">Acme Data Corp</KVRow>
            <KVRow k="status">
              <Endorse status="active" />
            </KVRow>
            <KVRow k="issued">2026-01-15T09:00:00Z</KVRow>
            <KVRow k="expires">2026-09-01T00:00:00Z</KVRow>
            <KVRow k="projection">statements · transactions</KVRow>
          </KV>
        </div>
      </Section>

      {/* ─── Band ─── */}
      <Section title="Band — stat strip">
        <Band>
          <BandCell k="grants" v="14" />
          <BandCell k="streams" v="6" />
          <BandCell k="records" v="4,201" />
          <BandCell k="last run" v={demoAgo(4 * 60_000)} />
        </Band>
      </Section>

      {/* ─── Monogram ─── */}
      <Section title="Monogram — 2-letter client mark">
        <div style={{ display: "flex", gap: "0.75rem" }}>
          <Monogram name="Acme Data Corp" />
          <Monogram name="First Bank" />
          <Monogram name="Chase" />
          <Monogram name="OpenAI" />
          <Monogram name="Meta Platforms" />
        </div>
      </Section>

      {/* ─── Data rows ─── */}
      <Section title="DataRow — grant list rows">
        <div
          className="pdpp-data-list"
          style={{ "--cols": "26px minmax(0,1.2fr) minmax(0,1.6fr) 110px 120px" } as React.CSSProperties}
        >
          <DataRow>
            <Monogram name="Acme Data Corp" />
            <DataRowWho id="grant_abc123" title="Acme Data Corp" />
            <DataRowDetail>statements · transactions</DataRowDetail>
            <span>
              <Endorse status="active" />
            </span>
            <DataRowMeta>2026-09-01</DataRowMeta>
          </DataRow>
          <DataRow>
            <Monogram name="First Bank" />
            <DataRowWho id="grant_def456" title="First Bank" />
            <DataRowDetail>identity · accounts</DataRowDetail>
            <span>
              <Endorse status="expiring" />
            </span>
            <DataRowMeta>2026-06-20</DataRowMeta>
          </DataRow>
          <DataRow revoked>
            <Monogram name="Old App" />
            <DataRowWho id="grant_xyz789" title="Old App" />
            <DataRowDetail>statements</DataRowDetail>
            <span>
              <Endorse status="revoked" />
            </span>
            <DataRowMeta>Revoked 2026-03-01</DataRowMeta>
          </DataRow>
        </div>
      </Section>

      {/* ─── Table ─── */}
      <Section title="Table — aligned list primitive">
        <Table cols="minmax(0,1.5fr) minmax(0,2fr) 100px 110px">
          <TableHeaderRow>
            <TableHeader>Client</TableHeader>
            <TableHeader>Scopes</TableHeader>
            <TableHeader>Status</TableHeader>
            <TableHeader numeric>Expires</TableHeader>
          </TableHeaderRow>
          <TableRow>
            <TableCell>Acme Data Corp</TableCell>
            <TableCell>statements · transactions</TableCell>
            <TableCell>
              <Endorse status="active" />
            </TableCell>
            <TableCell numeric>2026-09-01</TableCell>
          </TableRow>
          <TableRow>
            <TableCell>First Bank</TableCell>
            <TableCell>identity</TableCell>
            <TableCell>
              <Endorse status="expiring" />
            </TableCell>
            <TableCell numeric>2026-06-20</TableCell>
          </TableRow>
          <TableRow>
            <TableCell>Old App</TableCell>
            <TableCell>statements</TableCell>
            <TableCell>
              <Endorse status="revoked" />
            </TableCell>
            <TableCell numeric>—</TableCell>
          </TableRow>
        </Table>
      </Section>

      {/* ─── Scope rows ─── */}
      <Section title="Scope — consent scope rows">
        <Sheet>
          <SheetHead>
            <SheetTitle>Acme Data Corp requests</SheetTitle>
            <SheetSerial>req_xyz789</SheetSerial>
          </SheetHead>
          <div>
            <Scope
              description="Your monthly statements and running balances."
              name="read:statements"
              terms="read · 90 days"
            />
            <Scope description="Individual debit/credit records." name="read:transactions" terms="read · 90 days" />
            <Scope
              description="Your name and email for display purposes."
              name="read:identity"
              off
              terms="read · session"
            />
          </div>
        </Sheet>
      </Section>

      {/* ─── Surface wrappers ─── */}
      <Section title="Surfaces — temperature tints">
        <ProtocolSurface style={{ padding: "1rem" }}>
          <Typed>protocol surface — machine-authored content</Typed>
          <br />
          <TypedSm>IDs, projections, scopes, grant metadata</TypedSm>
        </ProtocolSurface>
        <HumanSurface style={{ padding: "1rem" }}>
          <Body as="span">human surface — owner-authored content</Body>
          <br />
          <Caption>Display names, consent text, human-readable descriptions</Caption>
        </HumanSurface>
      </Section>
    </div>
  );
}

export default function InkCarbonShowcase() {
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        minHeight: "100vh",
      }}
    >
      {/* Page header */}
      <div
        style={{
          alignItems: "baseline",
          background: "var(--card)",
          borderBottom: "1px solid var(--border-strong)",
          display: "flex",
          justifyContent: "space-between",
          padding: "1.5rem 2rem",
        }}
      >
        <span className="pdpp-heading" style={{ fontFamily: "var(--font-sans)", fontSize: "1.25rem", fontWeight: 700 }}>
          Ink Carbon — Foundation showcase
        </span>
        <span
          className="pdpp-typed-sm"
          style={{ color: "var(--muted-foreground)", fontFamily: "var(--font-mono)", fontSize: "0.6875rem" }}
        >
          Phase 1 · /design-system
        </span>
      </div>

      {/* Two-column: dark | light */}
      <div style={{ display: "flex", flex: 1 }}>
        <ThemePanel label="Dark — operator console (primary)" theme="dark" />
        <div style={{ background: "var(--border-strong)", flexShrink: 0, width: 1 }} />
        <ThemePanel label="Light — paper mode" theme="light" />
      </div>
    </div>
  );
}
