import {test} from "node:test";
import assert from "node:assert/strict";
import {deriveCapabilityGroups} from "./toolkit_capability_levels.mjs";
const definitions=[{id:"base",name:"Base",level:1},{id:"future",name:"Future",level:7},{id:"absent",name:"Absent",level:9}];
const component=(id,group,validation="validated",required=true)=>({id,name:id,group,validation,required,capabilityIds:[id]});
const caps=[{id:"a",state:"available"},{id:"b",state:"available"}];
test("derives arbitrary groups from components, not hardcoded levels",()=>{
 const result=deriveCapabilityGroups([component("b","future")],definitions,caps,[{capabilities:["b"]}]);
 assert.deepEqual(result.groups.map(g=>g.id),["future"]);
 assert.equal(result.supportedLevel,7);assert.equal(result.availableLevel,7);
});
test("planned or optional-only components cannot qualify a group",()=>{
 const result=deriveCapabilityGroups([component("a","base","pilot"),component("b","future","validated",false)],definitions,caps,[{capabilities:["a","b"]}]);
 assert.equal(result.supportedLevel,0);assert.equal(result.availableLevel,0);
});
test("validated components require registered executor and a single capable builder",()=>{
 const components=[component("a","base"),component("b","base")];
 assert.equal(deriveCapabilityGroups(components,definitions,caps.slice(0,1)).supportedLevel,0);
 const result=deriveCapabilityGroups(components,definitions,caps,[{capabilities:["a"]},{capabilities:["b"]}]);
 assert.equal(result.supportedLevel,1);assert.equal(result.availableLevel,0);
 assert.equal(deriveCapabilityGroups(components,definitions,caps,[{capabilities:["a","b"]}]).availableLevel,1);
});
