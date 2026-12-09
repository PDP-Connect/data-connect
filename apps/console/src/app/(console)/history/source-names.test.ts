// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {historyKindName, serviceKey, historyServiceName, sourceName} from "./source-names.ts";
test("a known connection gets its account name; a service-only read does not pick an account",()=>{
 const sources=[{id:"work",connector:"gmail",name:"Gmail (work)"},{id:"personal",connector:"gmail",name:"Gmail (personal)"}];
 assert.equal(sourceName(sources,"work","gmail"),"Gmail (work)");
 assert.equal(sourceName(sources,null,"gmail"),"Gmail");
 assert.equal(sourceName(sources,"gmail"),"Gmail");
});

test("service-only activity uses the same authored service name as source inventory",()=>{
 const sources=[{id:"budget",connector:"ynab",name:"Work budget",serviceName:"YNAB"},{id:"chat",connector:"whatsapp_web",name:"Work messages",serviceName:"WhatsApp"}];
 assert.equal(sourceName(sources,null,"ynab"),"YNAB");
 assert.equal(sourceName(sources,null,"whatsapp_web"),"WhatsApp");
});

test("a registry URL fallback never prints its underscore key",()=>{
 for(const host of ["registry.pdpp.dev","catalog.example"]) {
   const name=sourceName([],null,`https://${host}/connectors/apple_contacts`);
   assert.ok(!name.includes("_"));
 }
});

test("a read recorded under a source address names the service the registry declared it for", () => {
  const sources = [{ id: "c1", connector: "https://registry.pdpp.dev/connectors/whatsapp", name: "WhatsApp (chat export)", serviceName: "WhatsApp (chat export)", declaredSourceId: "https://registry.pdpp.dev/sources/whatsapp" }];
  for (const id of ["https://registry.pdpp.dev/sources/whatsapp", "https://registry.pdpp.dev/connectors/whatsapp", "whatsapp"]) {
    assert.equal(sourceName(sources, id, id), "WhatsApp (chat export)", id);
  }
});

test("an address that only ends the same way is not the same source", () => {
  const sources = [
    { id: "c1", connector: "whatsapp", name: "WhatsApp (chat export)", serviceName: "WhatsApp (chat export)", declaredSourceId: "https://registry.pdpp.dev/sources/whatsapp" },
    { id: "c2", connector: "slack", name: "Team chat", serviceName: "Team chat" },
  ];
  for (const id of ["https://other.example/sources/whatsapp", "https://registry.pdpp.dev/sources/slack", "https://registry.pdpp.dev/sources/whatsapp/extra"]) {
    assert.notEqual(sourceName(sources, id, id), "WhatsApp (chat export)", id);
    assert.notEqual(sourceName(sources, id, id), "Team chat", id);
    assert.equal(serviceKey(id), id, "an address that is not a connector address keeps its whole value");
  }
  // Without the declared alias, the source address does not resolve by its ending either.
  const withoutAlias = [{ id: "c1", connector: "whatsapp", name: "WhatsApp (chat export)", serviceName: "WhatsApp (chat export)" }];
  assert.notEqual(sourceName(withoutAlias, "https://registry.pdpp.dev/sources/whatsapp", "https://registry.pdpp.dev/sources/whatsapp"), "WhatsApp (chat export)");
});

test("the kinds of a read recorded under a declared source address come from that source", () => {
  const sources = [
    { id: "c1", connector: "whatsapp", name: "WhatsApp", declaredSourceId: "https://registry.pdpp.dev/sources/whatsapp", kinds: [{ name: "messages", display: { label: "Chats" } }] },
    { id: "c2", connector: "other", name: "Other", kinds: [{ name: "messages", display: { label: "Notes" } }] },
  ];
  assert.equal(historyKindName(sources, "https://registry.pdpp.dev/sources/whatsapp", "messages"), "Chats");
  assert.equal(historyKindName(sources, "https://other.example/sources/whatsapp", "messages"), "Messages");
});

test("the service sentence keeps the connector name, not the saved account", () => {
  const sources = [{ id: "office", connector: "parcel", name: "Parcel service - Office", serviceName: "Parcel service" }];
  assert.equal(historyServiceName(sources, "office"), "Parcel service");
  assert.equal(historyServiceName(sources, "outside", "parcel"), "Parcel service");
  assert.equal(sourceName(sources, "office"), "Parcel service - Office");
});
