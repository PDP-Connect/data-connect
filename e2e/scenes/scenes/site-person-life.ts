// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Sam's life apart from the move: six of the nine data sources a new person can add today (Gmail,
 * GroupMe, Apple Contacts, Steam, Reddit, Jellyfin), and the year of ChatGPT chats that site-person.ts
 * adds to its ChatGPT source. Everything here is deterministic: the same numbers every run.
 *
 * THE YEAR (the "Your year" example answer rests on these)
 *  - ChatGPT: 412 chats created in 2026 (five written by hand in site-person.ts, the rest generated here).
 *  - Jellyfin: 73 films whose last play falls in 2026, each one record, plus films not played this year.
 *  - GroupMe: 640 messages Sam sent in 2026, plus what the others sent.
 *  Weeks run Monday to Sunday. Eight weeks hold many chats and no films; eight hold few chats and several
 *  films; the other weeks sit between. site-person.test.ts holds the sentence "the weeks you asked ChatGPT
 *  most were the weeks you watched least" to these records.
 */

import type { SamSource, SamStream } from "./site-person.ts"

export const SCENE_DAY = "2026-11-20"
export const YEAR_FROM = "2026-01-01"
export const SAM_EMAIL = "sam.reyes@example.com"
export const SAM_ZONE = "America/Los_Angeles"
/** Sam's id in GroupMe. */
export const SAM_GROUPME_ID = "61120001"

/** The UTC instant of a local clock time in Sam's zone (Pacific time, with the 2026 daylight-saving dates). */
export function at(day: string, time: string): string {
  const [hour = 0, minute = 0] = time.split(":").map(Number)
  const behind = day >= "2026-03-08" && day < "2026-11-01" ? 7 : 8
  return new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)) - 1, Number(day.slice(8, 10)), hour + behind, minute)).toISOString().replace(".000Z", "Z")
}

/** The day, in Sam's zone, of an instant. */
export const localDay = (instant: string | number): string => new Date(instant).toLocaleDateString("sv-SE", { timeZone: SAM_ZONE })

export const addDays = (day: string, days: number): string => new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)

/** The Monday of the week a day falls in. */
export function weekOf(day: string): string {
  const weekday = new Date(`${day}T12:00:00Z`).getUTCDay()
  return addDays(day, -((weekday + 6) % 7))
}

function random(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}
const between = (next: () => number, low: number, high: number): number => low + Math.floor(next() * (high - low + 1))
const pick = <T>(next: () => number, items: readonly T[]): T => items[Math.floor(next() * items.length)]!
function shuffled<T>(next: () => number, items: readonly T[]): T[] {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index--) {
    const other = Math.floor(next() * (index + 1))
    ;[copy[index], copy[other]] = [copy[other]!, copy[index]!]
  }
  return copy
}
const clock = (next: () => number, fromMinute: number, toMinute: number): string => {
  const minute = between(next, fromMinute, toMinute)
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`
}

function stream(name: string, rows: readonly Record<string, unknown>[], key = "id"): SamStream {
  return { records: rows.map(data => ({ data, key: String(data[key]) })), stream: name }
}
function source(connector: string, displayName: string, ...streams: SamStream[]): SamSource {
  return {
    as: connector.replaceAll("_", "-"), connector, displayName, streams,
    connectorId: `https://registry.pdpp.dev/connectors/${connector.replaceAll("_", "-")}`,
  }
}

// ---------------------------------------------------------------- The year, week by week

/** Mondays of the 45 whole weeks of 2026 before the scene's week (Jan 5 to Nov 9). Jan 1 to 4 and Nov 16 to 20 are partial. */
const WHOLE_WEEKS = Array.from({ length: 45 }, (_, index) => addDays("2026-01-05", index * 7))
export const FIRST_PARTIAL_WEEK = "2025-12-29"
export const LAST_PARTIAL_WEEK = "2026-11-16"

const MANY_CHATS: readonly (readonly [string, number])[] = [
  ["2026-01-12", 17], ["2026-02-02", 16], ["2026-02-23", 16], ["2026-04-06", 15], ["2026-06-01", 15], ["2026-08-03", 14], ["2026-09-14", 14], ["2026-10-12", 13],
]
const FEW_CHATS: readonly (readonly [string, number, number])[] = [
  // Monday, chats, films
  ["2026-01-26", 2, 3], ["2026-03-16", 3, 4], ["2026-05-11", 3, 3], ["2026-06-22", 4, 4], ["2026-07-20", 3, 3], ["2026-08-24", 2, 4], ["2026-09-28", 4, 3], ["2026-11-02", 3, 4],
]

export interface WeekPlan {
  readonly monday: string
  /** First and last day of the week that count in 2026 and fall on or before the day before the scene day. */
  readonly days: readonly string[]
  readonly chats: number
  readonly films: number
}

const weekDays = (monday: string, from: string, to: string): string[] =>
  Array.from({ length: 7 }, (_, index) => addDays(monday, index)).filter(day => day >= from && day <= to)

function planWeeks(): WeekPlan[] {
  const many = new Map(MANY_CHATS)
  const few = new Map(FEW_CHATS.map(([monday, chats, films]) => [monday, { chats, films }]))
  for (const monday of [...many.keys(), ...few.keys()]) if (!WHOLE_WEEKS.includes(monday)) throw new Error(`${monday} is not a whole week of 2026`)
  let middle = 0
  const plans: WeekPlan[] = [{ chats: 3, days: weekDays(FIRST_PARTIAL_WEEK, YEAR_FROM, "2026-01-04"), films: 1, monday: FIRST_PARTIAL_WEEK }]
  for (const monday of WHOLE_WEEKS) {
    const days = weekDays(monday, YEAR_FROM, "2026-11-19")
    if (many.has(monday)) plans.push({ chats: many.get(monday)!, days, films: 0, monday })
    else if (few.has(monday)) plans.push({ ...few.get(monday)!, days, monday })
    else {
      // 29 middle weeks: 9 chats give or take one (nine cycles of 9, 10, 8, then two plain nines, so they sum to 9 a week), one film or two.
      plans.push({ chats: 9 + (middle < 27 ? [0, 1, -1][middle % 3]! : 0), days, films: middle % 2 === 1 ? 2 : 1, monday })
      middle += 1
    }
  }
  plans.push({ chats: 4, days: weekDays(LAST_PARTIAL_WEEK, LAST_PARTIAL_WEEK, "2026-11-19"), films: 1, monday: LAST_PARTIAL_WEEK })
  return plans
}
/** Every week of 2026 up to the scene day, with the chats created and films last played in it. */
export const YEAR_WEEKS: readonly WeekPlan[] = planWeeks()

// ---------------------------------------------------------------- ChatGPT: the generated chats

const SUBJECTS = [
  "fixing a squeaky door", "repotting a snake plant", "a week of vegetarian dinners", "what to pack for a weekend hike", "a sore left knee",
  "learning to read sheet music", "sleeping better on a new mattress", "a thank-you note to a neighbor", "meal prep for the week", "folding a fitted sheet",
  "a birthday toast for a friend", "cleaning a cast iron pan", "a 10-minute morning stretch", "the difference between baking soda and baking powder", "keeping basil alive indoors",
  "a short story about a lighthouse", "the history of the bicycle", "how a heat pump works", "a polite email to a landlord", "naming a new houseplant",
  "a playlist for a long drive", "quick weeknight pasta", "a beginner running plan", "understanding a lease clause", "a gift for a coworker who loves tea",
  "tuning a ukulele", "a packing list for a train trip", "why bread goes stale", "a cover letter opening", "a rainy-day activity for a dog",
  "reading a topographic map", "the best way to store avocados", "a recipe for lentil soup", "how tides work", "a toast for a small wedding",
  "a spelling question about necessary", "a simple budget spreadsheet layout", "removing a wine stain", "a conversation starter for a dinner party", "the rules of cribbage",
  "a trail near Mount Hood", "choosing a bike lock", "a pun for a retirement card", "stretches after climbing", "how long to boil an egg",
  "a bedtime routine that sticks", "a word that means both happy and sad", "organizing a small closet", "how to say thank you in Portuguese", "a reading list on urban gardens",
  "a farmers market shopping list", "a fast way to learn the piano scales", "how to descale a kettle", "the plot of a novel I half remember", "winter tires or all-season",
  "a quiz for game night", "a nickname for a shy cat", "a talk about sourdough for kids", "decluttering the desk", "a letter to my future self",
  "a Spanish phrase for ordering coffee", "how to patch drywall", "the right way to sharpen a knife", "caring for a leather jacket", "a mix of snacks for a movie night",
  "how podcasts get recorded", "a stargazing plan for August", "keeping a journal", "an easy cardio routine", "translating a recipe from grams to cups",
  "a name for a climbing project", "why my laptop fan is loud", "bird songs in the morning", "a smoothie without bananas", "using a French press",
  "a map of good tacos in Oakland", "a poem about fog", "a plan for Saturday errands", "when to prune roses", "a two-minute speech about teamwork",
  "a walking route with views", "how compost works", "how to stop hiccups", "folding a paper crane", "a short list of classic films",
] as const
const FRAMES = ["Help with {x}", "Quick question: {x}", "Ideas: {x}", "Notes on {x}", "Plan for {x}"] as const

export interface GeneratedChat {
  readonly id: string
  readonly title: string
  readonly start: string
}

/** The handwritten chats of site-person.ts, by the local day they were created (so the weeks add up). */
export function generatedChats(handwritten: readonly string[]): GeneratedChat[] {
  const next = random(20260101)
  const titles = shuffled(next, SUBJECTS.flatMap(subject => FRAMES.map(frame => frame.replace("{x}", subject))))
  const taken = new Map<string, number>()
  for (const start of handwritten) taken.set(weekOf(localDay(start)), (taken.get(weekOf(localDay(start))) ?? 0) + 1)
  const chats: GeneratedChat[] = []
  for (const week of YEAR_WEEKS) {
    const need = week.chats - (taken.get(week.monday) ?? 0)
    if (need < 0) throw new Error(`Week ${week.monday} already holds more chats than planned`)
    for (let index = 0; index < need; index++) {
      const number = chats.length + 1
      chats.push({
        id: `c0a80101-5a4e-4b1d-8f10-bb${String(number).padStart(10, "0")}`,
        start: at(pick(next, week.days), clock(next, 8 * 60, 21 * 60 + 59)),
        title: titles[number - 1]!,
      })
    }
  }
  return chats
}

// ---------------------------------------------------------------- Jellyfin

// Real films and their production years. Of the 91, 73 were last played in 2026 and 18 in 2025.
const FILMS: readonly (readonly [string, number])[] = [
  ["Past Lives", 2023], ["The Holdovers", 2023], ["Aftersun", 2022], ["Everything Everywhere All at Once", 2022], ["Parasite", 2019], ["Portrait of a Lady on Fire", 2019],
  ["Lady Bird", 2017], ["Moonlight", 2016], ["Arrival", 2016], ["Hell or High Water", 2016], ["Sing Street", 2016], ["The Grand Budapest Hotel", 2014],
  ["Boyhood", 2014], ["Whiplash", 2014], ["Her", 2013], ["Before Sunrise", 1995], ["Before Sunset", 2004], ["Before Midnight", 2013],
  ["Lost in Translation", 2003], ["Spirited Away", 2001], ["Princess Mononoke", 1997], ["My Neighbor Totoro", 1988], ["Kiki's Delivery Service", 1989], ["Howl's Moving Castle", 2004],
  ["Paddington 2", 2017], ["Knives Out", 2019], ["Glass Onion", 2022], ["Inside Out", 2015], ["Coco", 2017], ["Soul", 2020],
  ["Spider-Man: Into the Spider-Verse", 2018], ["Mad Max: Fury Road", 2015], ["Blade Runner 2049", 2017], ["Dune", 2021], ["Ex Machina", 2014], ["Annihilation", 2018],
  ["Moon", 2009], ["Primer", 2004], ["Chungking Express", 1994], ["In the Mood for Love", 2000], ["Oldboy", 2003], ["Burning", 2018],
  ["Drive My Car", 2021], ["The Worst Person in the World", 2021], ["Minari", 2020], ["Nomadland", 2020], ["The Florida Project", 2017], ["Frances Ha", 2012],
  ["Marriage Story", 2019], ["Little Women", 2019], ["Call Me by Your Name", 2017], ["Roma", 2018], ["Cléo from 5 to 7", 1962], ["Paris, Texas", 1984],
  ["Stalker", 1979], ["The Apartment", 1960], ["Casablanca", 1942], ["Rear Window", 1954], ["Some Like It Hot", 1959], ["Seven Samurai", 1954],
  ["Tokyo Story", 1953], ["Rashomon", 1950], ["The Third Man", 1949], ["Singin' in the Rain", 1952], ["12 Angry Men", 1957], ["Roman Holiday", 1953],
  ["Vertigo", 1958], ["North by Northwest", 1959], ["The Lighthouse", 2019], ["Hereditary", 2018], ["The Menu", 2022], ["Poor Things", 2023],
  ["Anatomy of a Fall", 2023], ["The Zone of Interest", 2023], ["Challengers", 2024], ["Anora", 2024], ["Perfect Days", 2023], ["The Quiet Girl", 2022],
  ["Ratatouille", 2007], ["WALL-E", 2008], ["Up", 2009], ["Fantastic Mr. Fox", 2009], ["Moonrise Kingdom", 2012], ["Amélie", 2001],
  ["The Social Network", 2010], ["Heat", 1995], ["Fargo", 1996], ["The Big Lebowski", 1998], ["Groundhog Day", 1993], ["Jaws", 1975],
  ["Alien", 1979], ["Back to the Future", 1985], ["Paddington", 2014], ["Spotlight", 2015], ["Columbus", 2017],
]
const FILMS_PLAYED_2025 = 18
const LAST_NIGHT = addDays(SCENE_DAY, -1)
const FILM_LIBRARY = "jf-library-films"

function filmItems(): Record<string, unknown>[] {
  const next = random(73)
  const titles = shuffled(next, FILMS)
  const slots = YEAR_WEEKS.flatMap(week => shuffled(next, week.days).slice(0, week.films).map(day => ({ at: at(day, clock(next, 19 * 60, 22 * 60 + 30)), day })))
  slots.sort((a, b) => a.day.localeCompare(b.day))
  // The newest film was watched last night (Thursday evening), so on the scene day it sits under "Yesterday". Same week, so every weekly count holds.
  slots[slots.length - 1] = { at: at(LAST_NIGHT, "21:10"), day: LAST_NIGHT }
  const item = (index: number, lastPlayed: string | null) => {
    const [name, year] = titles[index]!
    return {
      genres: [], id: `jf-film-${String(index + 1).padStart(3, "0")}`, image_url: null, last_played_date: lastPlayed, library_id: FILM_LIBRARY, name,
      play_count: lastPlayed ? between(next, 1, 3) : 0, played: lastPlayed !== null, production_year: year, provider_ids: null, release_date: null, type: "Movie",
    }
  }
  const played2026 = slots.map((slot, index) => item(index, slot.at))
  const played2025 = Array.from({ length: FILMS_PLAYED_2025 }, (_, index) =>
    item(slots.length + index, at(`2025-${String(1 + (index % 12)).padStart(2, "0")}-${String(between(next, 3, 25)).padStart(2, "0")}`, clock(next, 19 * 60, 22 * 60 + 30))))
  if (slots.length + FILMS_PLAYED_2025 > titles.length) throw new Error("Too few film titles")
  return [...played2026, ...played2025]
}

const jellyfinSource = source(
  "jellyfin", "Jellyfin",
  stream("libraries", [{ collection_type: "movies", id: FILM_LIBRARY, name: "Films" }]),
  stream("items", filmItems()),
)

// ---------------------------------------------------------------- GroupMe

interface Person {
  readonly id: string
  readonly name: string
}
const person = (id: string, name: string): Person => ({ id: `611200${id}`, name })
const SAM_PERSON: Person = { id: SAM_GROUPME_ID, name: "Sam Reyes" }
export const MAYA = person("02", "Maya Chen")

interface Group {
  readonly id: string
  readonly name: string
  readonly description: string | null
  readonly created: string
  readonly others: readonly Person[]
  readonly samSent: number
  readonly othersSent: number
  readonly samLines: readonly string[]
  readonly otherLines: readonly string[]
}

const GROUPS: readonly Group[] = [
  {
    created: "2024-03-02", description: "Bouldering, ropes and snacks", id: "98230001", name: "Climbing crew", others: [MAYA, person("03", "Dev Rao"), person("04", "Tess Alvarez"), person("05", "Leo Brandt")],
    otherLines: [
      "Who’s climbing tonight?", "Bringing the rope", "New set of routes went up", "Chalk is on me", "Anyone want to carpool?", "Wednesday works", "Flash! First try", "Nice one!",
      "Rest day for me", "Gym is packed today", "Lunch after?", "I can belay at 7", "That crux is mean", "Where did everyone go?", "Great session, team", "Forgot my shoes, again",
      "Back at it Saturday", "Coffee first, climb second", "Almost had it!", "Who’s got a spare harness?",
    ],
    othersSent: 330,
    samLines: [
      "Running 10 minutes late", "I’m in", "Count me in for Thursday", "Anyone have a spare chalk bag?", "Just got here, grabbing a locker", "That last problem was brutal",
      "Did you see the new routes?", "Saturday morning works for me", "Can someone belay me for a bit?", "Heading out now", "Nice send!", "I’ll bring snacks",
      "Forearms are done for today", "Tuesday night session?", "Who has the guest pass?", "Same time next week", "My shoes finally gave up", "Thanks for the beta",
      "Good session tonight", "Taking a rest day", "Sunrise session tomorrow?", "Hold on, parking", "Got it, thanks!",
    ],
    samSent: 260,
  },
  {
    created: "2023-11-12", description: null, id: "98230002", name: "Reyes family", others: [person("11", "Elena Reyes"), person("12", "Marco Reyes"), person("13", "Lucia Reyes")],
    otherLines: [
      "Did you eat?", "Call us when you can", "Sunday dinner?", "Look at this photo of the dog", "Happy birthday, mijo!", "Dad says hello", "Drive safe", "Proud of you",
      "Don’t forget to call your aunt", "Good morning!", "Did the package arrive?", "Lucia is visiting next week", "We love you", "Cold front coming, bring a jacket", "Check your email",
    ],
    othersSent: 210,
    samLines: [
      "Love you both", "Call you tonight", "Happy birthday!!", "Thanks, Mom", "I’m fine, promise", "Landed safely", "Sunday dinner works", "Sending a photo",
      "Can’t wait to see you", "Talk soon", "Yes, I ate", "Heading to work", "Gracias!", "Sounds good", "Just got home", "On my way", "Did you get the package?",
      "Tell Dad hi", "Will do", "Good morning!",
    ],
    samSent: 170,
  },
  {
    created: "2022-06-20", description: "The Oakland people", id: "98230003", name: "Oakland friends",
    others: [person("21", "Priya Natarajan"), person("22", "Marcus Bell"), person("23", "Dana Whitfield"), person("24", "Alex Tran"), person("25", "Jordan Okafor")],
    otherLines: [
      "Friday at the usual place?", "Did you see the game?", "Birthday dinner on Saturday", "Haha no way", "Who’s driving?", "I’m running late", "Congrats, Sam!", "Anyone free tonight?",
      "Miss you in Oakland", "Check this out", "New taco place opened", "Sam, when are you back?", "Lunch tomorrow?", "Pics or it didn’t happen", "Brunch Sunday?",
    ],
    othersSent: 280,
    samLines: [
      "Missing you all already", "Drinks this weekend?", "That’s so funny", "I’ll be there", "Portland is rainy but great", "Who’s coming Friday?", "Ha, same", "Congrats!!",
      "Send photos", "Cheers!", "Let’s do a video call", "Be there in 20", "See you soon", "Agreed", "Bring the board games", "What time?", "Thanks for the ride",
      "Heading out", "Miss that taqueria", "Visit me in Portland!",
    ],
    samSent: 210,
  },
]

/** Messages that are the story, not filler: who said what, when. Maya's two are the Friends example answer. */
export const MAYA_MARATHON = "I DID IT. Signed up for the Portland Marathon!!"
export const MAYA_DINNER = "Larch at 7 on Friday? I booked it."
const FIXED_MESSAGES: readonly (readonly [string, string, string, string])[] = [
  // group, day, time, text (the sender is Maya unless the text starts with "Sam:")
  ["98230001", "2026-11-17", "08:42", MAYA_MARATHON],
  ["98230001", "2026-11-17", "09:02", "Sam:So excited for you! Post-run pancakes are on me."],
  ["98230001", "2026-11-18", "12:15", MAYA_DINNER],
  ["98230001", "2026-11-18", "12:31", "Sam:Yes! I’ll be there."],
  ["98230001", "2026-11-20", "13:42", "See you at seven! I’ll bring the route map."],
]

function groupMessages(): Record<string, unknown>[] {
  const next = random(640)
  const made: { group: string; person: Person; text: string; created_at: string }[] = []
  for (const [group, day, time, raw] of FIXED_MESSAGES) {
    const fromSam = raw.startsWith("Sam:")
    made.push({ created_at: at(day, time), group, person: fromSam ? SAM_PERSON : MAYA, text: fromSam ? raw.slice(4) : raw })
  }
  const fixedSam = made.filter(message => message.person.id === SAM_GROUPME_ID).length
  const days = Array.from({ length: 323 }, (_, index) => addDays(YEAR_FROM, index))
  const filler = (group: Group, sender: Person, lines: readonly string[]) =>
    made.push({ created_at: at(pick(next, days), clock(next, 7 * 60 + 30, 22 * 60 + 30)), group: group.id, person: sender, text: pick(next, lines) })
  let samLeft = 640 - fixedSam
  GROUPS.forEach((group, index) => {
    const fixedHere = FIXED_MESSAGES.filter(([id, , , raw]) => id === group.id && raw.startsWith("Sam:")).length
    const count = index === GROUPS.length - 1 ? samLeft : group.samSent - fixedHere
    samLeft -= count
    for (let n = 0; n < count; n++) filler(group, SAM_PERSON, group.samLines)
    const fixedOthers = FIXED_MESSAGES.filter(([id, , , raw]) => id === group.id && !raw.startsWith("Sam:")).length
    for (let n = 0; n < group.othersSent - fixedOthers; n++) filler(group, pick(next, group.others), group.otherLines)
  })
  made.sort((a, b) => a.created_at.localeCompare(b.created_at))
  return made.map((message, index) => ({
    attachments: [], avatar_url: null, created_at: message.created_at, group_id: message.group, id: `17${String(index + 1).padStart(16, "0")}`,
    like_count: next() < 0.12 ? between(next, 1, 4) : 0, name: message.person.name, system: false, text: message.text, user_id: message.person.id,
  }))
}

const GROUP_MESSAGES = groupMessages()
const groups = GROUPS.map(group => {
  const mine = GROUP_MESSAGES.filter(message => message.group_id === group.id)
  return {
    avatar_url: null, created_at: at(group.created, "12:00"), description: group.description, id: group.id, member_count: group.others.length + 1,
    messages_count: mine.length, name: group.name, updated_at: String(mine.at(-1)!.created_at),
  }
})
const groupmeSource = source("groupme", "GroupMe", stream("groups", groups), stream("group_messages", GROUP_MESSAGES))

// ---------------------------------------------------------------- Gmail

const HENDERSON = { email: "ap@henderson-co.example.com", name: "Henderson & Co." }
const BRIGHTLINE = { email: "billing@brightline-studio.example.com", name: "Brightline Studio" }
const OKAFOR = { email: "accounts@okafor-design.example.com", name: "Okafor Design" }
export const LARCH_SUBJECT = "Your table at Larch, 7:00 pm"
export const LEASE_SUBJECT = "Your lease for Riverbend"

interface Mail {
  readonly day: string
  readonly time: string
  readonly from: { readonly name: string; readonly email: string }
  readonly to?: { readonly name: string; readonly email: string }
  readonly subject: string
  readonly snippet: string
  readonly sent?: boolean
  readonly attachment?: boolean
}
const sam = { email: SAM_EMAIL, name: "Sam Reyes" }
const MAILS: readonly Mail[] = [
  { day: "2026-06-18", from: { email: "leasing@riverbend-apts.example.com", name: "Riverbend Apartments" }, snippet: "Welcome to Riverbend. Your lease is attached; please sign it by the end of June.", subject: LEASE_SUBJECT, time: "10:12", attachment: true },
  { day: "2026-10-02", from: { email: "noreply@oakland-pm.example.com", name: "Oakland Property Management" }, snippet: "Thanks, your October rent payment has posted to your account.", subject: "Your October rent was received", time: "08:10" },
  { day: "2026-10-05", from: { email: "billing@xfinity.example.com", name: "Xfinity" }, snippet: "Your latest bill is ready to view online.", subject: "Your internet bill is ready", time: "09:30" },
  { day: "2026-10-06", from: sam, sent: true, attachment: true, snippet: "Hi, attached is invoice 1040 for October's design work. Thank you!", subject: "Invoice 1040, Brightline Studio, $1,800", time: "16:20", to: BRIGHTLINE },
  { day: "2026-10-07", from: { email: "hello@bearcat-moving.example.com", name: "Bearcat Moving & Storage" }, snippet: "Two movers and one truck will arrive at 9:00 am on October 12.", subject: "Your move on October 12 is confirmed", time: "12:00" },
  { day: "2026-10-08", from: { email: "leasing@riverbend-apts.example.com", name: "Riverbend Apartments" }, snippet: "Here is everything to do before your keys are ready on November 1.", subject: "Welcome! Your move-in checklist", time: "18:20" },
  { day: "2026-10-09", from: sam, sent: true, attachment: true, snippet: "Hi, attached is invoice 1041 for October's illustration work. Thank you!", subject: "Invoice 1041, Okafor Design, $950", time: "11:40", to: OKAFOR },
  { day: "2026-10-10", from: { email: "reservations@uhaul.example.com", name: "U-Haul" }, snippet: "Your truck is reserved for pickup on November 1 in Oakland.", subject: "Your truck reservation for November 1", time: "10:05" },
  { day: "2026-10-11", from: { email: "editor@portland-weekly.example.com", name: "The Portland Weekly" }, snippet: "Where to eat, climb and wander this week in the Rose City.", subject: "This week in Portland", time: "15:00" },
  { day: "2026-10-13", from: { email: "noreply@usps.example.com", name: "USPS" }, snippet: "Your change of address to Portland, OR takes effect on November 1.", subject: "Your change of address is confirmed", time: "08:45" },
  { day: "2026-10-14", from: sam, sent: true, attachment: true, snippet: "Hi, attached is invoice 1042 for October's consulting work. Thank you!", subject: "Invoice 1042, Henderson & Co., $2,400", time: "14:05", to: HENDERSON },
  { day: "2026-10-15", from: { email: "billing@verizon.example.com", name: "Verizon" }, snippet: "Your latest bill is ready to view online.", subject: "Your bill is ready", time: "11:15" },
  { day: "2026-10-17", from: { email: "reservations@alaska-air.example.com", name: "Alaska Airlines" }, snippet: "Check in opens 24 hours before departure.", subject: "Your flight to Portland on October 18", time: "19:00" },
  { day: "2026-10-19", from: { email: "hello@eastside-boulders.example.com", name: "Eastside Boulders" }, snippet: "Rental shoes, chalk and a day pass: what to bring on your first visit.", subject: "Your first visit to Eastside Boulders", time: "20:15" },
  { day: "2026-10-21", from: { email: "service@portland-power.example.com", name: "Portland General Electric" }, snippet: "We have set up service at your new address starting November 1.", subject: "Start service at your new address", time: "09:00" },
  { day: "2026-10-23", from: { email: "news@bluebottle.example.com", name: "Blue Bottle Coffee" }, snippet: "A new roast for the cold months.", subject: "New this month: a darker roast", time: "13:40" },
  { day: "2026-10-24", from: { email: "priya.n@example.com", name: "Priya Natarajan" }, snippet: "Temescal at 5:30? I'll grab a table.", subject: "Goodbye drinks on Wednesday?", time: "08:00" },
  { day: "2026-10-27", from: { email: "cards@multnomah-library.example.com", name: "Multnomah County Library" }, snippet: "Your library card is ready to pick up at the Central Library.", subject: "Your library card is ready", time: "17:25" },
  { day: "2026-10-29", from: { email: "hello@ace-hardware.example.com", name: "Ace Hardware" }, snippet: "Thanks for stopping by. Tell us how we did.", subject: "How was your visit?", time: "10:10" },
  { day: "2026-10-30", from: { email: "people@northgate-analytics.example.com", name: "Northgate Analytics People Team" }, snippet: "Open enrollment ends on Friday.", subject: "Benefits enrollment closes Friday", time: "12:30" },
  { day: "2026-11-02", from: { email: "install@xfinity.example.com", name: "Xfinity" }, snippet: "A technician is scheduled between 10 am and 12 pm.", subject: "Your internet installation is scheduled", time: "09:15" },
  { day: "2026-11-03", from: { email: "leasing@riverbend-apts.example.com", name: "Riverbend Apartments" }, snippet: "Your keys are at the front office.", subject: "Your keys are ready", time: "14:00" },
  { day: "2026-11-05", from: { email: "cards@multnomah-library.example.com", name: "Multnomah County Library" }, snippet: "Here is how to borrow books, films and tools.", subject: "Welcome to your library", time: "16:40" },
  { day: "2026-11-06", from: { email: "dana.w@example.com", name: "Dana Whitfield" }, snippet: "Saturday afternoon? I'll bring the good snacks.", subject: "Housewarming on Saturday?", time: "08:30" },
  { day: "2026-11-09", from: { email: "billing@portland-power.example.com", name: "Portland General Electric" }, snippet: "Your first bill is ready to view online.", subject: "Your first bill is ready", time: "10:00" },
  { day: "2026-11-10", from: { email: "marcus.b@example.com", name: "Marcus Bell" }, snippet: "I'll be in town. Juniper Street at 8:30?", subject: "Coffee on Friday?", time: "13:20" },
  { day: "2026-11-12", from: { email: "hello@trimet.example.com", name: "TriMet" }, snippet: "Your Hop card is registered and ready to use.", subject: "Your Hop card is registered", time: "07:50" },
  { day: "2026-11-14", from: { email: "hello@eastside-boulders.example.com", name: "Eastside Boulders" }, snippet: "Your guest pass is ready for Sunday.", subject: "Your guest pass is ready", time: "19:30" },
  { day: "2026-11-16", from: { email: "people@northgate-analytics.example.com", name: "Northgate Analytics People Team" }, snippet: "Please review the agenda before Thursday.", subject: "Team offsite agenda", time: "09:40" },
  { day: "2026-11-19", from: { email: "billing@verizon.example.com", name: "Verizon" }, snippet: "Your latest bill is ready to view online.", subject: "Your bill is ready", time: "11:20" },
  { day: SCENE_DAY, from: { email: "reservations@larch.example.com", name: "Larch" }, snippet: "Party of 2 on Friday, November 20 at 7:00 pm. Your table is confirmed; reply to this email to change it.", subject: LARCH_SUBJECT, time: "11:05" },
  // This morning, before the Larch confirmation. Appended, so the ids above do not move.
  { day: SCENE_DAY, from: { email: "hello@eastside-boulders.example.com", name: "Eastside Boulders" }, snippet: "See you Saturday at 10 am. Bring chalk; shoes are on us.", subject: "You're booked: Saturday at 10 am", time: "08:25" },
]

const gmailMessages = MAILS.map((mail, index) => {
  const id = `19b0c4${(index + 1).toString(16).padStart(10, "0")}`
  const when = at(mail.day, mail.time)
  return {
    bcc: [], cc: [], date: when, from_email: mail.from.email, from_name: mail.from.name, has_attachments: mail.attachment ?? false, id, in_reply_to: null,
    is_answered: false, is_draft: false, is_flagged: false, is_seen: true, labels: [mail.sent ? "SENT" : "INBOX"], message_id: `<${id}@mail.example.com>`,
    received_at: when, references: [], reply_to: [], size_bytes: 2_200 + index * 137, snippet: mail.snippet, subject: mail.subject,
    thread_id: id, to: [mail.to ?? sam],
  }
})
const gmailSource = source("gmail", "Gmail", stream("messages", gmailMessages))

// ---------------------------------------------------------------- Apple Contacts

const ADDRESS_BOOK = "https://contacts.example.com/carddav/sam-reyes/card/"
const contact = (index: number, given: string, family: string, extra: Record<string, unknown> = {}) => ({
  addresses: [], addressbook_url: ADDRESS_BOOK, birthday: null, deleted: false, display_name: `${given} ${family}`.trim(), emails: [], etag: `"c${index}"`,
  family_name: family, given_name: given, has_photo: false, id: `${ADDRESS_BOOK}contact-${String(index).padStart(2, "0")}.vcf`, note: null, org: null,
  phones: [], photo_base64: null, photo_media_type: null, rev: "2026-10-30T09:00:00Z", title: null, uid: `sam-contact-${String(index).padStart(2, "0")}`, ...extra,
})
const home = (value: string) => [{ types: ["home"], value }]
export const MAYA_BIRTHDAY = "1991-11-21"
const contacts = [
  contact(1, "Maya", "Chen", { birthday: MAYA_BIRTHDAY, emails: home("maya.chen@example.com"), phones: [{ types: ["cell"], value: "+1 503 555 0142" }] }),
  contact(2, "Dana", "Whitfield", { birthday: "1989-03-09", emails: home("dana.w@example.com") }),
  contact(3, "Marcus", "Bell", { birthday: "1988-07-30", emails: home("marcus.b@example.com") }),
  contact(4, "Priya", "Natarajan", { birthday: "1990-12-14", emails: home("priya.n@example.com") }),
  contact(5, "Jordan", "Okafor", { emails: home("jordan.o@example.com") }),
  contact(6, "Alex", "Tran", { birthday: "1992-05-02", emails: home("alex.t@example.com") }),
  contact(7, "Elena", "Reyes", { birthday: "1961-09-18", phones: [{ types: ["home"], value: "+1 510 555 0108" }] }),
  contact(8, "Marco", "Reyes", { birthday: "1959-02-11", phones: [{ types: ["home"], value: "+1 510 555 0108" }] }),
  contact(9, "Lucia", "Reyes", { birthday: "1996-06-27", emails: home("lucia.reyes@example.com") }),
  contact(10, "Dev", "Rao", { emails: home("dev.rao@example.com") }),
  contact(11, "Tess", "Alvarez", { emails: home("tess.alvarez@example.com") }),
  contact(12, "Leo", "Brandt", { emails: home("leo.brandt@example.com") }),
  contact(13, "Imani", "Brooks", { note: "Dentist", org: "Brooks Family Dental", phones: [{ types: ["work"], value: "+1 503 555 0190" }] }),
  contact(14, "", "Riverbend Apartments", { note: "Leasing office", org: "Riverbend Apartments", phones: [{ types: ["work"], value: "+1 503 555 0121" }] }),
  contact(15, "Jo", "Henderson", { org: "Henderson & Co.", title: "Accounts payable", emails: home("ap@henderson-co.example.com") }),
]
const appleContactsSource = source(
  "apple_contacts", "Apple Contacts",
  stream("address_books", [{ deleted: false, display_name: "iCloud", id: "ab-icloud", supports_sync_collection: true, url: ADDRESS_BOOK }]),
  stream("contacts", contacts),
)

// ---------------------------------------------------------------- Steam

const STEAM_ID = "76561198000000042"
/** The Steam connector sends both: the epoch seconds Steam reports, and the same instant as RFC 3339. Null when never played. */
const playedAt = (ms: number | null) => ({
  last_played_at: ms === null ? null : new Date(ms).toISOString(),
  rtime_last_played: ms === null ? null : Math.floor(ms / 1000),
})
/** `lastPlayed` is a day ("2026-11-08", played at 9 pm) or a day and a clock time ("2026-11-20 12:20"). */
const game = (appid: number, name: string, hours: number, lastPlayed: string | null) => ({
  appid, id: String(appid), name, playtime_forever: Math.round(hours * 60), playtime_linux: 0, playtime_mac: 0, playtime_windows: Math.round(hours * 60),
  ...playedAt(lastPlayed ? Date.parse(at(lastPlayed.slice(0, 10), lastPlayed.slice(11) || "21:00")) : null), steamid: STEAM_ID,
})
const steamSource = source(
  "steam", "Steam",
  stream("profile", [{ personaname: "samreyes", profileurl: "https://steamcommunity.com/id/samreyes/", realname: "Sam Reyes", steamid: STEAM_ID }], "steamid"),
  stream("owned_games", [
    game(1145360, "Hades", 140, "2026-11-08"),
    game(1145350, "Hades II", 0, null),
    game(504230, "Celeste", 27, "2026-09-02"),
    game(413150, "Stardew Valley", 89, "2026-10-12"),
    game(367520, "Hollow Knight", 38, "2026-07-19"),
    game(646570, "Slay the Spire", 65, `${SCENE_DAY} 12:20`),
    game(632470, "Disco Elysium", 29, "2026-05-21"),
    game(620, "Portal 2", 14, "2026-03-30"),
    game(653530, "Return of the Obra Dinn", 10, "2026-02-08"),
    game(753640, "Outer Wilds", 12, "2026-04-17"),
    game(2379780, "Balatro", 45, "2026-11-01"),
    game(588650, "Dead Cells", 33, "2026-08-23"),
  ]),
)

// ---------------------------------------------------------------- Reddit

export const REDDIT_HADES_TITLE = "Hades II, what to know before you start"
const thread = (id: string, subreddit: string, title: string, day: string) => ({
  body: null, body_len: null, created_utc: at(day, "12:00"), id: `t3_${id}`, is_post: true, kind: "t3", permalink: `/r/${subreddit}/comments/${id}/`,
  subreddit, title, url: `https://www.reddit.com/r/${subreddit}/comments/${id}/`,
})
const redditSource = source(
  "reddit", "Reddit",
  stream("saved", [
    thread("1gk2a7x", "HadesTheGame", REDDIT_HADES_TITLE, "2026-10-30"),
    thread("1fq8d3m", "HadesTheGame", "Hades II: which weapon should I start with?", "2026-09-21"),
    thread("1f2n6cz", "HadesTheGame", "Hades II boon synergies worth knowing", "2026-08-14"),
    thread("1e9t4bw", "HadesTheGame", "Hades II: a first-run guide that avoids spoilers", "2026-07-03"),
    thread("1dd7y2k", "Portland", "Best bike routes from the Eastside to downtown", "2026-10-19"),
    thread("1gb5h1p", "bouldering", "Beta for sloper problems on a new gym's arch wall", "2026-11-05"),
    thread("1fx3j8v", "ClimbingGear", "How often should you resole climbing shoes?", "2026-09-30"),
    thread("1e4m9qa", "breadit", "My sourdough starter smells like nail polish", "2026-06-11"),
    thread("1c8p2ue", "personalfinance", "How to track a move so nothing slips through", "2026-05-08"),
    thread("1b1k7nd", "CastIronCooking", "Seasoning a skillet that came pre-seasoned", "2026-04-02"),
    thread("1a6s3rg", "Portland", "Where to get a library card as a new resident", "2026-03-14"),
    thread("19f0t5yc", "running", "Training plans for a first marathon", "2026-02-22"),
  ]),
)

export const samLifeSources: readonly SamSource[] = [gmailSource, groupmeSource, appleContactsSource, steamSource, redditSource, jellyfinSource]
