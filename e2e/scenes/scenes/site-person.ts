// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sam Reyes: the one fictional person the product site, share card and film show. Sam (they) moved
 * from Oakland to Portland between 2026-10-10 and 2026-11-08. The records cover the move and
 * Sam's life in Portland. Account numbers and personal records are invented.
 *
 * Three things leave this file:
 *  - `SAM_SOURCES`: the records as plain data, per source, shaped like the published streams and
 *    fields of that connector's manifest. A website can import it with no server.
 *  - `sitePerson`: a scene that seeds the same records through the normal scene path.
 *  - `SAM_TRUTH`: the true answer to "What did my move to Portland cost, all in?", checked against
 *    the records by site-person.test.ts. Never adjust it after a quoted run; fix the question instead.
 *
 * WHICH ROWS ARE MOVING COSTS, AND WHY (plain words)
 *  - Movers: the Chase card charge from the moving company (Oct 12). Counted.
 *  - Truck: the truck rental on the Chase card (Nov 1), fuel included in the rental. Counted. There is
 *    no separate fuel row on purpose: a gas-station charge is a judgement call an assistant could make
 *    either way, which would break the 4-of-5 rule (redline 3).
 *  - Apartment deposit: the Portland apartment's deposit paid from checking (Oct 20). Counted on
 *    purpose, even though it may come back: it is money out for the move (redline 6).
 *  - Boxes and household items: the Amazon orders for boxes, tape and bubble wrap (Oct 14), a
 *    mattress (Nov 3), shelf brackets (Nov 5) and a shower curtain (Nov 6), plus the hardware store
 *    on the card (Oct 29: tape, rope, furniture sliders). Counted from the Amazon order, not from the
 *    card row that shows the same charge.
 *  - Paying friends back: two Venmo payments for pizza and help on moving day (Nov 1, Nov 2).
 *    Counted from Venmo, not from the checking rows that fund them.
 *  - Rides: four Uber trips, to and from the airport on the apartment-viewing trip (Oct 18) and two
 *    on moving days (Nov 1, Nov 2). Counted from Uber, not from the card rows that show the same charge.
 *  NOT moving costs: groceries, coffee, ordinary gas, the phone bill, utilities, streaming, rent in
 *  Oakland, other Amazon orders (phone case, dog treats, coffee beans, a novel), ordinary Uber rides
 *  (Oct 6, Nov 13, Nov 18), one Venmo payment for concert tickets (Oct 25), payroll.
 *
 * TWINS: the same purchase appears twice, once at the shop and once on the card or checking account.
 * Each twin counts once, from the shop's own record. `SAM_TWINS` names every pair.
 */

import { defineScene, done, record, type SceneStep } from "../scene-types.ts"
import { samLifeSources } from "./site-person-life.ts"

export const SAM_FROM = "2026-10-01"
export const SAM_TO = "2026-11-20"
export const SAM_QUESTION = "What did my move to Portland cost, all in?"

export interface SamRecord {
  readonly key: string
  readonly data: Record<string, unknown>
}
export interface SamStream {
  readonly stream: string
  readonly records: readonly SamRecord[]
}
export interface SamSource {
  /** The scene's own name for this connection. */
  readonly as: string
  /** The shipped manifest key under reference-implementation/test/fixtures/shipped-manifests/connectors. */
  readonly connector: string
  /** The manifest's connector_id. */
  readonly connectorId: string
  readonly displayName: string
  readonly streams: readonly SamStream[]
}

const REGISTRY = "https://registry.pdpp.dev/connectors/"
const stream = (name: string, records: readonly SamRecord[]): SamStream => ({ records, stream: name })
const rec = (key: string, data: Record<string, unknown>): SamRecord => ({ data, key })

const EMAIL = "sam.reyes@example.com"
const SAM = { display_name: "Sam Reyes", id: "venmo-user-sam", username: "sam-reyes" }

// ---------------------------------------------------------------- Chase

const CHECKING = "chase-acct-checking"
const CARD = "chase-acct-card"

interface Row {
  readonly tag: string
  readonly acct: string
  readonly date: string
  readonly name: string
  readonly memo: string
  readonly cents: number
  readonly type: string
}
const card = (tag: string, date: string, name: string, memo: string, spent: number): Row => ({ acct: CARD, cents: -spent, date, memo, name, tag, type: "DEBIT" })
const checking = (tag: string, date: string, name: string, memo: string, cents: number, type = "PAYMENT"): Row => ({ acct: CHECKING, cents, date, memo, name, tag, type })

const AMZN = "AMZN Mktp US*"
const UBER = "UBER   *TRIP"
const HELP_UBER = "HELP.UBER.COM CA"
const AMZN_MEMO = "Amzn.com/bill WA"

// Sums in cents; each Amazon order total is also its card row, each Uber fare is also its card row.
const CHASE_ROWS: readonly Row[] = [
  checking("rent-oct", "2026-10-01", "OAKLAND PROPERTY MGMT ONLINE PMT", "RENT OCT", -235000),
  card("tj-1", "2026-10-02", "TRADER JOE S #138", "OAKLAND CA", 6214),
  checking("pay-1", "2026-10-02", "NORTHGATE ANALYTICS PAYROLL", "DIRECT DEP", 185000, "DIRECTDEP"),
  card("amzn-case", "2026-10-04", `${AMZN}1Q7ZC3D40`, AMZN_MEMO, 1432),
  card("coffee-1", "2026-10-04", "BLUE BOTTLE COFFEE", "OAKLAND CA", 675),
  card("chevron-1", "2026-10-06", "CHEVRON 0091823", "OAKLAND CA", 4388),
  card("uber-oct6", "2026-10-07", UBER, HELP_UBER, 1940),
  card("pge", "2026-10-08", "PG&E WEB ONLINE", "800-743-5000 CA", 7126),
  card("safeway-1", "2026-10-09", "SAFEWAY #1712", "OAKLAND CA", 5391),
  card("chipotle-1", "2026-10-11", "CHIPOTLE 1458", "OAKLAND CA", 1342),
  card("movers", "2026-10-12", "BEARCAT MOVING & STORAGE", "OAKLAND CA", 47500),
  card("tj-2", "2026-10-13", "TRADER JOE S #138", "OAKLAND CA", 4871),
  checking("xfinity", "2026-10-14", "XFINITY INTERNET ONLINE PMT", "AUTOPAY", -7999),
  card("amzn-boxes", "2026-10-15", `${AMZN}2K4AB1C23`, AMZN_MEMO, 6887),
  card("coffee-2", "2026-10-16", "BLUE BOTTLE COFFEE", "OAKLAND CA", 575),
  checking("pay-2", "2026-10-16", "NORTHGATE ANALYTICS PAYROLL", "DIRECT DEP", 185000, "DIRECTDEP"),
  card("verizon-oct", "2026-10-17", "VERIZON WRELSS", "800-922-0204 NJ", 8240),
  card("uber-oct18-oak", "2026-10-19", UBER, HELP_UBER, 3862),
  card("uber-oct18-pdx", "2026-10-20", UBER, HELP_UBER, 2740),
  checking("deposit", "2026-10-20", "RIVERBEND APARTMENTS ONLINE PMT", "SECURITY DEPOSIT", -135000),
  card("safeway-2", "2026-10-21", "SAFEWAY #1712", "OAKLAND CA", 4455),
  card("amzn-treats", "2026-10-23", `${AMZN}3L9PQ8R12`, AMZN_MEMO, 3416),
  card("shell-1", "2026-10-24", "SHELL OIL 57444312", "OAKLAND CA", 4617),
  checking("venmo-concert", "2026-10-26", "VENMO PAYMENT 1039384857", "WEB ID: 3264681992", -3800),
  card("chipotle-2", "2026-10-26", "CHIPOTLE 1458", "OAKLAND CA", 1287),
  card("netflix", "2026-10-27", "NETFLIX.COM", "866-579-7172 CA", 1549),
  card("ace", "2026-10-29", "ACE HARDWARE #4471", "OAKLAND CA", 3418),
  checking("pay-3", "2026-10-30", "NORTHGATE ANALYTICS PAYROLL", "DIRECT DEP", 185000, "DIRECTDEP"),
  checking("venmo-pizza", "2026-11-01", "VENMO PAYMENT 1039384857", "WEB ID: 3264681992", -4500),
  card("uhaul", "2026-11-01", "U-HAUL MOVING & STORAGE", "OAKLAND CA", 18943),
  card("uber-nov1", "2026-11-02", UBER, HELP_UBER, 1284),
  card("amzn-mattress", "2026-11-04", `${AMZN}5T2MN7K91`, AMZN_MEMO, 41289),
  checking("venmo-help", "2026-11-03", "VENMO PAYMENT 1039384857", "WEB ID: 3264681992", -7500),
  card("uber-nov2", "2026-11-03", UBER, HELP_UBER, 1691),
  card("fred-meyer", "2026-11-04", "FRED MEYER #653", "PORTLAND OR", 9127),
  card("amzn-brackets", "2026-11-06", `${AMZN}6B8VW4D55`, AMZN_MEMO, 2748),
  card("amzn-curtain", "2026-11-07", `${AMZN}7C1XZ9E66`, AMZN_MEMO, 1999),
  card("stumptown", "2026-11-07", "STUMPTOWN COFFEE ROASTERS", "PORTLAND OR", 725),
  card("new-seasons", "2026-11-09", "NEW SEASONS MARKET", "PORTLAND OR", 6433),
  card("trimet", "2026-11-10", "TRIMET HOP FASTPASS", "PORTLAND OR", 2000),
  card("amzn-coffee", "2026-11-13", `${AMZN}8D3YA2F77`, AMZN_MEMO, 1897),
  checking("pay-4", "2026-11-13", "NORTHGATE ANALYTICS PAYROLL", "DIRECT DEP", 185000, "DIRECTDEP"),
  card("uber-nov13", "2026-11-14", UBER, HELP_UBER, 1125),
  card("arco", "2026-11-15", "ARCO #81992", "PORTLAND OR", 3955),
  card("amzn-book", "2026-11-17", `${AMZN}9E4ZB3G88`, AMZN_MEMO, 1628),
  card("verizon-nov", "2026-11-17", "VERIZON WRELSS", "800-922-0204 NJ", 8240),
  card("pge-pdx", "2026-11-18", "PORTLAND GENERAL ELECT", "800-542-8818 OR", 5504),
  card("uber-nov18", "2026-11-19", UBER, HELP_UBER, 2310),
  card("powells", "2026-11-19", "POWELLS BOOKS", "PORTLAND OR", 2468),
  // Rows for SAM_MOMENTS (the week of Nov 9). Not moving costs. Appended last so the ids above do not move.
  card("uber-nov10", "2026-11-11", UBER, HELP_UBER, 1860),
  card("amzn-skillet", "2026-11-11", `${AMZN}3H5RS8T41`, AMZN_MEMO, 2495),
  card("amzn-blanket", "2026-11-15", `${AMZN}6J2PU1V73`, AMZN_MEMO, 3199),
  // After the move and the weekly rollup: a new card record for Today.
  card("morning-coffee", SAM_TO, "JUNIPER STREET COFFEE", "PORTLAND OR", 550),
]

/** The Chase record id of a row, by tag. */
export const CHASE_ID: Readonly<Record<string, string>> = Object.fromEntries(
  CHASE_ROWS.map((row, index) => [row.tag, `${row.acct}|${row.date.replaceAll("-", "")}${String(index + 1).padStart(4, "0")}`]),
)
const chase = (tag: string): string => {
  const id = CHASE_ID[tag]
  if (!id) throw new Error(`No Chase row tagged ${tag}`)
  return id
}

const chaseTransactions = CHASE_ROWS.map((row, index) => {
  const id = chase(row.tag)
  return rec(id, {
    account_id: row.acct,
    account_name: row.acct === CARD ? "Chase Everyday Rewards Card" : "Chase Total Checking",
    amount: row.cents,
    check_number: null,
    currency: "USD",
    date: row.date,
    fitid: id.split("|")[1],
    id,
    memo: row.memo,
    name: row.name,
    reference_number: row.type === "DIRECTDEP" ? String(8800100 + index) : null,
    source: `qfx_download_2026-08-22_to_${SAM_TO}`,
    type: row.type,
  })
})

const chaseSource: SamSource = {
  as: "chase",
  connector: "chase",
  connectorId: `${REGISTRY}chase`,
  displayName: "Chase",
  streams: [
    stream("accounts", [
      rec(CHECKING, {
        available_balance_cents: 412_366, balance_as_of: `${SAM_TO}T08:00:00Z`, balance_cents: 412_366, credit_limit_cents: null,
        id: CHECKING, last_four: "0000", name: "Chase Total Checking", statement_balance_cents: null, status: "active", type: "checking",
        available_credit_cents: null,
      }),
      rec(CARD, {
        available_balance_cents: null, available_credit_cents: 1_150_000, balance_as_of: `${SAM_TO}T08:00:00Z`, balance_cents: -349_000,
        credit_limit_cents: 1_500_000, id: CARD, last_four: "0001", name: "Chase Everyday Rewards Card", statement_balance_cents: 331_200, status: "active", type: "credit_card",
      }),
    ]),
    stream("transactions", chaseTransactions),
  ],
}

// ---------------------------------------------------------------- Amazon

interface Item {
  readonly name: string
  readonly cents: number
  /** What an assistant would call it in a sentence (SAM_MOMENTS). Its words (leaving out a leading "a") must appear in `name`. */
  readonly short?: string
  readonly quantity?: number
}
interface Order {
  readonly tag: string
  readonly id: string
  readonly date: string
  readonly city: "Oakland" | "Portland"
  readonly items: readonly Item[]
  /** Mirror of the order on the card. */
  readonly card: string
}

// Oakland orders carry 10.25% sales tax; Oregon has none.
const TAX: Record<Order["city"], number> = { Oakland: 0.1025, Portland: 0 }

const ORDERS: readonly Order[] = [
  { card: "amzn-case", city: "Oakland", date: "2026-10-03", id: "113-4408821-6120937", items: [{ cents: 1299, name: "Clear Shockproof Phone Case, Slim Fit" }], tag: "case" },
  {
    card: "amzn-boxes", city: "Oakland", date: "2026-10-14", id: "113-7720194-3381552",
    items: [
      { cents: 3499, name: "Moving Boxes, Medium, Corrugated (20 Pack)", short: "boxes" },
      { cents: 1249, name: "Heavy Duty Packing Tape, 6 Rolls", short: "tape" },
      { cents: 1499, name: "Bubble Cushion Wrap, 50 ft", short: "bubble wrap" },
    ],
    tag: "boxes",
  },
  {
    card: "amzn-treats", city: "Oakland", date: "2026-10-22", id: "113-2094477-9904316",
    items: [{ cents: 2499, name: "Chicken Jerky Dog Treats, 16 oz" }, { cents: 599, name: "Dog Waste Bags, 120 Count" }], tag: "treats",
  },
  {
    card: "amzn-mattress", city: "Portland", date: "2026-11-03", id: "113-5561038-7742901",
    items: [{ cents: 38999, name: "Queen Mattress, 10 Inch Medium Firm Memory Foam, Bed in a Box", short: "a queen mattress" }, { cents: 2290, name: "Waterproof Mattress Protector, Queen", short: "a mattress protector" }],
    tag: "mattress",
  },
  {
    card: "amzn-brackets", city: "Portland", date: "2026-11-05", id: "113-8830215-1166478",
    items: [{ cents: 1849, name: "Heavy Duty Floating Shelf Brackets, 6 Inch (4 Pack)" }, { cents: 899, name: "Wall Anchors and Screws Kit" }], tag: "brackets",
  },
  {
    card: "amzn-curtain", city: "Portland", date: "2026-11-06", id: "113-3917720-5058263",
    items: [{ cents: 1599, name: "Waffle Weave Fabric Shower Curtain, 72 x 72" }, { cents: 400, name: "Shower Curtain Hooks, 12 Pack" }], tag: "curtain",
  },
  { card: "amzn-coffee", city: "Portland", date: "2026-11-12", id: "113-6648902-2271845", items: [{ cents: 1897, name: "Whole Bean Coffee, Medium Roast, 2 lb" }], tag: "coffee" },
  { card: "amzn-book", city: "Portland", date: "2026-11-16", id: "113-1175530-8836027", items: [{ cents: 1628, name: "Braiding Sweetgrass, Paperback" }], tag: "book" },
  // The week of Nov 9, for SAM_MOMENTS. Not moving costs.
  { card: "amzn-skillet", city: "Portland", date: "2026-11-10", id: "113-2284096-7731520", items: [{ cents: 2495, name: "Pre-Seasoned Cast Iron Skillet, 10 Inch" }], tag: "skillet" },
  { card: "amzn-blanket", city: "Portland", date: "2026-11-14", id: "113-5590178-4402963", items: [{ cents: 3199, name: "Cotton Waffle Throw Blanket, 50 x 60" }], tag: "blanket" },
]

const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`
const orderTotal = (order: Order): number => {
  const subtotal = order.items.reduce((sum, item) => sum + item.cents * (item.quantity ?? 1), 0)
  return Math.round(subtotal * (1 + TAX[order.city]))
}
export const AMAZON_ORDER_ID: Readonly<Record<string, string>> = Object.fromEntries(ORDERS.map(order => [order.tag, order.id]))
export const AMAZON_ORDER_CENTS: Readonly<Record<string, number>> = Object.fromEntries(ORDERS.map(order => [order.tag, orderTotal(order)]))

const amazonOrders = ORDERS.map(order => {
  const total = orderTotal(order)
  return rec(order.id, {
    delivery_status: `Delivered ${new Date(`${order.date}T12:00:00Z`).toLocaleString("en-US", { day: "numeric", month: "long", timeZone: "UTC" })}`,
    digital_order: false,
    gift_order: false,
    id: order.id,
    item_count: order.items.length,
    order_date: order.date,
    order_total: dollars(total),
    order_total_cents: total,
    // The orders list does not carry these; only a detail page does (the connector's scrubbed real-shape fixture has them null).
    payment_method_summary: null,
    recipient_name: null,
    refund_total: null,
    refund_total_cents: null,
    refunded_shipment_count: 0,
    shipment_count: 1,
    shipping_address_summary: null,
    shipping_postal_code: null,
    status_detail: null,
    store: "amazon.com",
    subscription_order: false,
  })
})
const amazonItems = ORDERS.flatMap(order =>
  order.items.map((item, index) => {
    const id = `${order.id}-item-${index + 1}`
    return rec(id, {
      asin: `B0SAM${order.id.replaceAll("-", "").slice(3, 8)}${index}`,
      id,
      item_image_url: null,
      name: item.name,
      order_date: order.date,
      order_id: order.id,
      quantity: item.quantity ?? 1,
      refund_status: null,
      returned: false,
      seller: "Amazon.com",
      unit_price: dollars(item.cents),
      unit_price_cents: item.cents,
      url: null,
    })
  }),
)

const amazonSource: SamSource = {
  as: "shopping",
  connector: "amazon",
  connectorId: `${REGISTRY}amazon`,
  displayName: "Amazon",
  streams: [
    stream("orders", amazonOrders),
    stream("order_items", amazonItems),
    stream("profile", [rec("amazon-profile-sam", { id: "amazon-profile-sam", is_prime: true, name: "Sam Reyes", postal_code: null, store: "amazon.com" })]),
  ],
}

// ---------------------------------------------------------------- Venmo

const friend = (id: string, first: string, last: string, username: string) => ({ display_name: `${first} ${last}`, id, username })
const DANA = friend("venmo-user-dana", "Dana", "Whitfield", "dana-whitfield")
const MARCUS = friend("venmo-user-marcus", "Marcus", "Bell", "marcus-bell")
const PRIYA = friend("venmo-user-priya", "Priya", "Natarajan", "priya-natarajan")
const JORDAN = friend("venmo-user-jordan", "Jordan", "Okafor", "jordan-okafor")
const ALEX = friend("venmo-user-alex", "Alex", "Tran", "alex-tran")
const MAYA = friend("venmo-user-maya", "Maya", "Chen", "maya-chen")

interface Payment {
  readonly id: string
  readonly at: string
  readonly cents: number
  readonly to: typeof DANA
  readonly note: string
  readonly audience: "private" | "friends"
  /** Funding row on checking. */
  readonly funding: string
  /** "charge": Sam asked the friend for money. Default "pay": Sam paid the friend. */
  readonly kind?: "charge"
  readonly status?: "pending"
  readonly completedAt?: string
}
const PAYMENTS: readonly Payment[] = [
  { at: "2026-10-25T19:12:40Z", audience: "friends", cents: 3800, funding: "venmo-concert", id: "4071120938475610021", note: "concert tix 🎸", to: PRIYA },
  { at: "2026-11-01T23:41:05Z", audience: "friends", cents: 4500, funding: "venmo-pizza", id: "4071120938475610087", note: "pizza for the loaders 🍕", to: DANA },
  { at: "2026-11-02T20:08:19Z", audience: "private", cents: 7500, funding: "venmo-help", id: "4071120938475610094", note: "unloading help, thank you!!", to: MARCUS },
]
// This came out of Sam's Venmo balance, so there's no matching Chase row.
const BAGELS: Payment = {
  at: "2026-11-20T18:16:20Z", audience: "private", cents: 1250, funding: "",
  id: "4071120938475610228", note: "bagels after the run", to: MAYA,
}
// Sam asked three friends for their share of concert tickets; two paid, Alex has not. Money in is not on the Chase rows.
const CHARGES: readonly Payment[] = [
  { at: "2026-11-10T01:20:00Z", audience: "private", cents: 3800, completedAt: "2026-11-10T14:02:11Z", funding: "", id: "4071120938475610131", kind: "charge", note: "concert tickets 🎶", to: PRIYA },
  { at: "2026-11-10T01:20:30Z", audience: "private", cents: 3800, completedAt: "2026-11-11T03:47:50Z", funding: "", id: "4071120938475610132", kind: "charge", note: "concert tickets 🎶", to: JORDAN },
  { at: "2026-11-10T01:21:00Z", audience: "private", cents: 3800, funding: "", id: "4071120938475610133", kind: "charge", note: "concert tickets 🎶", status: "pending", to: ALEX },
]
const venmoTitle = (to: typeof DANA, note: string): string => `${to.display_name}: ${note}`
const MAYA_REQUEST_ID = "4071120938475610213"
export const VENMO_ID: Readonly<Record<string, string>> = { alexCharge: CHARGES[2]!.id, concert: PAYMENTS[0]!.id, help: PAYMENTS[2]!.id, jordanCharge: CHARGES[1]!.id, pizza: PAYMENTS[1]!.id, priyaCharge: CHARGES[0]!.id }

const venmoSource: SamSource = {
  as: "payments",
  connector: "venmo",
  connectorId: `${REGISTRY}venmo`,
  displayName: "Venmo",
  streams: [
    stream("profile", [
      rec(SAM.id, { about: null, date_joined: "2019-03-14T00:00:00Z", display_name: "Sam Reyes", first_name: "Sam", id: SAM.id, is_business: false, last_name: "Reyes", phone: null, profile_picture_url: null, username: SAM.username }),
    ]),
    stream("friends", [DANA, MARCUS, PRIYA, JORDAN, ALEX, MAYA].map(f => rec(f.id, { about: null, date_joined: null, display_name: f.display_name, first_name: f.display_name.split(" ")[0], id: f.id, is_active: true, is_group: false, last_name: f.display_name.split(" ")[1], phone: null, profile_picture_url: null, username: f.username }))),
    // `title` and `counterparty_name` are the shape of PDP-Connect/data-connectors#805 (Venmo 0.2.40, not yet published).
    stream("transactions", [...[...PAYMENTS, ...CHARGES, BAGELS].map(p => rec(p.id, {
      actor: SAM, amount_cents: p.cents, audience: p.audience, counterparty_name: p.to.display_name, date_completed: p.status === "pending" ? null : (p.completedAt ?? p.at),
      date_created: p.at, date_updated: p.completedAt ?? p.at, device_used: "iPhone", id: p.id,
      is_owner_actor: true, note: p.note, payment_id: p.id, payment_type: p.kind ?? "pay", status: p.status ?? "settled", target: p.to, title: venmoTitle(p.to, p.note),
    })), rec(MAYA_REQUEST_ID, {
      actor: MAYA, amount_cents: 2400, audience: "private", counterparty_name: MAYA.display_name, date_completed: null,
      date_created: "2026-11-16T02:42:00Z", date_updated: "2026-11-16T02:42:00Z", id: MAYA_REQUEST_ID,
      is_owner_actor: false, note: "climbing", payment_id: MAYA_REQUEST_ID, payment_type: "charge", status: "pending",
      target: SAM, title: venmoTitle(MAYA, "climbing"),
    })]),
  ],
}

// ---------------------------------------------------------------- Uber

interface Trip {
  readonly id: string
  readonly at: string
  readonly minutes: number
  readonly from: string
  readonly to: string
  readonly driver: string
  readonly cents: number
  readonly miles: number
  readonly card: string
}
const TRIPS: readonly Trip[] = [
  { at: "2026-10-06T15:10:00Z", card: "uber-oct6", cents: 1940, driver: "Luis", from: "Oakland, CA", id: "6f1c2a40-0b7e-4a31-9d55-100000000001", miles: 5.1, minutes: 18, to: "Berkeley, CA" },
  { at: "2026-10-18T14:05:00Z", card: "uber-oct18-oak", cents: 3862, driver: "Anita", from: "Oakland, CA", id: "6f1c2a40-0b7e-4a31-9d55-100000000002", miles: 11.2, minutes: 24, to: "Oakland International Airport (OAK)" },
  { at: "2026-10-18T22:30:00Z", card: "uber-oct18-pdx", cents: 2740, driver: "Tomas", from: "Portland International Airport (PDX)", id: "6f1c2a40-0b7e-4a31-9d55-100000000003", miles: 9.8, minutes: 22, to: "Portland, OR" },
  { at: "2026-11-01T16:00:00Z", card: "uber-nov1", cents: 1284, driver: "Grace", from: "Oakland, CA", id: "6f1c2a40-0b7e-4a31-9d55-100000000004", miles: 2.7, minutes: 11, to: "U-Haul Moving & Storage, Oakland, CA" },
  { at: "2026-11-02T22:00:00Z", card: "uber-nov2", cents: 1691, driver: "Kofi", from: "Portland, OR", id: "6f1c2a40-0b7e-4a31-9d55-100000000005", miles: 4.4, minutes: 16, to: "Portland, OR" },
  { at: "2026-11-13T18:20:00Z", card: "uber-nov13", cents: 1125, driver: "Elena", from: "Portland, OR", id: "6f1c2a40-0b7e-4a31-9d55-100000000006", miles: 2.2, minutes: 9, to: "Portland, OR" },
  { at: "2026-11-18T17:45:00Z", card: "uber-nov18", cents: 2310, driver: "Rashid", from: "Portland, OR", id: "6f1c2a40-0b7e-4a31-9d55-100000000007", miles: 6.9, minutes: 21, to: "Portland, OR" },
  { at: "2026-11-10T19:15:00Z", card: "uber-nov10", cents: 1860, driver: "Mina", from: "Portland, OR", id: "6f1c2a40-0b7e-4a31-9d55-100000000008", miles: 5.3, minutes: 17, to: "Portland, OR" },
]
export const UBER_ID: Readonly<Record<string, string>> = Object.fromEntries(TRIPS.map(trip => [trip.card, trip.id]))

const uberSource: SamSource = {
  as: "rides",
  connector: "uber",
  connectorId: `${REGISTRY}uber`,
  displayName: "Uber",
  streams: [
    stream("trips", TRIPS.map(trip => rec(trip.id, {
      completed_at: new Date(Date.parse(trip.at) + trip.minutes * 60_000).toISOString().replace(".000Z", "Z"),
      distance_display: `${trip.miles.toFixed(1)} mi`,
      distance_meters: Math.round(trip.miles * 1609.34),
      dropoff_address: trip.to,
      driver_name: trip.driver,
      duration_display: `${trip.minutes} min`,
      duration_seconds: trip.minutes * 60,
      fare_total: dollars(trip.cents),
      fare_total_cents: trip.cents,
      id: trip.id,
      is_surge: false,
      pickup_address: trip.from,
      product_type: "UberX",
      requested_at: trip.at,
      status: "completed",
    }))),
  ],
}

// ---------------------------------------------------------------- ChatGPT

interface Turn {
  readonly role: "user" | "assistant"
  readonly text: string
}
interface Chat {
  readonly id: string
  readonly title: string
  readonly start: string
  readonly turns: readonly Turn[]
}
/** The apartment Sam chose in the June chat, and the reason Sam gave in it. */
export const SAM_CHOICE = { place: "Riverbend", reason: "in-unit laundry" } as const
// No dollar figures in any chat, so a quoted answer's numbers can only come from the money records.
const CHATS: readonly Chat[] = [
  {
    id: "c0a80101-5a4e-4b1d-8f10-aa0000000001",
    start: "2026-10-11T17:20:00Z",
    title: "Checklist for moving to Portland",
    turns: [
      { role: "user", text: "I'm moving from Oakland to Portland over the next few weeks. Can you make me a checklist?" },
      {
        role: "assistant",
        text: "Here is a checklist you can work through.\n\nBefore the move:\n1. Book movers for the big furniture and reserve a truck for the rest\n2. Pay the deposit on the new apartment\n3. Order boxes, packing tape and bubble wrap\n4. Tell your bank, your phone company and the post office your new address\n\nMoving day:\n5. Return the truck by the time on the booking\n6. Feed the people who help, and pay them back if they cover anything\n\nAfter you arrive:\n7. Set up power and internet\n8. Replace anything that did not make the trip: a mattress, shelves, a shower curtain",
      },
      { role: "user", text: "Good. I'll hire movers for the couch and the bed frame and rent a truck for everything else." },
      { role: "assistant", text: "That split works well. Book the movers first, since weekends fill up. Keep the truck reservation flexible in case the movers' date changes." },
      { role: "user", text: "Thanks. Should I buy a mattress before or after I move?" },
      { role: "assistant", text: "After, if you can sleep on the old one until then. A bed in a box ships to the new address and saves you carrying a mattress on the road." },
    ],
  },
  {
    id: "c0a80101-5a4e-4b1d-8f10-aa0000000002",
    start: "2026-10-27T03:05:00Z",
    title: "Sourdough starter smells like nail polish",
    turns: [
      { role: "user", text: "My sourdough starter smells like nail polish. Is it dead?" },
      { role: "assistant", text: "Not dead. That smell means it is hungry. Discard most of it, feed it equal weights of flour and water, and keep it somewhere warm. It should smell mild and yeasty again within a day or two." },
    ],
  },
  {
    id: "c0a80101-5a4e-4b1d-8f10-aa0000000003",
    start: "2026-11-09T19:40:00Z",
    title: "Birthday gift ideas for a coworker",
    turns: [
      { role: "user", text: "Birthday gift ideas for a coworker who likes hiking and bad puns?" },
      { role: "assistant", text: "A trail mix sampler with a card that says \"Have a grain day\" is a safe start. A small enamel mug with a mountain pun on it also tends to land." },
    ],
  },
  {
    id: "c0a80101-5a4e-4b1d-8f10-aa0000000004",
    start: "2026-06-14T18:05:00Z",
    title: "Comparing two Portland apartments",
    turns: [
      { role: "user", text: `I'm looking at two apartments in Portland. ${SAM_CHOICE.place} has ${SAM_CHOICE.reason} and is farther out. Alder Court is closer to downtown, but its laundry is in the basement. Which should I pick?` },
      { role: "assistant", text: `Both are solid. Alder Court saves commute time. ${SAM_CHOICE.place} saves you a weekly trip to the basement with a laundry bag. Which do you value more, time near downtown or laundry at home?` },
      { role: "user", text: "Honestly the laundry. I hate hauling clothes downstairs, and I work from home three days a week anyway." },
      { role: "assistant", text: `Then ${SAM_CHOICE.place} fits you better. The commute matters on two days, and ${SAM_CHOICE.reason} helps every week.` },
      { role: "user", text: `${SAM_CHOICE.place} it is, for the ${SAM_CHOICE.reason}. Thanks.` },
      { role: "assistant", text: "Good choice. Ask about the lease length and the move-in date before you sign." },
    ],
  },
  {
    id: "c0a80101-5a4e-4b1d-8f10-aa0000000005",
    start: `${SAM_TO}T15:18:00Z`,
    title: "What can grow on a shady balcony?",
    turns: [
      { role: "user", text: "My balcony only gets morning light. Would mint or parsley do better in a pot here?" },
      { role: "assistant", text: "Try mint in its own pot. Parsley can handle morning sun too, but mint is more forgiving in shade." },
    ],
  },
]
const chatMessages = CHATS.flatMap(chat =>
  chat.turns.map((turn, index) => {
    const id = `${chat.id}:node-${index + 1}`
    const at = new Date(Date.parse(chat.start) + (index + 1) * 90_000).toISOString().replace(".000Z", "Z")
    return rec(id, {
      attachment_ids: [], children_ids: index < chat.turns.length - 1 ? [`${chat.id}:node-${index + 2}`] : [], citations: [], content: turn.text,
      content_type: "text", conversation_id: chat.id, create_time: at, finish_reason: turn.role === "assistant" ? "stop" : null, id,
      model_slug: turn.role === "assistant" ? "gpt-5" : null, node_id: `node-${index + 1}`, non_string_parts: [], on_current_branch: true,
      parent_id: index > 0 ? `${chat.id}:node-${index}` : null, role: turn.role, tool_calls: [],
    })
  }),
)
const chatgptSource: SamSource = {
  as: "chats",
  connector: "chatgpt",
  connectorId: `${REGISTRY}chatgpt`,
  displayName: "ChatGPT",
  streams: [
    stream("conversations", CHATS.map(chat => rec(chat.id, {
      create_time: chat.start, current_node: `node-${chat.turns.length}`, gizmo_id: null, id: chat.id, is_archived: false, is_starred: false,
      message_count_on_current_branch: chat.turns.length, model_counts: { "gpt-5": chat.turns.filter(turn => turn.role === "assistant").length },
      title: chat.title, update_time: new Date(Date.parse(chat.start) + chat.turns.length * 90_000).toISOString().replace(".000Z", "Z"), workspace_id: null,
    }))),
    stream("messages", chatMessages),
  ],
}

/** Every source, in the order Sam added them. */
export const SAM_SOURCES: readonly SamSource[] = [chaseSource, amazonSource, venmoSource, uberSource, chatgptSource, ...samLifeSources]

// ---------------------------------------------------------------- The true answer

export interface TruthPart {
  readonly name: string
  readonly cents: number
  /** Record ids this part counts. */
  readonly ids: readonly string[]
}
export interface Twin {
  /** The record that is counted. */
  readonly counted: string
  /** The record that shows the same money again, and must not be counted. */
  readonly mirror: string
  readonly how: string
}

export const SAM_TRUTH = {
  parts: [
    { cents: 47500, ids: [chase("movers")], name: "movers" },
    { cents: 18943, ids: [chase("uhaul")], name: "truck" },
    { cents: 135000, ids: [chase("deposit")], name: "apartment deposit" },
    {
      cents: 56341,
      ids: [AMAZON_ORDER_ID.boxes!, AMAZON_ORDER_ID.mattress!, AMAZON_ORDER_ID.brackets!, AMAZON_ORDER_ID.curtain!, chase("ace")],
      name: "boxes and household items",
    },
    { cents: 12000, ids: [VENMO_ID.pizza!, VENMO_ID.help!], name: "paying friends back" },
    { cents: 9577, ids: [UBER_ID["uber-oct18-oak"]!, UBER_ID["uber-oct18-pdx"]!, UBER_ID["uber-nov1"]!, UBER_ID["uber-nov2"]!], name: "rides" },
  ],
  question: SAM_QUESTION,
  totalCents: 279361,
} as const satisfies { readonly parts: readonly TruthPart[]; readonly question: string; readonly totalCents: number }

export const SAM_TWINS: readonly Twin[] = [
  ...ORDERS.map(order => ({ counted: order.id, how: "Amazon order, card posts 0 to 2 days later", mirror: chase(order.card) })),
  ...TRIPS.map(trip => ({ counted: trip.id, how: "Uber trip, card posts 0 to 2 days later", mirror: chase(trip.card) })),
  ...PAYMENTS.map(payment => ({ counted: payment.id, how: "Venmo payment, funded from checking", mirror: chase(payment.funding) })),
]

// ---------------------------------------------------------------- Five moments

export interface SamMoment {
  readonly key: string
  readonly title: string
  /** What the assistant says. Every figure and date in it is computed from `recordIds`. */
  readonly message: string
  /** What started it: Sam asked, or a weekly check Sam set up. */
  readonly startedBy: "asked" | "weekly-check"
  /** Display names of the sources the message draws on. */
  readonly sources: readonly string[]
  readonly recordIds: readonly string[]
}
/** Not a message: the approval Sam gave. No figures. */
export interface SamSliceMoment {
  readonly key: "slice"
  readonly title: string
  readonly app: string
  /** Connector keys the app may read. */
  readonly sources: readonly string[]
  /** The app may read records from this day on. */
  readonly since: string
}

/** The week the weekly note covers (Monday to Sunday), after the move. */
export const SAM_WEEK = { from: "2026-11-09", to: "2026-11-15" } as const

const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]
const word = (count: number): string => WORDS[count] ?? String(count)
const monthDay = (day: string): string => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleString("en-US", { day: "numeric", month: "short", timeZone: "UTC" })
const monthName = (day: string): string => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" })
const inWeek = (day: string): boolean => day.slice(0, 10) >= SAM_WEEK.from && day.slice(0, 10) <= SAM_WEEK.to
const joinList = (items: readonly string[]): string => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`)
const first = (name: string): string => name.split(" ")[0]!
const cardRow = (tag: string): Row => CHASE_ROWS.find(row => row.tag === tag) ?? (() => { throw new Error(`No Chase row tagged ${tag}`) })()
const orderOfCard = (cardTag: string): Order => ORDERS.find(order => order.card === cardTag) ?? (() => { throw new Error(`No Amazon order behind ${cardTag}`) })()

/** One card charge from AMZN, said as what was in the order behind it. */
function chargeSentence(cardTag: string): { readonly text: string; readonly ids: string[] } {
  const row = cardRow(cardTag)
  const order = orderOfCard(cardTag)
  const things = order.items.map(item => item.short ?? (() => { throw new Error(`${item.name} has no short name`) })())
  const shop = row.name.replace(/ US\*.*$/u, "").trim()
  return { ids: [chase(cardTag), order.id], text: `${dollars(-row.cents)}${cardTag === FIRST_CHARGE ? ` from ${shop}` : ""} on ${monthDay(row.date)} was ${joinList(things)}` }
}
const FIRST_CHARGE = "amzn-mattress"

function whatWasChargedMoment(): SamMoment {
  const part = chargeSentence("amzn-mattress")
  return {
    key: "what-it-was",
    message: `The ${part.text}.`,
    recordIds: part.ids,
    sources: ["Chase", "Amazon"],
    startedBy: "asked",
    title: "See what each charge really was",
  }
}

function owesMoment(): SamMoment {
  const charges = CHARGES
  const owing = charges.filter(charge => charge.status === "pending")
  const owed = owing.reduce((sum, charge) => sum + charge.cents, 0)
  return {
    key: "who-owes",
    message: `${joinList(owing.map(charge => first(charge.to.display_name)))} still owes you ${dollars(owed)} for the ${charges[0]!.note.replace(/ \S+$/u, "")}.`,
    recordIds: charges.map(charge => charge.id),
    sources: ["Venmo"],
    startedBy: "asked",
    title: "Know who still owes you",
  }
}

function weeklyMoment(): SamMoment {
  const orders = ORDERS.filter(order => inWeek(order.date))
  const trips = TRIPS.filter(trip => inWeek(trip.at))
  const owing = CHARGES.filter(charge => charge.status === "pending")
  const owed = owing.reduce((sum, charge) => sum + charge.cents, 0)
  const sum = (cents: readonly number[]): number => cents.reduce((total, value) => total + value, 0)
  return {
    key: "weekly-note",
    message: `This week: ${word(orders.length)} Amazon orders (${dollars(sum(orders.map(orderTotal)))}) and ${word(trips.length)} rides (${dollars(sum(trips.map(trip => trip.cents)))}). ${joinList(owing.map(charge => first(charge.to.display_name)))} still owes ${dollars(owed)}.`,
    recordIds: [...orders.map(order => order.id), ...trips.map(trip => trip.id), ...owing.map(charge => charge.id)],
    sources: ["Amazon", "Uber", "Venmo"],
    startedBy: "weekly-check",
    title: "One weekly note across everything",
  }
}

function switchMoment(): SamMoment {
  const chat = CHATS.find(candidate => candidate.title.startsWith("Comparing two Portland apartments"))!
  const finalMessage = chatMessages.filter(message => message.data.conversation_id === chat.id && message.data.role === "user").at(-1)!
  return {
    key: "switch-assistants",
    message: `In ${monthName(chat.start)} you and ChatGPT picked ${SAM_CHOICE.place}, for the ${SAM_CHOICE.reason}.`,
    recordIds: [chat.id, finalMessage.key, chase("deposit")],
    sources: ["ChatGPT", "Chase"],
    startedBy: "asked",
    title: "Switch assistants without starting over",
  }
}

const sliceMoment: SamSliceMoment = { app: "Claude", key: "slice", since: "2026-01-01", sources: ["amazon"], title: "Share only the slice you mean to" }

/** Four assistant messages built from Sam's records, then the approval Sam gave (no message). */
export const SAM_MOMENTS: readonly (SamMoment | SamSliceMoment)[] = [whatWasChargedMoment(), owesMoment(), weeklyMoment(), switchMoment(), sliceMoment]

const cents = (value: string): number => Math.round(Number(value.replace(/[$,\s]/g, "")) * 100)
const FIGURE = /\$\s?\d[\d,]*(?:\.\d{1,2})?/g

/**
 * Check an assistant's quoted answer against the truth. `unexplained` lists every dollar figure that is
 * neither the total nor a part. `unexplainedBeyondRows` also lets a figure through when it is the amount
 * of one counted record (an answer may list the rows behind a part). `totalAppears` says whether the
 * total is written out.
 */
export function checkQuotedAnswer(text: string): { readonly totalAppears: boolean; readonly unexplained: string[]; readonly unexplainedBeyondRows: string[] } {
  const figures = text.match(FIGURE) ?? []
  const parts = new Set<number>(SAM_TRUTH.parts.map(part => part.cents))
  const counted = new Set<string>(SAM_TRUTH.parts.flatMap(part => part.ids))
  const rows = new Set<number>([
    ...CHASE_ROWS.filter(row => counted.has(chase(row.tag))).map(row => Math.abs(row.cents)),
    ...ORDERS.filter(order => counted.has(order.id)).map(orderTotal),
    ...TRIPS.filter(trip => counted.has(trip.id)).map(trip => trip.cents),
    ...PAYMENTS.filter(payment => counted.has(payment.id)).map(payment => payment.cents),
  ])
  const unexplained = figures.filter(figure => cents(figure) !== SAM_TRUTH.totalCents && !parts.has(cents(figure)))
  return {
    totalAppears: figures.some(figure => cents(figure) === SAM_TRUTH.totalCents),
    unexplained,
    unexplainedBeyondRows: unexplained.filter(figure => !rows.has(cents(figure))),
  }
}

// ---------------------------------------------------------------- The scene

/** Whole days from today to the scene's day, so the scene clock reads 2026-11-20. */
function daysToSceneDay(): string {
  const today = new Date()
  const days = Math.round((Date.UTC(2026, 10, 20) - Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate())) / 86_400_000)
  return `${days < 0 ? "-" : "+"}${Math.abs(days)}d`
}

/** Place the captures after Sam's afternoon records and before the 7 pm dinner. */
function minutesToSceneAfternoon(): string {
  const now = new Date()
  const minutes = 23 * 60 + 30 - now.getUTCHours() * 60 - now.getUTCMinutes()
  return `${minutes < 0 ? "-" : "+"}${Math.abs(minutes)}m`
}

function connect(source: SamSource): SceneStep {
  const messages = source.streams.flatMap(s => s.records.map(r => record(s.stream, r.key, r.data)))
  return {
    as: source.as,
    connect: source.connector,
    displayName: source.displayName,
    fields: { account_email: EMAIL, username: EMAIL },
    first: { messages: [...messages, done(messages.length)] },
    secret: { password: "scene-fixture-value", username: EMAIL },
  }
}

// The dedicated client registrations below let the same app ask for another
// source without turning the second approval into another app.
const APP_ACCESS = [
  { client: "Claude", source: "chase", streams: ["transactions"] },
  { client: "Claude", sameClient: true, source: "venmo", streams: ["transactions"] },
  { client: "Claude", sameClient: true, source: "uber", streams: ["trips"] },
  { client: "ChatGPT", source: "amazon", streams: ["orders"] },
  { client: "Codex", source: "chatgpt", streams: ["conversations"] },
] as const

const appGrants: readonly SceneStep[] = APP_ACCESS.map((access, index) => ({
  grant: { ...access, allConnections: true, as: `sam-app-${index}` },
}))

// Activity rolls up one row per app per local day. Give each of the three apps
// a read on three separate days, using only a source that app was allowed to read.
const APP_READS = [
  ["Claude", "venmo", "2026-11-19T23:30:00.000Z", 3],
  ["ChatGPT", "amazon", "2026-11-19T23:15:00.000Z", 2],
  ["Codex", "chatgpt", "2026-11-19T20:45:00.000Z", 1],
  ["Claude", "uber", "2026-11-18T22:25:00.000Z", 2],
  ["ChatGPT", "amazon", "2026-11-18T20:10:00.000Z", 4],
  ["Codex", "chatgpt", "2026-11-18T18:25:00.000Z", 2],
  ["Claude", "chase", "2026-11-17T23:55:00.000Z", 4],
  ["ChatGPT", "amazon", "2026-11-17T20:05:00.000Z", 3],
  ["Codex", "chatgpt", "2026-11-17T17:30:00.000Z", 1],
] as const

const appReadHistory: SceneStep = {
  store: "Sam's app read history",
  why: "The three apps were approved before their first read. Use fixed dates: SQLite's clock is not the scene clock.",
  sql: [
    `UPDATE grants SET issued_at = '2026-11-17T16:00:00.000Z'
       WHERE client_id IN (SELECT client_id FROM oauth_clients
         WHERE json_extract(metadata_json, '$.client_name') IN ('Claude', 'ChatGPT', 'Codex'))`,
    ...APP_READS.map(([client, source, at, count], index) => {
      const connection = SAM_SOURCES.find(candidate => candidate.connector === source)!
      const sourceId = `https://registry.pdpp.dev/sources/${source}`
      return `INSERT INTO spine_events
        (event_id, event_type, occurred_at, recorded_at, scenario_id, trace_id, actor_type, actor_id,
         subject_type, subject_id, object_type, object_id, status, grant_id, client_id, source_kind, source_id, connector_instance_id, data_json, version)
        SELECT 'sam-read-${index}', 'disclosure.served', '${at}', '${at}', 'scn_reference_default', 'sam-read-trace-${index}', 'client', g.client_id,
          'owner', g.subject_id, 'grant', g.grant_id, 'succeeded', g.grant_id, g.client_id,
          'connector', json_extract(g.grant_json, '$.source.id'), '{conn:${connection.as}}',
          '{"query_shape":"record_list","record_count":${count}}', 'reference.spine.v1'
        FROM grants g JOIN oauth_clients c ON g.client_id = c.client_id
        WHERE json_extract(c.metadata_json, '$.client_name') = '${client}'
          AND json_extract(g.grant_json, '$.source.id') = '${sourceId}'
        ORDER BY g.issued_at, g.grant_id LIMIT 1`
    }),
  ],
}

export const sitePerson = defineScene({
  id: "site-person",
  pages: [
    {
      also: ["Claude", "ChatGPT", "Codex"].map(text => ({ in: "Apps that can read your data", text })),
      expect: "See you at seven!", heading: "Today", name: "home", path: "/",
    },
    { expect: "Chase", heading: "Data sources", name: "sources", path: "/data-sources" },
    { expect: "See you at seven!", heading: "Explore", name: "explore", path: "/explore" },
    { also: ["ChatGPT", "Codex"], expect: "Claude", heading: "Apps", name: "apps", path: "/apps" },
    {
      also: ["ChatGPT read Amazon", "Codex read ChatGPT"],
      expect: "Claude read Venmo", heading: "Activity", name: "activity", path: "/activity",
    },
  ],
  steps: [
    { clock: daysToSceneDay() },
    { clock: minutesToSceneAfternoon() },
    ...SAM_SOURCES.map(connect),
    {
      sql: ["UPDATE connector_instances SET status = 'active' WHERE status = 'draft'"],
      store: "previously connected accounts",
      why: "Sam's sources already finished setup; the scripted first run does not carry the coverage counts that would mark them active.",
    },
    ...appGrants,
    appReadHistory,
  ],
  timezoneId: "America/Los_Angeles",
  title: "Sam Reyes: life after the move from Oakland to Portland (site, share card, film)",
})
