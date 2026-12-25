// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, test } from "node:test";
import { NextRequest } from "next/server";
import { FOR_REMOTE_REQUEST_HEADER } from "pdpp-reference-implementation/request-locality";
import proxy from "../proxy.ts";
import { isAllowedConsoleHostFor, isListedConsoleHostFor } from "./console-host.ts";
import { forwardingHeadersFor } from "./forward-incoming-request.ts";

const SETTINGS = ["HOSTNAME", "PDPP_REFERENCE_ORIGIN", "PDPP_TRUSTED_HOSTS"] as const;
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const name of SETTINGS) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
});
afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

/** The settings of the Docker image, with no list of names. */
const inDocker = (host: string, referenceOrigin?: string) =>
  isAllowedConsoleHostFor(host, "0.0.0.0", [], referenceOrigin);

const OWN_ADDRESS = "https://vault.example.com";

/** Names an attacker can serve a page under, or that are not exactly a name this server has. */
const REFUSED = [
  "attacker.example",
  "attacker.example:7662",
  "ATTACKER.EXAMPLE:7662",
  // The owner's name or a loopback name as one part of another name.
  "vault.example.com.attacker.example",
  "attacker-vault.example.com",
  "sub.vault.example.com",
  "example.com",
  "localhost.attacker.example",
  "attacker.localhost",
  "127.0.0.1.nip.io",
  "127.0.0.1.attacker.example:7662",
  // A trailing dot is another name, and `localhost.` can go to DNS.
  "localhost.",
  "localhost.:7662",
  "127.0.0.1.",
  "vault.example.com.",
  "vault.example.com.:443",
  // Only the two spellings named, not every address that reaches this computer.
  "127.0.0.2",
  "127.1",
  "2130706433",
  "0x7f.0.0.1",
  "192.168.1.99:7662",
  "[::1]",
  "[::1]:7662",
  "[::ffff:127.0.0.1]:7662",
  "[::ffff:7f00:1]:7662",
  "[fd00::1]:7662",
  "::1",
  // Not one host with an optional port.
  "",
  " ",
  ":7662",
  "localhost:",
  "localhost:7662:attacker.example",
  "localhost:attacker",
  "localhost:7662@attacker.example",
  "localhost@attacker.example",
  "localhost,attacker.example",
  "localhost, attacker.example",
  "localhost/attacker.example",
  "localhost\\attacker.example",
  "http://localhost",
  "[localhost]",
  "*",
  "null",
];

test("DNS rebinding: a name this server does not have is refused, whatever address the owner set", () => {
  for (const origin of [undefined, "http://localhost:7662", OWN_ADDRESS, `${OWN_ADDRESS}:8443`]) {
    for (const host of REFUSED) {
      assert.equal(inDocker(host, origin), false, `${JSON.stringify(host)} with ${origin}`);
    }
  }
});

test("the host in PDPP_REFERENCE_ORIGIN is accepted without a second setting, in any case and on any port", () => {
  for (const host of ["vault.example.com", "vault.example.com:443", "vault.example.com:3000", "VAULT.Example.COM"]) {
    assert.equal(inDocker(host, OWN_ADDRESS), true, host);
    assert.equal(inDocker(host, "https://VAULT.example.com:8443/"), true, host);
    assert.equal(inDocker(host, `  ${OWN_ADDRESS}  `), true, host);
    assert.equal(inDocker(host), false, `${host} without the setting`);
    assert.equal(inDocker(host, "https://other.example.com"), false, `${host} with another address`);
  }
});

test("localhost and 127.0.0.1 are accepted beside the owner's address, and without one", () => {
  for (const host of ["localhost", "localhost:7662", "LOCALHOST:7662", "127.0.0.1", "127.0.0.1:3000"]) {
    for (const origin of [undefined, "", OWN_ADDRESS]) {
      assert.equal(inDocker(host, origin), true, `${host} with ${origin}`);
    }
  }
});

test("an IPv6 address is accepted only when it is the owner's address", () => {
  assert.equal(inDocker("[fd00::1]:7662", "http://[fd00::1]:7662"), true);
  assert.equal(inDocker("[FD00::1]", "http://[FD00:0:0::1]:7662"), true);
  assert.equal(inDocker("[fd00::2]:7662", "http://[fd00::1]:7662"), false);
  assert.equal(inDocker("fd00::1", "http://[fd00::1]:7662"), false, "without brackets it is not a Host");
  assert.equal(inDocker("[::1]:7662", "http://[::1]:7662"), true);
});

test("a missing or malformed PDPP_REFERENCE_ORIGIN adds no name", () => {
  const malformed = [
    "",
    " ",
    "attacker.example",
    "attacker.example:7662",
    "//attacker.example",
    "http://",
    "https://*.example",
    "ftp://attacker.example",
    "javascript://attacker.example",
    "file://attacker.example/x",
    "null",
    "undefined",
    "http://a b",
    "https://attacker.example:99999",
  ];
  for (const origin of malformed) {
    for (const host of REFUSED) {
      assert.equal(inDocker(host, origin), false, `${JSON.stringify(host)} with ${JSON.stringify(origin)}`);
    }
    assert.equal(inDocker("localhost:7662", origin), true, `localhost still opens with ${JSON.stringify(origin)}`);
  }
});

const request = (host: string, headers: Record<string, string> = {}, path = "/setup") =>
  new NextRequest(`http://console.internal:3000${path}`, { headers: { host, ...headers } });

/** `NAME=value` of every `-e` in a shown `docker run` command. */
function settingsOf(command: string): Map<string, string> {
  return new Map([...command.matchAll(/-e (\w+)=([^\s"'\\]+)/g)].map((match) => [match[1] ?? "", match[2] ?? ""]));
}

test("the setup page opens with the commands the website and the README show", async () => {
  const root = new URL("../../../../", import.meta.url);
  const page = readFileSync(new URL("apps/site/src/app/(site)/page.tsx", root), "utf8");
  const commands = {
    website: /const DOCKER_LINES = \[([\s\S]*?)\];/.exec(page)?.[1] ?? "",
    README: /```sh\n(docker run[\s\S]*?)```/.exec(readFileSync(new URL("README.md", root), "utf8"))?.[1] ?? "",
  };
  for (const [where, command] of Object.entries(commands)) {
    const settings = settingsOf(command);
    const address = settings.get("PDPP_REFERENCE_ORIGIN");
    assert.ok(address, `${where} states an address`);
    process.env.HOSTNAME = "0.0.0.0";
    process.env.PDPP_REFERENCE_ORIGIN = address;
    process.env.PDPP_TRUSTED_HOSTS = settings.get("PDPP_TRUSTED_HOSTS") ?? "";
    assert.notEqual((await proxy(request(new URL(address).host))).status, 403, `${where}: ${address}`);
    assert.equal((await proxy(request("attacker.example:7662"))).status, 403, `${where}: a rebound name`);
  }
});

test("a name accepted without being listed does not change which requests count as this computer", () => {
  const incoming = new Headers({ host: "localhost:7662", "x-forwarded-for": "127.0.0.1" });
  const marked = () => forwardingHeadersFor(incoming, "GET").has(FOR_REMOTE_REQUEST_HEADER);

  process.env.HOSTNAME = "192.168.1.42";
  assert.equal(marked(), true, "accepted by default");
  process.env.PDPP_REFERENCE_ORIGIN = "http://localhost:7662";
  assert.equal(marked(), true, "accepted as the server's own address");
  process.env.HOSTNAME = "0.0.0.0";
  assert.equal(marked(), true, "in Docker");

  // As before for a listed name and for a loopback listener.
  process.env.PDPP_TRUSTED_HOSTS = "localhost,127.0.0.1";
  assert.equal(marked(), false, "listed in the setup");
  delete process.env.PDPP_TRUSTED_HOSTS;
  process.env.HOSTNAME = "127.0.0.1";
  assert.equal(marked(), false, "a loopback listener");
});

test("only listed names count as listed", () => {
  assert.equal(isListedConsoleHostFor("localhost:7662", "0.0.0.0", []), false);
  assert.equal(isListedConsoleHostFor("localhost:7662", "0.0.0.0", ["LocalHost"]), true);
  assert.equal(isListedConsoleHostFor("192.168.1.42:3001", "192.168.1.42", []), true);
  assert.equal(isListedConsoleHostFor("anything.example", "127.0.0.1", []), true);
});
