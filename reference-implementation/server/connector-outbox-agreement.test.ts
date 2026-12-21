// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {projectLocalDeviceProgress,type HeartbeatRow} from "./connector-outbox-axis.ts";
import {sourceDeclarationFromLegacyConnectorManifest} from "./source-declaration-legacy-collection.ts";
test("the summary carries the trusted computer name for every source surface",()=>{
 const row={connectorId:"northwind",connectorInstanceId:"practice-source",deviceId:"practice-device",deviceName:"Practice computer",deviceRevokedAt:null,deviceStatus:"active",lastHeartbeatAt:null,lastHeartbeatStatus:null,lastIngestAt:null,manifestGeneration:null,outboxDiagnostics:null,recordsPending:1,sourceInstanceId:"practice-instance",sourceStatus:"active",updatedAt:null} as HeartbeatRow & {deviceName:string};
 assert.equal(projectLocalDeviceProgress([row])?.device_name,"Practice computer");
 assert.equal(projectLocalDeviceProgress([row])?.source_instance_id,"practice-instance");
 assert.equal(projectLocalDeviceProgress([row,{...row,deviceId:"other",deviceName:"Other computer"}])?.device_name,null);
 assert.equal(projectLocalDeviceProgress([row,{...row,sourceInstanceId:"other-instance"}])?.source_instance_id,null);
});
test("a legacy manifest stream without selection projects selection booleans as false",()=>{
 const declaration=sourceDeclarationFromLegacyConnectorManifest({
  connector_id:"https://fixtures.pdpp.test/implementations/legacy-selection",
  display_name:"Legacy selection",
  protocol_version:"0.1.0",
  version:"1.0.0",
  streams:[{
   name:"records",
   semantics:"mutable_state",
   primary_key:["id"],
   schema:{type:"object",properties:{id:{type:"string"}},required:["id"]},
  }],
 },{
  declarationVersion:"1",
  publisherId:"https://publishers.pdpp.test/fixtures",
  sourceId:"https://fixtures.pdpp.test/sources/legacy-selection",
 });
 assert.deepEqual(declaration.streams[0]?.selection,{fields:false,resources:false});
});
