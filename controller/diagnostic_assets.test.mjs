import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
const dir=mkdtempSync(join(tmpdir(),"maincreate-diagnostic-"));
process.env.MAIN_DATA_DIR=dir;
const {agentAsset,fabricCall,diagnosticDownload}=await import("./fabric.mjs");
test.after(()=>rmSync(dir,{recursive:true,force:true}));
test("large diagnostic artifacts are scoped to collection jobs and verified on disk",async()=>{
 const runner={id:"a".repeat(24)},other={id:"b".repeat(24)},job="c".repeat(32),ordinary="d".repeat(32);
 writeFileSync(join(dir,"fabric.json"),JSON.stringify({version:1,plans:[],jobs:[{id:job,runnerId:runner.id,status:"running",capability:"device.diagnostics.collect",assetIds:[]},{id:ordinary,runnerId:runner.id,status:"running",capability:"host.snapshot",assetIds:[]}],assets:[]}));
 const size=9*1024*1024,payload=Buffer.alloc(size,65),base={action:"begin",size,name:"support.zip",mime:"application/zip"};
 assert.throws(()=>agentAsset(other,{...base,job_id:job}),/does not own/);
 assert.throws(()=>agentAsset(runner,{...base,job_id:ordinary}),/asset size/);
 assert.throws(()=>agentAsset(runner,{...base,name:"other.zip",job_id:job}),/only support.zip/);
 assert.throws(()=>fabricCall("maincreate_assets",base),/asset size/);
 const result=agentAsset(runner,{...base,job_id:job});
 assert.equal(result.max_chunk_bytes,512*1024);assert.equal(result.asset.kind,"diagnostic");
 const id=result.asset.id;
 assert.throws(()=>diagnosticDownload(id),/not found/);
 for(let offset=0;offset<size;offset+=result.max_chunk_bytes){
  const bytes=payload.subarray(offset,offset+result.max_chunk_bytes);
  agentAsset(runner,{job_id:job,action:"chunk",asset_id:id,offset,content_base64:bytes.toString("base64")});
 }
 assert.throws(()=>agentAsset(runner,{job_id:job,action:"finish",asset_id:id}),/digest mismatch/);
 const sha=createHash("sha256").update(payload).digest("hex");
 assert.equal(agentAsset(runner,{job_id:job,action:"finish",asset_id:id,sha256:sha}).asset.sha256,sha);
 const response=diagnosticDownload(id);
 assert.equal(response.headers.get("content-length"),String(size));
 assert.deepEqual(Buffer.from(await response.arrayBuffer()),payload);
});
