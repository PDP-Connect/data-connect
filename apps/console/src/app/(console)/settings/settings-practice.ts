// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type { OwnerSessionInventory } from "./owner-sessions-data.ts";
import type { requestReachability } from "./reachability-client.ts";
import type { ApprovalDisclosures, RouteSnapshot, RouteStep } from "@tnunamak/gozar";
import { publicError } from "./reachability-errors.ts";

export const settingsPracticeNames = [
	"desktop-fresh",
	"browser-desktop",
	"server",
	"server-address",
	"off",
	"password",
	"choose",
	"ways",
	"windows",
	"turning-on",
	"service-sign-in",
	"typed-step",
	"own-step",
	"closed-outside",
	"on-public",
	"on-private",
	"failed-service",
	"failed-configuration",
	"lost-address",
	"off-unconfirmed",
	"sessions-two",
	"sessions-thirteen",
	"recovery-asking",
	"recovery-wrong",
	"recovery-no-password",
	"recovery-shown",
] as const;
export type SettingsPracticeName = (typeof settingsPracticeNames)[number];

// Inputs copy what the server answers: the relay library's status object (`route`) and its list of ways.
type PracticeWay = {
	id: string;
	need: "internet" | "tailnet" | "lan";
	name: string;
	/** The library's four sentences for the way: what you get, cost, what must be on this computer, who can read. */
	address: string;
	cost: string;
	needs: string;
	readers: string;
	addressMayChange: boolean;
	/** The same facts, typed: whether the service can read the traffic, and whether the way is free. */
	providerReads: boolean;
	free: boolean;
};
const practiceWays: PracticeWay[] = [
	{ id: "tailscale-funnel:durable", need: "internet", name: "Tailscale · public address", address: "You get a public web address that stays the same.", cost: "It is free and needs a Tailscale account.", needs: "The Tailscale app, signed in on this computer, with Funnel allowed for your Tailscale network. The setup asks for what is missing, step by step.", readers: "Tailscale carries everything that passes through but cannot read it. Only this computer can.", addressMayChange: false, providerReads: false, free: true },
	{ id: "localhost-run:session", need: "internet", name: "Temporary address", address: "You get a public web address for a quick test. It changes from time to time, and pages load slowly.", cost: "It is free and needs no account.", needs: "The ssh command must already be on this computer.", readers: "localhost.run carries everything that passes through and can read it.", addressMayChange: true, providerReads: true, free: true },
	{ id: "tailscale-private:durable", need: "tailnet", name: "Tailscale · your Tailscale network", address: "You get an address that works only on devices in your Tailscale network, and it stays the same.", cost: "It needs a Tailscale account. Check your Tailscale plan for cost.", needs: "The Tailscale app, signed in on this computer. The setup asks for what is missing, step by step.", readers: "Only this computer can read what passes through. Anyone your Tailscale network allows can connect, and on a shared network that can include other people.", addressMayChange: false, providerReads: false, free: false },
];
const practiceDisclosures = (way: PracticeWay): ApprovalDisclosures => ({
	reach: way.need,
	transport: "https",
	tlsEndsAt: way.providerReads ? "provider" : "endpoint",
	readers: { provider: way.providerReads, others: [], metadata: [] },
	cost: { kind: way.free ? "free" : "unknown", summary: way.cost },
	address: { canChange: way.addressMayChange, stability: way.addressMayChange ? "ephemeral" : "stable", scope: way.need, conditions: [], ports: null },
});
const listedWay = (way: PracticeWay) => ({
	id: way.id,
	...(way.id.endsWith(":durable") ? { kind: "durable" as const, lifetime: "lasting" as const } : { kind: "session" as const, lifetime: "session" as const }),
	words: { name: way.name, address: way.address, cost: way.cost, needs: way.needs, readers: way.readers, confirm: null, support: null },
	facts: [],
	steps: 1,
	asks: ["approve" as const],
	reach: way.need,
	addressMayChange: way.addressMayChange,
	need: way.need,
	disclosures: practiceDisclosures(way),
});

// Inputs copy the public projections used by the host, not a second card UI.
export function buildSettingsPractice(
	name: string,
	environment = process.env.NODE_ENV,
) {
	if (
		environment === "production" ||
		!settingsPracticeNames.includes(name as SettingsPracticeName)
	)
		return null;
	const now = Date.now();
	const iso = (offset: number) => new Date(now + offset).toISOString();
	const privateRoute = name === "on-private";
	const step = (over: Partial<RouteStep> & Pick<RouteStep, "kind">): RouteStep => ({
		id: `practice-${name}`,
		revision: "practice-1",
		generation: 1,
		reason: null,
		words: { title: null, body: null, help: null },
		facts: [],
		...over,
	});
	const snapshot = (over: Partial<RouteSnapshot>): RouteSnapshot => ({
		version: 1,
		app: "dataconnect",
		revision: 1,
		intent: "on",
		status: "off",
		exposure: "none",
		address: null,
		way: null,
		step: null,
		progress: null,
		down: null,
		cleanup: { state: "none", next: null },
		protection: "sign-in-required",
		operationId: null,
		error: null,
		...over,
	});
	const failed = (code: string): RouteSnapshot => snapshot({ intent: "off", error: { code: code as never, message: "The server’s own words" } });
	const route: RouteSnapshot | null =
		name === "turning-on"
			? snapshot({ status: "starting", progress: { stage: "opening", words: "Opening the address" } })
			: name === "service-sign-in"
				? snapshot({
						status: "needs-you",
						step: step({ kind: "open", words: { title: "Sign in to Tailscale", body: "Sign in to continue.", help: null }, link: "https://login.example.test/sign-in" }),
					})
				: name === "typed-step"
					? snapshot({
							status: "needs-you",
							step: step({
								kind: "secret",
								words: { title: "Provide your ngrok details", body: "DataConnect keeps this token on this computer.", help: null, field: "ngrok agent authtoken" },
							}),
						})
					: name === "own-step"
						? snapshot({
								status: "needs-you",
								step: step({
									kind: "approve",
									words: { title: "Start Tailscale", body: "Open the Tailscale app and connect it. On Linux, run this in a terminal: sudo systemctl start tailscaled", help: "When it is done, the next step comes by itself.", support: "Start tailscaled" },
									facts: [{ id: "action.command", label: "Command", value: "sudo systemctl start tailscaled", known: true, group: "setup-action", affectsConsent: true, source: "action", asOf: null }],
								}),
							})
					: name === "closed-outside"
						? snapshot({
								status: "needs-you",
								step: step({
									kind: "approve",
									reason: "approval-ended",
									words: { title: "Turn on a Tailscale public address?", body: "DataConnect will get a public web address from Tailscale. It is free and needs a Tailscale account. Tailscale carries everything that passes through but cannot read it. Only this computer can. The address stays the same.", help: null, support: "Tailscale Funnel" },
									disclosures: practiceDisclosures(practiceWays[0]!),
								}),
							})
					: name.startsWith("on-")
						? snapshot({
								status: "on",
								exposure: "published",
								address: {
									url: "https://maple.example.test",
									expiresAt: null,
									reach: privateRoute ? "tailnet" : "internet",
									canChange: !privateRoute,
									verifiedAt: iso(-60_000),
									validUntil: iso(3_600_000),
									check: { vantage: privateRoute ? "tailnet" : "public", streaming: false },
								},
							})
						: name === "failed-service"
							? failed("provider_unavailable")
							: name === "failed-configuration"
								? failed("configuration_stale")
									: name === "lost-address"
										? snapshot({
												status: "down",
												down: { since: iso(-120_000), cause: "network", retrying: true, words: "The address stopped working. DataConnect is trying to turn it back on." },
											})
										: name === "off-unconfirmed"
											? snapshot({
													status: "cleanup-unconfirmed",
													exposure: "unknown",
													cleanup: { state: "unconfirmed", next: { words: "DataConnect will check again.", retrying: true } },
												})
											: null;
	const state = {
		passwordSet: !["desktop-fresh", "password"].includes(name),
		route,
		stayOn: name === "closed-outside" ? { state: "needs-you", reason: "approval-ended", routeId: null } : null,
	};
	const request: typeof requestReachability = async (path, body) => {
		if (path === "/state") return { ok: true, data: state };
		if (path.split("?")[0] === "/ways") return { ok: true, data: { ways: practiceWays.map(listedWay), absent: [] } };
		if (path === "/host-settings")
			return {
				ok: true,
				data: {
					known: true,
					value: {
						password: { known: true, value: true },
						port: { known: true, value: 37807 },
						target: { known: true, value: "127.0.0.1:37807" },
					},
				},
			};
		if (path === "/host-capabilities")
			return { ok: true, data: { session: { known: true, value: true }, "host.platform": { known: true, value: name === "windows" ? "win32" : "linux" } } };
		// Practice mutations never reach a server or create an external connection.
		if (body) return { ok: false, ...publicError("unsupported") };
		return { ok: true, data: {} };
	};
	const count = name === "sessions-thirteen" ? 13 : 2;
	const inventory: OwnerSessionInventory = {
		enabled: true,
		isAdmin: true,
		bearers: [],
		sessions: Array.from({ length: count }, (_, index) => ({
			id: `practice${String(index).padStart(8, "0")}`,
			label: "Chrome on Linux",
			current: index === 1,
			createdAt: Math.floor(now / 1000) - 86400,
			lastSeenAt: Math.floor(now / 1000) - index * 840,
			ipAddress: index ? "192.168.1.20" : "8.8.8.8",
		})),
	};
	const expect =
		name === "password" || name === "desktop-fresh"
			? /Your browser asks for this password/
			: name === "turning-on"
				? /Opening the address/
				: name === "lost-address"
					? /stopped working/
					: name === "off-unconfirmed"
						? /couldn.t confirm/
						: name === "ways"
							? /Temporary address/
								: name === "windows"
									? /isn’t available on Windows yet/
									: name === "failed-service"
										? /Couldn.t reach the service/
										: name === "failed-configuration"
											? /Something changed while we were connecting/
											: name.startsWith("on-")
												? /Your address/
												: name === "service-sign-in"
													? /Sign in to Tailscale/
													: name === "typed-step"
														? /ngrok/
													: name === "own-step"
														? /Start Tailscale/
													: name === "closed-outside"
														? /closed outside DataConnect/
														: /Off/;
	return {
		name,
		request,
		inventory,
		managedDesktop: !name.startsWith("server"),
		inDesktopApp: name !== "browser-desktop",
		recoveryState: name.startsWith("recovery-")
			? (name.slice("recovery-".length) as "asking" | "wrong" | "no-password" | "shown")
			: undefined,
		passwordSource: name.startsWith("server")
			? ("env" as const)
			: ("desktop" as const),
		passwordSet: state.passwordSet,
		publicAddress:
			name === "server-address" ? "https://maple.example.test" : null,
		expect,
	};
}
