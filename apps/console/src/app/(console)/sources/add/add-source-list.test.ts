// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {AddSourceList} from "./add-source-list.tsx";
Object.assign(globalThis,{React});
const model={accountsNotInCatalog:false,existingAccountsUnavailable:false,notAddable:[],rows:[{displayName:"Gmail",connectorKey:"gmail",href:"/gmail",icon:null,added:false,blockedNote:null}]};
test("a matching active search still offers Show all",()=>{
  const html=renderToStaticMarkup(React.createElement(AddSourceList,{model,query:"Gmail"}));
  assert.match(html,/add-source-list/);
  assert.match(html,/>Show all services</);
});
test("Show all appears only for an active filter",()=>{
  const html=renderToStaticMarkup(React.createElement(AddSourceList,{model,query:""}));
  assert.doesNotMatch(html,/>Show all services</);
});
