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

import {
  Band,
  BandCell,
  Body,
  BodyLg,
  Caption,
  Carbon,
  Copyline,
  DataRow,
  DataRowDetail,
  DataRowMeta,
  DataRowWho,
  Display,
  DisplayMd,
  Endorse,
  Eyebrow,
  Heading,
  HumanSurface,
  IcButton,
  IcField,
  IcInput,
  KV,
  KVRow,
  Label,
  Monogram,
  ProtocolSurface,
  Scope,
  Sheet,
  SheetBody,
  SheetFoot,
  SheetHead,
  SheetSerial,
  SheetTitle,
  Table,
  TableCell,
  TableHeader,
  TableHeaderRow,
  TableRow,
  Tag,
  Title,
  Typed,
  TypedSm,
} from "@pdpp/brand-react";
import type { Metadata } from "next";
import { buttonClass } from "../(console)/components/button-class.ts";
import { CopyField } from "../(console)/components/copy-field.tsx";
import { CheckPage, ListPage, TaskPage, ThingPage } from "../(console)/components/page-kinds.tsx";
import { EmptyRows, Row, RowGroup } from "../(console)/components/row.tsx";
import { StateMark } from "../(console)/components/state-mark.tsx";

export const metadata: Metadata = {
  robots: { follow: false, index: false },
  title: "Ink Carbon — Design showcase",
};

// ─── Specimen panel ───────────────────────────────────────────────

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

function GrammarSpecimens() {
  return (
    <div style={{ display: "grid", gap: "3rem" }}>
      <ListPage action={<a className={buttonClass()} href="#add">Add a data source</a>} summary="3 sources, 1 needs you" technical="#technical" title="List page">
        <RowGroup action={<a href="#all">See all</a>} label="Rows: every trailing">
          <Row href="#source" mark={<Tile letter="V" />} name="Link row with a mark" second={<StateMark tone="attention">Sign in again</StateMark>} />
          <Row href="#time" name="Link row with a time" second="Second line" time="2 hours ago" />
          <Row action={<a className={buttonClass()} href="#pause">Pause</a>} name="Row with one action" second={<StateMark tone="accent">Syncing now</StateMark>} />
          <Row control={<input aria-label="Switch" type="checkbox" />} name="Row with a switch" second="Stored in this browser" />
          <Row name="Plain row" second="No trailing" />
        </RowGroup>
        <RowGroup label="Empty list">
          <EmptyRows add={{ href: "#create", label: "Create a token" }} note="Tokens you create appear here." />
        </RowGroup>
      </ListPage>
      <ThingPage
        mark={<Tile letter="V" />}
        state={<><StateMark tone="attention">Needs you: sign in again</StateMark><a className={buttonClass({ filled: true })} href="#sign-in">Sign in again</a></>}
        technical="#technical"
        title="Thing page"
        trail={[{ href: "#sources", label: "Data sources" }, { label: "Venmo" }]}
      >
        <RowGroup label="Manage">
          <Row href="#rename" name="Rename" second="The name shown in DataConnect" />
          <Row href="#again" name="Copy everything again" second="Starts over. Your records and sign-in are kept while it runs." />
        </RowGroup>
        <RowGroup label="Remove">
          <Row href="#remove" name="Remove Venmo" second="Deletes its records from this computer." tone="danger" />
        </RowGroup>
      </ThingPage>
      <TaskPage
        intro="One sentence about the task."
        submit={<><button className={buttonClass({ filled: true, large: true })} type="button">Allow</button><button className={buttonClass({ large: true })} type="button">Don't allow</button></>}
        title="Task page"
        trail={[{ href: "#apps", label: "Apps" }]}
      >
        <RowGroup label="What will be shared">
          <Row mark={<Tile letter="G" />} name="Gmail" second="Messages, labels" />
        </RowGroup>
        <RowGroup label="Copy field">
          <CopyField label="Server address" value="https://x.example" />
        </RowGroup>
      </TaskPage>
      <CheckPage technical="#technical" title="Check page" verdict="One thing needs you: the background service is stopped.">
        <RowGroup label="Checks">
          <Row name="Background service" second={<StateMark tone="danger">Stopped</StateMark>} action={<a className={buttonClass()} href="#start">Start it</a>} />
          <Row name="Database" second={<StateMark>Fine</StateMark>} />
        </RowGroup>
      </CheckPage>
      <div style={{ alignItems: "center", display: "flex", flexWrap: "wrap", gap: 12 }}>
        <button className={buttonClass({ filled: true, large: true })} type="button">Large filled</button>
        <button className={buttonClass({ large: true })} type="button">Large outlined</button>
        <button className={buttonClass({ filled: true })} type="button">Regular filled</button>
        <button className={buttonClass()} type="button">Regular outlined</button>
        <button className={buttonClass({ danger: true })} type="button">Remove</button>
        <span className="rr-g-chip">Chip</span>
        <StateMark tone="attention">Attention</StateMark>
        <StateMark tone="accent">Accent</StateMark>
        <StateMark tone="danger">Danger</StateMark>
        <StateMark>None</StateMark>
      </div>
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

      {/* ─── Buttons ─── */}
      <Section title="Buttons">
        <div style={{ alignItems: "center", display: "flex", flexWrap: "wrap", gap: "0.75rem" }}>
          <IcButton>Default</IcButton>
          <IcButton variant="human">Approve 3 streams</IcButton>
          <IcButton variant="ghost">Cancel</IcButton>
          <IcButton variant="destructive">Revoke</IcButton>
        </div>
        <div style={{ alignItems: "center", display: "flex", flexWrap: "wrap", gap: "0.75rem" }}>
          <IcButton size="sm">Default sm</IcButton>
          <IcButton size="sm" variant="human">
            Approve
          </IcButton>
          <IcButton size="sm" variant="ghost">
            Keep
          </IcButton>
          <IcButton size="sm" variant="destructive">
            Revoke
          </IcButton>
          <IcButton disabled>Disabled</IcButton>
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
            <IcButton size="sm" variant="destructive">
              Revoke
            </IcButton>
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
                <IcButton size="sm" variant="ghost">
                  Refuse all
                </IcButton>
                <IcButton size="sm" variant="human">
                  Approve 2 streams
                </IcButton>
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
          <BandCell k="last run" v="4m ago" />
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
