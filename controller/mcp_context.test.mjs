import {test} from "node:test";
import assert from "node:assert/strict";
import {mcpResult,mcpView,validateMcpView} from "../gateway/mcp-view.mjs";

const job=i=>({id:"job-"+i,capability:"firmware.esp_idf.flash",runner_id:"runner",status:i===0?"failed":"completed",created_at:"2026-12-08",completed_at:"2026-12-08",logs:"verbose build log ".repeat(1200)+"FINAL ERROR",steps:[{status:"completed"}],asset_ids:["asset"],progress:{percent:100}});
test("discovery projects manifests and provides pagination without duplicated JSON",()=>{
 const input={capabilities:Array.from({length:33},(_,i)=>({id:"cap."+i,version:"1.0.0",state:"available",description:"long ".repeat(100),parameters:{type:"object"},steps:[{capability:"test"}]}))};
 const args={resource:"capabilities"};
 const r=mcpResult("maincreate_discover",args,input);
 assert.equal(r.structuredContent.capabilities.length,20);
 assert.equal(r.structuredContent.pagination.capabilities.next_offset,20);
 assert.equal(r.structuredContent.capabilities[0].parameters,undefined);
 assert.ok(Buffer.byteLength(JSON.stringify(r))<3000);
 assert.ok(Buffer.byteLength(JSON.stringify(r))<Buffer.byteLength(JSON.stringify(input))*.15);
 assert.ok(!r.content[0].text.includes("cap.0"));
 const page=mcpView("maincreate_discover",{...args,offset:20},input);
 assert.equal(page.capabilities[0].id,"cap.20");
 assert.equal(page.pagination.capabilities.next_offset,null);
 const full=mcpResult("maincreate_discover",{...args,detail:"full"},input);
 assert.deepEqual(full.structuredContent,input);
 assert.deepEqual(JSON.parse(full.content[0].text),input);
});
test("job list is compact, status retains progress and failure tail",()=>{
 const input={jobs:Array.from({length:30},(_,i)=>job(i))};
 const r=mcpResult("maincreate_jobs",{action:"list"},input);
 assert.equal(r.structuredContent.jobs.length,5);
 assert.equal(r.structuredContent.jobs[0].logs,undefined);
 assert.equal(r.structuredContent.pagination.jobs.next_offset,5);
 assert.ok(Buffer.byteLength(JSON.stringify(r))<2000);
 const failed=mcpView("maincreate_jobs",{action:"get"},{job:job(0)}).job;
 assert.equal(failed.progress.percent,100);
 assert.deepEqual(failed.asset_ids,["asset"]);
 assert.ok(failed.logs.endsWith("FINAL ERROR"));
 assert.equal(failed.logs.length,1000);
 assert.equal(failed.logs_omitted,true);
 assert.equal(mcpView("maincreate_jobs",{action:"get"},{job:job(1)}).job.logs,undefined);
 assert.deepEqual(mcpView("maincreate_jobs",{action:"get",detail:"full"},{job:job(1)}),{job:job(1)});
 assert.equal(mcpView("maincreate_inspect",{resource:"job"},job(0)).logs.length,1000);
});
test("logs are bounded by default with explicit offsets and full escape hatch",()=>{
 const input={id:"job",status:"failed",logs:"abcdef".repeat(500)+"!",progress:{percent:10}};
 const last=mcpView("maincreate_jobs",{action:"logs"},input);
 assert.equal(last.logs.length,1200);assert.ok(last.logs.endsWith("!"));assert.equal(last.next_log_offset,null);
 const first=mcpView("maincreate_jobs",{action:"logs",log_offset:0,log_limit:6},input);
 assert.equal(first.logs,"abcdef");assert.equal(first.next_log_offset,6);
 assert.deepEqual(mcpView("maincreate_jobs",{action:"logs",detail:"full"},input),input);
 assert.throws(()=>validateMcpView("maincreate_jobs",{action:"logs",log_limit:8001}));
});
test("asset pages retain identifiers; raw reads and execution responses are unchanged",()=>{
 const input={assets:Array.from({length:12},(_,i)=>({id:String(i),name:"firmware.bin",job_id:"job",size:12,complete:true,sha256:"a".repeat(64)}))};
 const r=mcpView("maincreate_assets",{action:"list"},input);
 assert.equal(r.assets[0].id,"11");assert.equal(r.assets[0].sha256,undefined);assert.equal(r.pagination.assets.next_offset,5);
 assert.equal(mcpView("maincreate_assets",{action:"list",offset:5},input).assets[0].id,"6");
 const bytes={asset:input.assets[0],offset:0,content_base64:"YWJj",next_offset:3,complete:true};
 assert.deepEqual(mcpView("maincreate_assets",{action:"get",offset:0},bytes),bytes);
 const mutation={job:job(0),created:true,requires_approval:true};
 assert.deepEqual(mcpView("maincreate_execute",{},mutation),mutation);
 assert.throws(()=>validateMcpView("maincreate_discover",{limit:51}));
});
