import {test} from "node:test";
import assert from "node:assert/strict";
import {toolkitBuildLabel,desiredToolkitLabels,toolkitLabelDelta} from "./toolkit_build_labels.mjs";
const now=Date.parse("2026-12-07T00:00:00Z"),at=new Date(now).toISOString();
const host=arch=>({managedHost:{},arch,os:"linux",githubRunnerName:"builder-"+arch,lastSeen:at,hostVersion:"0.8.37",packages:[{name:"esp-idf",version:"ESP-IDF v5.5.6"}]});
const proof={family:"esp-idf",version:"5.5.6",state:"ready",runnerIdentity:"maincreate-runner",hostVersion:"0.8.37",verifiedAt:at};
const label="toolkit-esp-idf-5-5-6";
test("label is toolkit and exact release, independent of host architecture",()=>{
 assert.equal(toolkitBuildLabel("esp-idf","5.5.6"),label);
 for(const arch of ["arm64","x64"])assert.deepEqual(desiredToolkitLabels({...host(arch),toolkitBuildReadiness:[proof]},now),[label]);
});
test("installed inventory alone, wrong identity, stale proof and incompatible hosts fail closed",()=>{
 assert.deepEqual(desiredToolkitLabels(host("arm64"),now),[]);
 for(const patch of [{runnerIdentity:"root"},{hostVersion:"0.8.36"},{state:"failed"},{verifiedAt:new Date(now-700000).toISOString()}])
  assert.deepEqual(desiredToolkitLabels({...host("arm64"),toolkitBuildReadiness:[{...proof,...patch}]},now),[]);
 assert.deepEqual(desiredToolkitLabels({...host("arm64"),os:"windows",toolkitBuildReadiness:[proof]},now),[]);
});
test("reconcile only toolkit-version labels, preserve unrelated labels",()=>{
 assert.deepEqual(toolkitLabelDelta(["self-hosted","maincreate-arm64","custom","toolkit-esp-idf-6-1-1"],[label]),{add:[label],remove:["toolkit-esp-idf-6-1-1"]});
});
