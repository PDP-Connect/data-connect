// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * "Make invite link" when the connection to the server is lost after the server saved the invitation.
 * Risk: the console reports a known failure, so the page drops the attempt's key and a second press makes
 * a second invitation. Oracle: what the console action returns, and how many invitations the server holds.
 *
 * The console action runs as the console runs it (people-actions.ts#createInvite through the console
 * harness). Between it and the server sits a relay that, for the first invitation request only, lets the
 * server answer and then closes the connection without passing the answer on.
 */

import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";

import { type ConsoleHarness, startConsoleHarness } from "./helpers/people/console-harness.ts";
import { type SoloOwnerWorld, startPeopleWorld } from "./helpers/people/world.ts";

let world: SoloOwnerWorld;
let relay: Server;
let consoleHarness: ConsoleHarness;
let dropNextInviteAnswer = false;
let invitesSaved = 0;
const key = "attempt-lost-answer-0123456789abcdef0123";

before(async () => {
	world = await startPeopleWorld({ soloOwner: true });
	const target = new URL(world.asUrl);
	relay = createServer((incoming, outgoing) => {
		const upstream = request(
			{ headers: incoming.headers, hostname: target.hostname, method: incoming.method, path: incoming.url, port: target.port },
			(answer) => {
				const isInvite = incoming.method === "POST" && incoming.url === "/owner/people/invites";
				if (isInvite && answer.statusCode === 201) invitesSaved += 1;
				if (isInvite && dropNextInviteAnswer) {
					dropNextInviteAnswer = false;
					// The server has answered, so the invitation is saved. The console never hears it.
					answer.resume();
					answer.on("end", () => outgoing.socket?.destroy());
					return;
				}
				outgoing.writeHead(answer.statusCode ?? 502, answer.headers);
				answer.pipe(outgoing);
			},
		);
		incoming.pipe(upstream);
	});
	await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
	const relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;
	consoleHarness = await startConsoleHarness({ asUrl: relayUrl, rsUrl: world.rsUrl });
	const check = await fetch(new URL("/owner/people/first-invite", world.asUrl), {
		body: JSON.stringify({ name: "Ada", signInName: "ada" }),
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: world.people.A.sessionCookie },
		method: "POST",
	});
	assert.equal(((await check.json()) as { invitingAllowed: boolean }).invitingAllowed, true, "set-up: inviting is allowed");
});

after(async () => {
	await new Promise<void>((resolve) => relay.close(() => resolve()));
	await world.close();
});

async function invites() {
	const response = await fetch(new URL("/owner/people/invites", world.asUrl), {
		headers: { Accept: "application/json", Cookie: world.people.A.sessionCookie },
	});
	return ((await response.json()) as { invites: { id: string; name: string }[] }).invites;
}

test("an invitation saved before the connection was lost is reported as not confirmed, and the same press again returns it", async () => {
	const actions = await consoleHarness.peopleActions();
	// The console makes an invitation only for an address another person can open, so the admin reaches it at one.
	const asAdmin = <T>(fn: () => Promise<T>) => consoleHarness.asSessionAt(world.people.A.sessionCookie, "home.example", fn);

	dropNextInviteAnswer = true;
	const lost = await asAdmin(() => actions.createInvite("Alex Rivera", key));
	assert.equal(invitesSaved, 1, "set-up: the server saved the invitation");
	assert.equal(lost.ok, false);
	assert.equal(lost.ambiguous, true, "the page must keep the attempt, so it is told the outcome is not known");
	assert.equal((await invites()).length, 1);

	const again = await asAdmin(() => actions.createInvite("Alex Rivera", key));
	assert.equal(again.ok, true, "the same name and key return the saved invitation");
	assert.match(String(again.link), /#token=/);
	assert.equal((await invites()).length, 1, "no second invitation");
});

test("after the admin cancels an invitation whose answer was lost, the same press again is told so and makes nothing", async () => {
	const actions = await consoleHarness.peopleActions();
	const asAdmin = <T>(fn: () => Promise<T>) => consoleHarness.asSessionAt(world.people.A.sessionCookie, "home.example", fn);
	const cancelledKey = "attempt-cancelled-0123456789abcdef01234";

	dropNextInviteAnswer = true;
	const lost = await asAdmin(() => actions.createInvite("Cleo Park", cancelledKey));
	assert.equal(lost.ambiguous, true, "set-up: the answer was lost");
	const [made] = (await invites()).filter((invite) => invite.name === "Cleo Park");
	assert.ok(made, "set-up: the server saved it");
	const cancelled = await fetch(new URL(`/owner/people/invites/${made.id}/cancel`, world.asUrl), {
		body: "{}",
		headers: { Accept: "application/json", "Content-Type": "application/json", Cookie: world.people.A.sessionCookie },
		method: "POST",
	});
	assert.equal(cancelled.status, 204, "set-up: the admin cancelled it from the list");

	const again = await asAdmin(() => actions.createInvite("Cleo Park", cancelledKey));
	assert.equal(again.ok, false);
	assert.equal(again.closed, true, "the page is told the attempt is settled, so its next press is a new invitation");
	assert.match(String(again.message), /cancelled or has been used/);
	assert.deepEqual((await invites()).filter((invite) => invite.name === "Cleo Park"), [], "the cancelled invitation is not made again");
});
