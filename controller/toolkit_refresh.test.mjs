import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
test("Refresh requires internal authentication and queues only eligible hosts once",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"maincreate-refresh-"));
 const old=process.env.MAIN_DATA_DIR,oldToken=process.env.MAIN_SERVICE_TOKEN;
 process.env.MAIN_DATA_DIR=dir;process.env.MAIN_SERVICE_TOKEN="a".repeat(64);
 const now=new Date().toISOString();
 const base={managedHost:{},githubRunnerName:"builder",hostVersion:"0.8.38",lastSeen:now};
 const a="a".repeat(24),b="b".repeat(24),c="c".repeat(24);
 writeFileSync(join(dir,"state.json"),JSON.stringify({schema:1,config:{},github:{},invites:[],runners:[
 {...base,id:a,name:"ready"},{...base,id:b,name:"old",hostVersion:"0.8.37"},{...base,id:c,name:"offline",lastSeen:"2000-01-01T00:00:00Z"}]}));
 try{
 const {localRoute}=await import("./routes.mjs");
 const req=(body,token="a".repeat(64))=>new Request("http://localhost/api/internal/builders/toolkit-refresh",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+token},body:JSON.stringify(body)});
 assert.equal((await localRoute(req({},"wrong"))).status,401);
 const result=await (await localRoute(req({}))).json();
 assert.equal(result.queued.length,1);assert.equal(result.queued[0].id,a);
 assert.equal(result.skipped.length,2);
 const again=await (await localRoute(req({runner_id:a}))).json();
 assert.equal(again.queued.length,0);
 assert.equal(JSON.parse(readFileSync(join(dir,"state.json"),"utf8")).hostActions[0].type,"toolkit.refresh");
 }finally{
 if(old===undefined)delete process.env.MAIN_DATA_DIR;else process.env.MAIN_DATA_DIR=old;
 if(oldToken===undefined)delete process.env.MAIN_SERVICE_TOKEN;else process.env.MAIN_SERVICE_TOKEN=oldToken;
 rmSync(dir,{recursive:true,force:true});
 }
});
