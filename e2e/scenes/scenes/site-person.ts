// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sam Reyes: the one fictional person the product site, share card and film show. Sam (they) moved
 * from Oakland to Portland between 2026-10-10 and 2026-11-08. The records cover the move and
 * Sam's life in Portland. Account numbers and personal records are invented.
 *
 * Sam's account holds exactly the nine data sources a new person can add today: Amazon, Apple Contacts,
 * ChatGPT, Gmail, GroupMe, Jellyfin, Reddit, Steam and YNAB. Every record fits the shipped manifest of its
 * connector (site-person.test.ts). Six example answers (SAM_MOMENTS) are built from these records.
 *
 * WHEN THINGS ARRIVE. Sam added the nine sources three weeks before the scene day (`CONNECTED_DAYS_BEFORE`), then each source synced
 * once more on the scene day, before 3:30 pm. A record with no date of its own (a library, a profile, contacts, an address book, a
 * game never played) is placed by when it arrived, so it arrives with the first sync: three weeks ago, not today. A record with a date
 * of its own that falls on the scene day arrives in today's sync. So Today and Explore lead with what happened today.
 *
 * Three things leave this file:
 *  - `SAM_SOURCES`: the records as plain data, per source, shaped like the published streams and
 *    fields of that connector's manifest. A website can import it with no server.
 *  - `sitePerson`: a scene that seeds the same records through the normal scene path.
 *  - `SAM_TRUTH`: the true answer to "What did my move to Portland cost, all in?", checked against
 *    the records by site-person.test.ts. Never adjust it after a quoted run; fix the question instead.
 *
 * WHICH ROWS ARE MOVING COSTS, AND WHY (plain words)
 *  - Movers: the YNAB transaction for the moving company (Oct 12). Counted.
 *  - Truck: the truck rental in YNAB (Nov 1), fuel included in the rental. Counted. There is no separate
 *    fuel row on purpose: a gas-station charge is a judgement call an assistant could make either way,
 *    which would break the 4-of-5 rule (redline 3).
 *  - Apartment deposit: the Portland apartment's deposit in YNAB (Oct 20). Counted on purpose, even
 *    though it may come back: it is money out for the move (redline 6).
 *  - Boxes and household items: the Amazon orders for boxes, tape and bubble wrap (Oct 14), a
 *    mattress (Nov 3), shelf brackets (Nov 5) and a shower curtain (Nov 6), plus the hardware store
 *    in YNAB (Oct 29: tape, rope, furniture sliders). Counted from the Amazon order, not from the
 *    YNAB transaction that shows the same charge.
 *  - Paying friends back: two Venmo payments for pizza and help on moving day, which YNAB records as
 *    payments to Venmo (Nov 1, Nov 3). Counted from those YNAB transactions.
 *  - Rides: four Uber trips, to and from the airport on the apartment-viewing trip (Oct 19, Oct 20) and two
 *    on moving days (Nov 2, Nov 3). Counted from their YNAB transactions (Uber posts a day or two later).
 *  NOT moving costs: groceries, coffee, ordinary gas, the phone bill, utilities, streaming, rent in
 *    Oakland, other Amazon orders (phone case, dog treats, coffee beans, a novel), ordinary Uber rides
 *    (Oct 7, Nov 14, Nov 19), one Venmo payment for concert tickets (Oct 26), payroll, and the three
 *    deposits from clients (money in).
 *
 * TWINS: the same purchase appears twice, once at the shop and once in YNAB. Each twin counts once, from
 * the shop's own record. `SAM_TWINS` names every pair (Amazon orders only: Uber and Venmo are not sources).
 */

import { defineScene, done, record, type SceneMessage, type SceneStep } from "../scene-types.ts"
import { addDays, generatedChats, LARCH_SUBJECT, LEASE_SUBJECT, localDay, MAYA_DINNER, MAYA_MARATHON, SAM_EMAIL, SAM_GROUPME_ID, samLifeSources, SCENE_DAY } from "./site-person-life.ts"

export const SAM_FROM = "2026-10-01"
export const SAM_TO = SCENE_DAY
/** Sam added the nine data sources this many days before the scene day: a record with no date of its own arrived then, not today. */
export const CONNECTED_DAYS_BEFORE = 21
export const CONNECTED_ON = addDays(SCENE_DAY, -CONNECTED_DAYS_BEFORE)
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

const EMAIL = SAM_EMAIL

// ---------------------------------------------------------------- YNAB

const BUDGET_ID = "b1d2c3e4-5f60-4a71-8b92-0c3d4e5f6a7b"
const ACCOUNT_ID = "a7c4e1f0-2b3d-4c5e-9f60-1a2b3c4d5e6f"

interface Row {
  readonly tag: string
  readonly date: string
  /** The payee a person would recognise. */
  readonly payee: string
  /** The bank's own text, as it came in. */
  readonly original: string
  readonly memo: string | null
  /** Signed: money out is negative. */
  readonly cents: number
}
const AMZN = "AMZN Mktp US*"
const UBER = "UBER   *TRIP"
const HELP_UBER = "HELP.UBER.COM CA"
const AMZN_MEMO = "Amzn.com/bill WA"
const VENMO = "VENMO PAYMENT 1039384857"
const VENMO_MEMO = "WEB ID: 3264681992"
const spent = (tag: string, date: string, payee: string, original: string, memo: string | null, cents: number): Row => ({ cents: -cents, date, memo, original, payee, tag })
const received = (tag: string, date: string, payee: string, original: string, memo: string | null, cents: number): Row => ({ cents, date, memo, original, payee, tag })
const amazon = (tag: string, date: string, code: string, cents: number): Row => spent(tag, date, "Amazon", `${AMZN}${code}`, AMZN_MEMO, cents)
const uber = (tag: string, date: string, cents: number): Row => spent(tag, date, "Uber", UBER, HELP_UBER, cents)
const payroll = (tag: string, date: string): Row => received(tag, date, "Northgate Analytics", "NORTHGATE ANALYTICS PAYROLL", "DIRECT DEP", 185000)

// Sums in cents; each Amazon order total is also a transaction, each Uber fare is also a transaction.
const YNAB_ROWS: readonly Row[] = [
  spent("rent-oct", "2026-10-01", "Oakland Property Management", "OAKLAND PROPERTY MGMT ONLINE PMT", "RENT OCT", 235000),
  spent("tj-1", "2026-10-02", "Trader Joe's", "TRADER JOE S #138", "OAKLAND CA", 6214),
  payroll("pay-1", "2026-10-02"),
  amazon("amzn-case", "2026-10-04", "1Q7ZC3D40", 1432),
  spent("coffee-1", "2026-10-04", "Blue Bottle Coffee", "BLUE BOTTLE COFFEE", "OAKLAND CA", 675),
  spent("chevron-1", "2026-10-06", "Chevron", "CHEVRON 0091823", "OAKLAND CA", 4388),
  uber("uber-oct6", "2026-10-07", 1940),
  spent("pge", "2026-10-08", "PG&E", "PG&E WEB ONLINE", "800-743-5000 CA", 7126),
  spent("safeway-1", "2026-10-09", "Safeway", "SAFEWAY #1712", "OAKLAND CA", 5391),
  spent("chipotle-1", "2026-10-11", "Chipotle", "CHIPOTLE 1458", "OAKLAND CA", 1342),
  spent("movers", "2026-10-12", "Bearcat Moving & Storage", "BEARCAT MOVING & STORAGE", "OAKLAND CA", 47500),
  spent("tj-2", "2026-10-13", "Trader Joe's", "TRADER JOE S #138", "OAKLAND CA", 4871),
  spent("xfinity", "2026-10-14", "Xfinity", "XFINITY INTERNET ONLINE PMT", "AUTOPAY", 7999),
  amazon("amzn-boxes", "2026-10-15", "2K4AB1C23", 6887),
  spent("coffee-2", "2026-10-16", "Blue Bottle Coffee", "BLUE BOTTLE COFFEE", "OAKLAND CA", 575),
  payroll("pay-2", "2026-10-16"),
  spent("verizon-oct", "2026-10-17", "Verizon", "VERIZON WRELSS", "800-922-0204 NJ", 8240),
  uber("uber-oct18-oak", "2026-10-19", 3862),
  uber("uber-oct18-pdx", "2026-10-20", 2740),
  spent("deposit", "2026-10-20", "Riverbend Apartments", "RIVERBEND APARTMENTS ONLINE PMT", "SECURITY DEPOSIT", 135000),
  spent("safeway-2", "2026-10-21", "Safeway", "SAFEWAY #1712", "OAKLAND CA", 4455),
  amazon("amzn-treats", "2026-10-23", "3L9PQ8R12", 3416),
  spent("shell-1", "2026-10-24", "Shell", "SHELL OIL 57444312", "OAKLAND CA", 4617),
  spent("venmo-concert", "2026-10-26", "Venmo", VENMO, VENMO_MEMO, 3800),
  spent("chipotle-2", "2026-10-26", "Chipotle", "CHIPOTLE 1458", "OAKLAND CA", 1287),
  spent("netflix", "2026-10-27", "Netflix", "NETFLIX.COM", "866-579-7172 CA", 1549),
  spent("ace", "2026-10-29", "Ace Hardware", "ACE HARDWARE #4471", "OAKLAND CA", 3418),
  payroll("pay-3", "2026-10-30"),
  spent("venmo-pizza", "2026-11-01", "Venmo", VENMO, VENMO_MEMO, 4500),
  spent("uhaul", "2026-11-01", "U-Haul", "U-HAUL MOVING & STORAGE", "OAKLAND CA", 18943),
  uber("uber-nov1", "2026-11-02", 1284),
  amazon("amzn-mattress", "2026-11-04", "5T2MN7K91", 41289),
  spent("venmo-help", "2026-11-03", "Venmo", VENMO, VENMO_MEMO, 7500),
  uber("uber-nov2", "2026-11-03", 1691),
  spent("fred-meyer", "2026-11-04", "Fred Meyer", "FRED MEYER #653", "PORTLAND OR", 9127),
  amazon("amzn-brackets", "2026-11-06", "6B8VW4D55", 2748),
  amazon("amzn-curtain", "2026-11-07", "7C1XZ9E66", 1999),
  spent("stumptown", "2026-11-07", "Stumptown Coffee Roasters", "STUMPTOWN COFFEE ROASTERS", "PORTLAND OR", 725),
  spent("new-seasons", "2026-11-09", "New Seasons Market", "NEW SEASONS MARKET", "PORTLAND OR", 6433),
  spent("trimet", "2026-11-10", "TriMet", "TRIMET HOP FASTPASS", "PORTLAND OR", 2000),
  amazon("amzn-coffee", "2026-11-13", "8D3YA2F77", 1897),
  payroll("pay-4", "2026-11-13"),
  uber("uber-nov13", "2026-11-14", 1125),
  spent("arco", "2026-11-15", "ARCO", "ARCO #81992", "PORTLAND OR", 3955),
  amazon("amzn-book", "2026-11-17", "9E4ZB3G88", 1628),
  spent("verizon-nov", "2026-11-17", "Verizon", "VERIZON WRELSS", "800-922-0204 NJ", 8240),
  spent("pge-pdx", "2026-11-18", "Portland General Electric", "PORTLAND GENERAL ELECT", "800-542-8818 OR", 5504),
  uber("uber-nov18", "2026-11-19", 2310),
  spent("powells", "2026-11-19", "Powell's Books", "POWELLS BOOKS", "PORTLAND OR", 2468),
  // Rows for SAM_MOMENTS (the week of Nov 9). Not moving costs. Appended so the ids above do not move.
  uber("uber-nov10", "2026-11-11", 1860),
  amazon("amzn-skillet", "2026-11-11", "3H5RS8T41", 2495),
  amazon("amzn-blanket", "2026-11-15", "6J2PU1V73", 3199),
  // After the move: a new transaction for Today.
  spent("morning-coffee", SAM_TO, "Juniper Street Coffee", "JUNIPER STREET COFFEE", "PORTLAND OR", 550),
  spent("lunch-groceries", SAM_TO, "New Seasons Market", "NEW SEASONS MARKET", "PORTLAND OR", 3817),
  // Money in from two clients (the third, Henderson & Co., has not paid). Not moving costs.
  received("brightline", "2026-10-22", "Brightline Studio", "BRIGHTLINE STUDIO PAYMENT", null, 180000),
  received("okafor", "2026-10-27", "Okafor Design", "OKAFOR DESIGN PAYMENT", null, 95000),
]

/** The YNAB record id of a transaction, by tag. */
export const YNAB_ID: Readonly<Record<string, string>> = Object.fromEntries(
  YNAB_ROWS.map((row, index) => [row.tag, `4a7b9c10-2d3e-4f50-8a1b-${String(index + 1).padStart(12, "0")}`]),
)
const ynab = (tag: string): string => {
  const id = YNAB_ID[tag]
  if (!id) throw new Error(`No YNAB transaction tagged ${tag}`)
  return id
}

const ynabTransactions = YNAB_ROWS.map(row => {
  const id = ynab(row.tag)
  const milliunits = row.cents * 10
  return rec(id, {
    account_id: ACCOUNT_ID, account_name: "Checking", account_type: "checking", amount: milliunits, approved: true, budget_id: BUDGET_ID,
    category_id: null, category_name: null, cleared: "cleared", date: row.date, debt_transaction_type: null, deleted: false, flag_color: null, flag_name: null,
    id, import_id: `YNAB:${milliunits}:${row.date}:1`, import_payee_name: row.payee, import_payee_name_original: row.original, is_split: false,
    matched_transaction_id: null, memo: row.memo, payee_id: null, payee_name: row.payee, subtransactions: [], transfer_account_id: null, transfer_transaction_id: null,
  })
})

const ynabSource: SamSource = {
  as: "ynab",
  connector: "ynab",
  connectorId: `${REGISTRY}ynab`,
  displayName: "YNAB",
  streams: [
    stream("budgets", [
      rec(BUDGET_ID, {
        currency_decimal_digits: 2, currency_decimal_separator: ".", currency_group_separator: ",", currency_iso_code: "USD", currency_symbol: "$",
        currency_symbol_first: true, date_format_string: "MM/DD/YYYY", deleted: false, first_month: "2026-08-01", id: BUDGET_ID,
        last_modified_on: `${CONNECTED_ON}T08:00:00Z`, last_month: "2026-11-01", name: "Sam's budget",
      }),
    ]),
    stream("accounts", [
      rec(ACCOUNT_ID, {
        budget_id: BUDGET_ID, closed: false, debt_escrow_amounts: null, debt_interest_rates: null, debt_minimum_payments: null, deleted: false,
        direct_import_in_error: false, direct_import_linked: true, id: ACCOUNT_ID, last_reconciled_at: `${SAM_TO}T08:00:00Z`, name: "Checking", note: null,
        on_budget: true, transfer_payee_id: null, type: "checking",
      }),
    ]),
    stream("transactions", ynabTransactions),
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
  /** Mirror of the order in YNAB (the tag of its transaction). */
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
    items: [{ cents: 38999, name: "Queen mattress, medium firm", short: "a queen mattress" }, { cents: 2290, name: "Mattress protector, queen", short: "a mattress protector" }],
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
/** About 400 more chats, so Sam has 412 created in 2026. Titles only. */
const GENERATED_CHATS = generatedChats(CHATS.map(chat => chat.start))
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
    stream("conversations", [
      ...CHATS.map(chat => rec(chat.id, {
        create_time: chat.start, current_node: `node-${chat.turns.length}`, gizmo_id: null, id: chat.id, is_archived: false, is_starred: false,
        message_count_on_current_branch: chat.turns.length, model_counts: { "gpt-5": chat.turns.filter(turn => turn.role === "assistant").length },
        title: chat.title, update_time: new Date(Date.parse(chat.start) + chat.turns.length * 90_000).toISOString().replace(".000Z", "Z"), workspace_id: null,
      })),
      // The rest of the year's chats: a title and a time each. Their messages are not in the scene (the conversation list is
      // synced; a conversation's messages are a separate stream that holds only the chats above).
      ...GENERATED_CHATS.map(chat => rec(chat.id, {
        create_time: chat.start, current_node: "node-2", gizmo_id: null, id: chat.id, is_archived: false, is_starred: false,
        message_count_on_current_branch: 2, model_counts: { "gpt-5": 1 },
        title: chat.title, update_time: new Date(Date.parse(chat.start) + 3 * 90_000).toISOString().replace(".000Z", "Z"), workspace_id: null,
      })),
    ]),
    stream("messages", chatMessages),
  ],
}

/** Every source, in the order Sam added them. */
export const SAM_SOURCES: readonly SamSource[] = [ynabSource, amazonSource, chatgptSource, ...samLifeSources]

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
    { cents: 47500, ids: [ynab("movers")], name: "movers" },
    { cents: 18943, ids: [ynab("uhaul")], name: "truck" },
    { cents: 135000, ids: [ynab("deposit")], name: "apartment deposit" },
    {
      cents: 56341,
      ids: [AMAZON_ORDER_ID.boxes!, AMAZON_ORDER_ID.mattress!, AMAZON_ORDER_ID.brackets!, AMAZON_ORDER_ID.curtain!, ynab("ace")],
      name: "boxes and household items",
    },
    { cents: 12000, ids: [ynab("venmo-pizza"), ynab("venmo-help")], name: "paying friends back" },
    { cents: 9577, ids: [ynab("uber-oct18-oak"), ynab("uber-oct18-pdx"), ynab("uber-nov1"), ynab("uber-nov2")], name: "rides" },
  ],
  question: SAM_QUESTION,
  totalCents: 279361,
} as const satisfies { readonly parts: readonly TruthPart[]; readonly question: string; readonly totalCents: number }

export const SAM_TWINS: readonly Twin[] = ORDERS.map(order => ({ counted: order.id, how: "Amazon order, YNAB posts 0 to 2 days later", mirror: ynab(order.card) }))

// ---------------------------------------------------------------- The moments

export interface SamStat {
  /** The count, written as a figure. */
  readonly figure: string
  readonly unit: string
  /** Connector key of the source the count comes from. */
  readonly connector: string
}
export interface SamMoment {
  readonly key: string
  readonly title: string
  /** What Sam asked, when Sam asked. */
  readonly ask?: string
  /** What the assistant says. Every figure and date in it is computed from `recordIds`. */
  readonly message: string
  /** What started it: Sam asked, or the assistant spoke up an hour before dinner. */
  readonly startedBy: "asked" | "an-hour-before-dinner"
  /** Display names of the sources the message draws on. */
  readonly sources: readonly string[]
  readonly recordIds: readonly string[]
  /** Which of the records the card shows as rows, when the site's usual choice would hide the point. Empty: no rows. */
  readonly show?: readonly string[]
  /** Counts the card shows as figures; each is a count of records. */
  readonly stats?: readonly SamStat[]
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
  /** The types of data Sam ticked on the approval page, by the manifest's stream name; every other type of those sources was left unticked. */
  readonly types: readonly string[]
}

const WORDS = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]
const word = (count: number): string => WORDS[count] ?? String(count)
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1)
const monthDay = (day: string): string => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleString("en-US", { day: "numeric", month: "short", timeZone: "UTC" })
const monthName = (day: string): string => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleString("en-US", { month: "long", timeZone: "UTC" })
const weekdayName = (day: string): string => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleString("en-US", { timeZone: "UTC", weekday: "long" })
const ordinal = (n: number): string => `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th"}`
const joinList = (items: readonly string[]): string => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`)
const wholeDollars = (cents: number): string => `$${(cents / 100).toLocaleString("en-US")}`
const ynabRow = (tag: string): Row => YNAB_ROWS.find(row => row.tag === tag) ?? (() => { throw new Error(`No YNAB transaction tagged ${tag}`) })()
const orderOfCard = (cardTag: string): Order => ORDERS.find(order => order.card === cardTag) ?? (() => { throw new Error(`No Amazon order behind ${cardTag}`) })()

/** Every record of one stream. */
function streamOf(connector: string, name: string): readonly SamRecord[] {
  const found = SAM_SOURCES.find(candidate => candidate.connector === connector)?.streams.find(candidate => candidate.stream === name)
  if (!found) throw new Error(`Sam has no ${connector}/${name}`)
  return found.records
}
function only(records: readonly SamRecord[], what: string): SamRecord {
  if (records.length !== 1) throw new Error(`Expected one ${what}, found ${records.length}`)
  return records[0]!
}

function whatWasChargedMoment(): SamMoment {
  const row = ynabRow("amzn-mattress")
  const order = orderOfCard("amzn-mattress")
  const things = order.items.map(item => item.short ?? (() => { throw new Error(`${item.name} has no short name`) })())
  const itemIds = order.items.map((_, index) => `${order.id}-item-${index + 1}`)
  return {
    ask: `What was that ${dollars(-row.cents)} Amazon charge?`,
    key: "what-it-was",
    message: `The ${dollars(-row.cents)} to ${row.payee} on ${monthDay(row.date)} was ${joinList(things)}.`,
    recordIds: [ynab(row.tag), order.id, ...itemIds],
    show: [ynab(row.tag), ...itemIds],
    sources: ["YNAB", "Amazon"],
    startedBy: "asked",
    title: "See what each charge really was",
  }
}

function switchMoment(): SamMoment {
  const chat = CHATS.find(candidate => candidate.title.startsWith("Comparing two Portland apartments"))!
  const finalMessage = chatMessages.filter(message => message.data.conversation_id === chat.id && message.data.role === "user").at(-1)!
  const lease = only(streamOf("gmail", "messages").filter(message => message.data.subject === LEASE_SUBJECT), "lease email")
  return {
    ask: "Which apartment did I pick, and why?",
    key: "switch-assistants",
    message: `In ${monthName(chat.start)} you and ChatGPT picked ${SAM_CHOICE.place}, for the ${SAM_CHOICE.reason}.`,
    recordIds: [chat.id, finalMessage.key, lease.key],
    show: [lease.key, chat.id],
    sources: ["ChatGPT", "Gmail"],
    startedBy: "asked",
    title: "Switch assistants without starting over",
  }
}

function friendsMoment(): SamMoment {
  const dinner = only(streamOf("gmail", "messages").filter(message => message.data.subject === LARCH_SUBJECT), "Larch confirmation")
  const hour = /(\d{1,2}):00 pm/u.exec(String(dinner.data.subject))?.[1]
  const marathon = only(streamOf("groupme", "group_messages").filter(message => message.data.text === MAYA_MARATHON), "marathon message")
  const proposal = only(streamOf("groupme", "group_messages").filter(message => message.data.text === MAYA_DINNER), "dinner message")
  const maya = only(streamOf("apple_contacts", "contacts").filter(contact => contact.data.display_name === "Maya Chen"), "Maya's contact")
  const birthday = `${SAM_TO.slice(0, 4)}${String(maya.data.birthday).slice(4)}`
  return {
    key: "friends",
    message: `Dinner with ${maya.data.given_name} at ${hour}. She just signed up for her first marathon, and her birthday is ${weekdayName(birthday)}.`,
    recordIds: [dinner.key, marathon.key, proposal.key, maya.key],
    show: [dinner.key, marathon.key, maya.key],
    sources: ["Gmail", "GroupMe", "Apple Contacts"],
    startedBy: "an-hour-before-dinner",
    title: "Hear about it before dinner",
  }
}

function playMoment(): SamMoment {
  const games = streamOf("steam", "owned_games")
  const hades = only(games.filter(candidate => candidate.data.name === "Hades"), "Hades")
  const hadesTwo = only(games.filter(candidate => candidate.data.name === "Hades II"), "Hades II")
  const threads = streamOf("reddit", "saved").filter(candidate => String(candidate.data.title).includes(String(hadesTwo.data.name)))
  const newest = [...threads].sort((a, b) => String(b.data.created_utc).localeCompare(String(a.data.created_utc)))[0]!
  return {
    ask: "What should I play next?",
    key: "play",
    message: `You put ${Number(hades.data.playtime_forever) / 60} hours into ${hades.data.name} and have never opened ${hadesTwo.data.name}, which you already own. You saved ${word(threads.length)} Reddit threads about it.`,
    recordIds: [hades.key, hadesTwo.key, ...threads.map(thread => thread.key)],
    show: [hades.key, hadesTwo.key, newest.key],
    sources: ["Steam", "Reddit"],
    startedBy: "asked",
    title: "Pick up where your games left off",
  }
}

const inYear = (instant: unknown): boolean => localDay(String(instant)).startsWith("2026-")
const yearChats = (): readonly SamRecord[] => streamOf("chatgpt", "conversations").filter(chat => inYear(chat.data.create_time))
const yearFilms = (): readonly SamRecord[] => streamOf("jellyfin", "items").filter(film => film.data.last_played_date !== null && inYear(film.data.last_played_date))
const yearMessages = (): readonly SamRecord[] => streamOf("groupme", "group_messages").filter(message => message.data.user_id === SAM_GROUPME_ID && inYear(message.data.created_at))

function yearMoment(): SamMoment {
  const [chats, films, messages] = [yearChats(), yearFilms(), yearMessages()]
  return {
    ask: "What did my year look like?",
    key: "your-year",
    message: "The weeks you asked ChatGPT most were the weeks you watched least.",
    recordIds: [...chats, ...films, ...messages].map(found => found.key),
    show: [],
    sources: ["ChatGPT", "Jellyfin", "GroupMe"],
    startedBy: "asked",
    stats: [
      { connector: "chatgpt", figure: String(chats.length), unit: "chats with ChatGPT" },
      { connector: "jellyfin", figure: String(films.length), unit: "films watched" },
      { connector: "groupme", figure: String(messages.length), unit: "messages to your group chats" },
    ],
    title: "See your year in your own numbers",
  }
}

/** An invoice Sam sent, read from the email: "Invoice 1042, Henderson & Co., $2,400". */
export function invoiceOf(subject: string): { readonly payer: string; readonly cents: number } | undefined {
  const match = /^Invoice \d+, (.+), \$([\d,]+)$/u.exec(subject)
  return match ? { cents: Number(match[2]!.replaceAll(",", "")) * 100, payer: match[1]! } : undefined
}

function paidMoment(): SamMoment {
  const invoices = streamOf("gmail", "messages").filter(message => message.data.from_email === SAM_EMAIL && invoiceOf(String(message.data.subject)))
  const deposits = streamOf("ynab", "transactions").filter(transaction => Number(transaction.data.amount) > 0 && invoices.some(invoice => invoiceOf(String(invoice.data.subject))?.payer === transaction.data.payee_name))
  const settled = (invoice: SamRecord): boolean => {
    const { cents, payer } = invoiceOf(String(invoice.data.subject))!
    return deposits.some(deposit => deposit.data.payee_name === payer && Number(deposit.data.amount) === cents * 10 && String(deposit.data.date) > localDay(String(invoice.data.received_at)))
  }
  const unpaid = only(invoices.filter(invoice => !settled(invoice)), "unpaid invoice")
  const { cents, payer } = invoiceOf(String(unpaid.data.subject))!
  const sentOn = localDay(String(unpaid.data.received_at))
  return {
    ask: "Has everyone paid me for October?",
    key: "paid",
    message: `${capital(word(invoices.length - 1))} of ${monthName(sentOn)}’s ${word(invoices.length)} invoices are paid. ${payer.split(/[ ,]/u)[0]}’s ${wholeDollars(cents)} has not arrived; you sent that invoice on the ${ordinal(Number(sentOn.slice(8)))}.`,
    recordIds: [...invoices, ...deposits].map(found => found.key),
    sources: ["Gmail", "YNAB"],
    startedBy: "asked",
    title: "Know who has paid you",
  }
}

const sliceMoment: SamSliceMoment = { app: "Claude", key: "slice", since: "2026-01-01", sources: ["amazon"], title: "Share only the slice you mean to", types: ["orders"] }

/** Six assistant messages built from Sam's records, then the approval Sam gave (no message). */
export const SAM_MOMENTS: readonly (SamMoment | SamSliceMoment)[] = [
  friendsMoment(), playMoment(), whatWasChargedMoment(), switchMoment(), yearMoment(), paidMoment(), sliceMoment,
]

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
    ...YNAB_ROWS.filter(row => counted.has(ynab(row.tag))).map(row => Math.abs(row.cents)),
    ...ORDERS.filter(order => counted.has(order.id)).map(orderTotal),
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

/**
 * Each stream's own date field: the one the app places a record by. A stream not named here has no date of its own
 * (a profile, an address book, a library, an account), and the app places its records by when they arrived.
 */
const OWN_DATE_FIELD: Readonly<Record<string, string>> = {
  "amazon/order_items": "order_date", "amazon/orders": "order_date", "chatgpt/conversations": "update_time", "chatgpt/messages": "create_time",
  "gmail/messages": "received_at", "groupme/group_messages": "created_at", "jellyfin/items": "last_played_date", "reddit/saved": "created_utc",
  "steam/owned_games": "rtime_last_played", "ynab/budgets": "last_modified_on", "ynab/transactions": "date",
}

/** When a record happened, by its own date field: the day in Sam's zone, and the instant when the field carries a time. Null when it has none (a game never played). */
export function ownTime(connector: string, streamName: string, data: Record<string, unknown>): { readonly day: string; readonly instant: number | null } | null {
  const field = OWN_DATE_FIELD[`${connector}/${streamName}`]
  const value = field ? data[field] : null
  if (value === null || value === undefined) return null
  if (typeof value === "string" && value.length === 10) return { day: value, instant: null }
  const instant = typeof value === "number" ? value * 1000 : Date.parse(String(value))
  return { day: localDay(instant), instant }
}

const happenedToday = (connector: string, streamName: string, data: Record<string, unknown>): boolean => ownTime(connector, streamName, data)?.day === SCENE_DAY

/** The records of a source split by when they reach the app: those that happened today arrive in today's sync, all others when Sam added the source. */
function arrivals(source: SamSource, today: boolean): SceneMessage[] {
  return source.streams.flatMap(s => s.records.filter(r => happenedToday(source.connector, s.stream, r.data) === today).map(r => record(s.stream, r.key, r.data)))
}

function connect(source: SamSource): SceneStep {
  const messages = arrivals(source, false)
  return {
    as: source.as,
    connect: source.connector,
    displayName: source.displayName,
    fields: { account_email: EMAIL, username: EMAIL },
    first: { messages: [...messages, done(messages.length)] },
    secret: { password: "scene-fixture-value", username: EMAIL },
  }
}

/** Today's sync: what happened since the last one (a message, an email, a purchase), and the source reads "Synced just now". */
function syncToday(source: SamSource): SceneStep {
  const messages = arrivals(source, true)
  return { run: source.as, script: { messages: [...messages, done(messages.length)] }, via: "owner" }
}

// The dedicated client registrations below let the same app ask for another
// source without turning the second approval into another app.
const APP_ACCESS = [
  { client: "Claude", source: "ynab", streams: ["transactions"] },
  { client: "Claude", sameClient: true, source: "gmail", streams: ["messages"] },
  { client: "ChatGPT", source: "amazon", streams: ["orders"] },
  { client: "Codex", source: "chatgpt", streams: ["conversations"] },
] as const

const appGrants: readonly SceneStep[] = APP_ACCESS.map((access, index) => ({
  grant: { ...access, allConnections: true, as: `sam-app-${index}` },
}))

// Activity rolls up one row per app per local day. Give each of the three apps
// a read on three separate days, using only a source that app was allowed to read.
const APP_READS = [
  ["Claude", "gmail", "2026-11-19T23:30:00.000Z", 3],
  ["ChatGPT", "amazon", "2026-11-19T23:15:00.000Z", 2],
  ["Codex", "chatgpt", "2026-11-19T20:45:00.000Z", 1],
  ["Claude", "ynab", "2026-11-18T22:25:00.000Z", 2],
  ["ChatGPT", "amazon", "2026-11-18T20:10:00.000Z", 4],
  ["Codex", "chatgpt", "2026-11-18T18:25:00.000Z", 2],
  ["Claude", "ynab", "2026-11-17T23:55:00.000Z", 4],
  ["ChatGPT", "amazon", "2026-11-17T20:05:00.000Z", 3],
  ["Codex", "chatgpt", "2026-11-17T17:30:00.000Z", 1],
] as const

// The scene registers each app while signed in as the owner, which stamps the owner on the app's registration. Home counts
// every active token of a registration stamped that way as "scripts or tools" the owner made, so Sam would show four of them.
// A real app registers itself, with no stamp, and its token is the app's own, which Home shows under the app. Take the stamp
// off the three apps' registrations; the apps, their grants and their tokens stay.
const appsRegisterThemselves: SceneStep = {
  store: "the apps' own registrations",
  why: "The scene registers the apps through the owner's session, which marks them as made by the owner; a real app registers itself, unmarked.",
  sql: [
    `UPDATE oauth_clients SET metadata_json = json_remove(metadata_json, '$.issuer_subject_id')
       WHERE json_extract(metadata_json, '$.client_name') IN ('Claude', 'ChatGPT', 'Codex')`,
  ],
}

// The one person's name, as Sam would save it under Settings, Your name: the row that setting writes (the server's setOwnName).
// The scene format has no step for that setting.
const samNamesThemself: SceneStep = {
  store: "Sam's own name",
  why: "Settings, Your name saves this row; the scene format has no step for it. Without it the corner shows the install's placeholder, Account.",
  sql: [
    `UPDATE people SET name = 'Sam Reyes', name_source = 'typed'
       WHERE removed_at IS NULL AND paused_at IS NULL AND purged_at IS NULL`,
  ],
}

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
      // Sam added the nine sources three weeks ago, so a library, a profile or contacts (records with no date of their own, dated by when
      // they arrived) is not new today: Today leads with what happened today, Maya's message first. "Hades II" is a game never played.
      absent: ["Needs you", "The last sync stopped", "Hades II", "scripts or tools"],
      also: [
        // The corner names the one person; with no name saved it reads "Account".
        "Sam Reyes",
        ...["Claude", "ChatGPT", "Codex"].map(text => ({ in: "Apps that can read your data", text })),
        ...["See you at seven!", "Maya Chen", "Your table at Larch, 7:00 pm"].map(text => ({ in: "New in your data", text })),
      ],
      expect: "See you at seven!", heading: "Today", name: "home", path: "/",
    },
    { absent: ["Needs you", "The last sync stopped"], expect: "YNAB", heading: "Data sources", name: "sources", path: "/data-sources" },
    { expect: "See you at seven!", heading: "Explore", name: "explore", path: "/explore" },
    { also: ["ChatGPT", "Codex"], expect: "Claude", heading: "Apps", name: "apps", path: "/apps" },
    {
      // Activity opens on the most recent day, which holds only today's approvals; the reads are on the days before.
      also: ["ChatGPT read Amazon", "Codex read ChatGPT"],
      expect: "Claude read YNAB", heading: "Activity", name: "activity", path: "/activity?days=7",
    },
  ],
  steps: [
    { clock: daysToSceneDay() },
    { clock: minutesToSceneAfternoon() },
    // Sam added the nine sources three weeks ago: records with no date of their own (a library, a profile, contacts) arrived then.
    { clock: `-${CONNECTED_DAYS_BEFORE}d` },
    ...SAM_SOURCES.map(connect),
    {
      sql: ["UPDATE connector_instances SET status = 'active' WHERE status = 'draft'"],
      store: "previously connected accounts",
      why: "Sam's sources already finished setup; the scripted first run does not carry the coverage counts that would mark them active.",
    },
    // Then today: each source syncs once more, and only what happened today (before 3:30 pm) is new.
    { clock: `+${CONNECTED_DAYS_BEFORE}d` },
    ...SAM_SOURCES.map(syncToday),
    ...appGrants,
    appsRegisterThemselves,
    samNamesThemself,
    appReadHistory,
  ],
  timezoneId: "America/Los_Angeles",
  title: "Sam Reyes: life after the move from Oakland to Portland (site, share card, film)",
})