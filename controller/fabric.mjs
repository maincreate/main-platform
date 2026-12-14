import {randomBytes,createHash} from "node:crypto";
import {mkdirSync,existsSync,readFileSync,writeFileSync,renameSync,chmodSync,openSync,writeSync,readSync,closeSync,statSync,rmSync,statfsSync,createReadStream} from "node:fs";
import {Readable} from "node:stream";
import {join} from "node:path";
import {verifyFlashEvidence} from "./flash_evidence.mjs";

const root=process.env.MAIN_DATA_DIR||"./.maincreate-data";
const database=join(root,"fabric.json"),assetDir=join(root,"assets");
const MAX_ASSET=8*1024*1024,MAX_CHUNK=48*1024,MAX_STORED=80*1024*1024;
const MAX_DIAGNOSTIC_ASSET=1024*1024*1024,MAX_DIAGNOSTIC_CHUNK=512*1024,MAX_DIAGNOSTIC_STORED=2*1024*1024*1024;
// The MCP surface is stable. These versioned, curated files define what it can discover.
// Only adapters implemented in the runner may be marked executable.
const readManifest=name=>JSON.parse(readFileSync(new URL("../registry/"+name,import.meta.url),"utf8"));
const CAPS=readManifest("capabilities.json");
const TOOLKITS=readManifest("toolkits.json");
const RUNNER_ADAPTERS=new Set(["device.diagnostics.start","device.diagnostics.status","device.diagnostics.annotate","device.diagnostics.stop","device.diagnostics.list","device.diagnostics.collect","device.input.touch","device.serial.capture.start","device.serial.capture.rolling.start","device.serial.capture.list","device.serial.capture.read","device.serial.capture.stop","host.snapshot","host.reboot","host.power.get","host.power.set","firmware.esp_idf.build","sdk.arduino_cli.install","sdk.esp_idf.install","firmware.esp_idf.smoke_build","firmware.esp_idf.probe","firmware.esp_idf.backup","firmware.esp_idf.security_preflight","firmware.esp_idf.flash","camera.discover","camera.snapshot","camera.observe","camera.live_sample","camera.record.arm","camera.record.read","camera.record.stop","camera.settings.get","camera.settings.set","sdk.camera.install"]);
function validateRegistry(){
 const ids=new Set();
 for(const c of CAPS){
  if(!c||typeof c.id!=="string"||!/^[a-z][a-z0-9_.]+$/.test(c.id)||ids.has(c.id)||
    typeof c.version!=="string"||!/^\d+\.\d+\.\d+$/.test(c.version)||
    !["action","workflow"].includes(c.kind)||!["available","unavailable"].includes(c.state)||
    !Array.isArray(c.steps)||c.steps.length>8||!Array.isArray(c.platforms)||
    !c.parameters||c.parameters.type!=="object")
   throw new Error("Invalid or duplicate capability manifest");
  if(c.state==="available"&&
     (c.steps.length===0||c.steps.some(st=>!RUNNER_ADAPTERS.has(st.capability))))
   throw new Error("Capability cannot be enabled without a reviewed runner adapter");
  ids.add(c.id);
 }
}
validateRegistry();
const uid=()=>randomBytes(16).toString("hex");
// Enrolled hosts currently use 12-byte (24 hex) IDs; accept legacy 16-byte IDs as well.
const validRunnerId=id=>typeof id==="string"&&/^(?:[a-f0-9]{24}|[a-f0-9]{32})$/.test(id);
const sha=x=>createHash("sha256").update(x).digest("hex");
const error=(code,message)=>Object.assign(new Error(message),{status:code});
function store(){if(!existsSync(database))return {version:1,plans:[],jobs:[],assets:[]};
 const s=JSON.parse(readFileSync(database,"utf8"));
 if(s.version!==1||!Array.isArray(s.plans)||!Array.isArray(s.jobs)||!Array.isArray(s.assets))
  throw error(500,"Invalid fabric state");
 return s;
}
function save(s){
 mkdirSync(root,{recursive:true,mode:0o700});
 const temp=join(root,".fabric-"+uid());
 writeFileSync(temp,JSON.stringify(s),{mode:0o600,flag:"wx"});
 renameSync(temp,database);chmodSync(database,0o600);
}
const clean=(v)=>v&&typeof v==="object"&&!Array.isArray(v)?v:{};
const bounded=(s,n=128)=>typeof s==="string"&&s.length>0&&s.length<=n;
function validParams(schema,input){
 if(!input||typeof input!=="object"||Array.isArray(input))throw error(422,"parameters must be an object");
 const allowed=schema.properties||{};
 for(const k of Object.keys(input)){
  if(!Object.hasOwn(allowed,k))throw error(422,"Unsupported parameter: "+k);
  if(typeof input[k]!=="string"||input[k].length>256||!new RegExp(allowed[k].pattern||"^.*$").test(input[k])||
     (Array.isArray(allowed[k].enum)&&!allowed[k].enum.includes(input[k])))
   throw error(422,"Invalid parameter: "+k);
 }
 for(const k of schema.required||[])if(!Object.hasOwn(input,k))throw error(422,"Missing parameter: "+k);
 return Object.fromEntries(Object.entries(input));
}
function manifest(id){return CAPS.find(c=>c.id===id);}
function runnerBy(ctx,id){return (ctx.runners||[]).find(r=>r.id===id);}
// Telemetry is additive and never determines terminal job state or upgrade eligibility.
function publicProgress(j,now=Date.now()){
 const p=j.telemetry;
 return {supported:!!p,phase:p?.phase??null,step_index:p?.step_index??null,
  completed:p?.completed??null,total:p?.total??null,unit:p?.unit??null,
  percent:p?.total>0&&p.completed!==null?Math.round(p.completed/p.total*10000)/100:null,
  rate:p?.rate??null,eta_seconds:p?.eta_seconds??null,
  last_heartbeat_at:p?.heartbeatAt??null,last_activity_at:p?.activityAt??null,
  heartbeat_stale:j.status==="running"&&p?now-Date.parse(p.heartbeatAt)>60000:null,
  sequence:p?.sequence??null,
  elapsed_seconds:j.startedAt?Math.max(0,Math.floor((Date.parse(j.completedAt||new Date(now).toISOString())-Date.parse(j.startedAt))/1000)):null,
  cancellation_supported:["queued","awaiting_approval"].includes(j.status)};
}
function publicJob(j){return {id:j.id,plan_id:j.planId,capability:j.capability,runner_id:j.runnerId,
 status:j.status,created_at:j.createdAt,approved_at:j.approvedAt||null,started_at:j.startedAt||null,
 source:j.parameters?.repository?{repository:j.parameters.repository,revision:j.parameters.revision||null}:null,
 completed_at:j.completedAt||null,steps:j.steps,logs:j.logs||"",asset_ids:j.assetIds||[],
 progress:publicProgress(j),error:j.error||null,...(j.rebootProof?{reboot_proof:j.rebootProof}:{}),target_mac:j.capability==="firmware.esp_idf.flash"?j.parameters?.expected_mac:null};}
function publicAsset(a){return {id:a.id,name:a.name,mime:a.mime,size:a.size,received:a.received,
 complete:a.complete,sha256:a.complete?a.sha256:null,job_id:a.jobId||null,...(a.kind==="diagnostic"?{kind:"diagnostic"}:{})};}
const rebootBootId=v=>typeof v==="string"&&/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(v);
const validRebootProof=p=>p&&rebootBootId(p.before)&&rebootBootId(p.after)&&p.before!==p.after;
const recent=r=>r?.lastSeen&&Date.now()-Date.parse(r.lastSeen)<120000&&Date.now()-Date.parse(r.lastSeen)>-120000;
const fabricReady=r=>!!recent(r)&&!!r.fabricObservedAt&&Date.now()-Date.parse(r.fabricObservedAt)<120000&&Array.isArray(r.fabricCapabilities)&&r.fabricCapabilities.length>0;

const semver=v=>/^\d+\.\d+\.\d+$/.test(v||"")?v.split(".").map(Number):null;
function hostReleaseStatus(installed,expected){
 const current=semver(installed),target=semver(expected);
 if(!current||!target)return "unknown";
 for(let i=0;i<3;i++){if(current[i]<target[i])return "update_available";if(current[i]>target[i])return "newer";}
 return "current";
}
function publicRunner(r,ctx){
 const installed=r.hostVersion||null,expected=ctx.expectedHostVersion||null;
 const upgrade=r.upgrade&&typeof r.upgrade==="object"?{
  phase:r.upgrade.phase||null,target_version:r.upgrade.targetVersion||null,
  completed_at:r.upgrade.completedAt||null,error:r.upgrade.error||null}:null;
 return {
  id:r.id,name:r.name,os:r.os,arch:r.arch,lastSeen:r.lastSeen||null,online:!!recent(r),
  fabric_ready:fabricReady(r),executor_capabilities:r.fabricCapabilities||[],
  host_service:{managed:!!r.managedHost,installed_version:installed,expected_version:expected,
   version_status:hostReleaseStatus(installed,expected),observed_at:r.hostVersionObservedAt||null,upgrade},
  github_runner:{name:r.githubRunnerName||null,labels:Array.isArray(r.labels)?r.labels:[]},
  toolkit_build_readiness:r.toolkitBuildReadiness||[],toolkit_labels_reconciled_at:r.toolkitLabelsReconciledAt||null,
  packages:Array.isArray(r.packages)?r.packages:[]
 };
}

function createPlan(args,ctx) {
 const id=args.capability,cap=manifest(id);
 if(!cap||cap.state!=="available")throw error(422,"Capability is not available");
 if(!bounded(args.runner_id,80))throw error(422,"runner_id is required");
 const runner=runnerBy(ctx,args.runner_id);
 if(!runner)throw error(404,"Runner not enrolled");
 if(!cap.platforms.includes(runner.os))throw error(422,"Runner operating system not supported");
 if(id==="host.reboot"&&(!runner.managedHost||!fabricReady(runner)||!runner.fabricCapabilities.includes(id)||runner.decommission))throw error(409,"Reboot requires a ready, managed Linux host advertising host.reboot");
 const params=validParams(cap.parameters,clean(args.parameters));
 const s=store();s.plans=s.plans.filter(p=>Date.now()-Date.parse(p.createdAt)<24*3600e3).slice(-99);
 const p={id:uid(),capability:id,version:cap.version,runnerId:runner.id,parameters:params,
  steps:cap.steps.map((step,i)=>({index:i,capability:step.capability,status:"pending"})),
  createdAt:new Date().toISOString(),expiresAt:Date.now()+30*60e3};
 s.plans.push(p);save(s);
 return {plan_id:p.id,capability:p.capability,version:p.version,runner_id:p.runnerId,
  parameters:p.parameters,steps:p.steps,requires_approval:cap.risk==="device-write",runner_online:!!recent(runner),
  runner_execution_ready:fabricReady(runner),executor_capabilities:runner.fabricCapabilities||[],
  expires_at:new Date(p.expiresAt).toISOString(),
  notice:"Planning does not execute. maincreate_execute queues a typed job for the enrolled runner."};
}
function createJob(args,ctx){
 const s=store(),p=s.plans.find(x=>x.id===args.plan_id);
 if(!p||Date.now()>p.expiresAt)throw error(404,"Plan missing or expired; re-plan");
 if(!runnerBy(ctx,p.runnerId))throw error(404,"Runner no longer enrolled");
 const existing=s.jobs.find(j=>j.planId===p.id);
 if(existing)return {job:publicJob(existing),created:false,requires_approval:existing.status==="awaiting_approval"};
 if(p.capability==="host.reboot"&&s.jobs.some(j=>j.capability===p.capability&&j.runnerId===p.runnerId&&["queued","running"].includes(j.status)))throw error(409,"A reboot request is already active for this host");
 if(s.jobs.length>=200)throw error(409,"Job history limit reached; archive required");
 const j={id:uid(),planId:p.id,capability:p.capability,runnerId:p.runnerId,
  parameters:p.parameters,version:p.version,steps:p.steps.map(x=>({...x})),
  status:manifest(p.capability)?.risk==="device-write"?"awaiting_approval":"queued",createdAt:new Date().toISOString(),logs:"",assetIds:[]};
 s.jobs.push(j);save(s);
 return {job:publicJob(j),created:true,requires_approval:j.status==="awaiting_approval",
  notice:j.status==="awaiting_approval"?"Explicit administrator approval is required before any device write.":"Job queued. The enrolled runner may claim it without another approval step."};
}
function inspect(args,ctx){
 const kind=args.resource||"capability",id=args.id;
 if(kind==="capability"){
  const c=manifest(id);
  if(!c)throw error(404,"Unknown capability");
  return c;
 }
 if(kind==="toolkit"){
  const t=TOOLKITS.find(x=>x.id===id);
  if(!t)throw error(404,"Unknown toolkit");
  return t;
 }
 if(kind==="device"){
  const d=(ctx.devices||[]).find(x=>x.id===id);
  if(!d)throw error(404,"Unknown device");
  return {id:d.id,runnerId:d.runnerId,runnerName:d.runnerName,port:d.port,
   product:d.product,description:d.description,vid:d.vid,pid:d.pid,
   identityConfidence:d.identityConfidence,connected:d.lifecycle==="connected",
   lifecycle:d.lifecycle,lastSeen:d.lastSeen,label:d.label||null};
 }
 if(kind==="runner"){
  const r=runnerBy(ctx,id);
  if(!r)throw error(404,"Unknown runner");
  return publicRunner(r,ctx);
 }
 if(kind==="job"){
  const j=store().jobs.find(x=>x.id===id);
  if(!j)throw error(404,"Unknown job");
  return publicJob(j);
 }
 throw error(422,"Unknown resource type");
}
function discover(args,ctx){
 const resource=args.resource||"all",q=(args.query||"").toLowerCase();
 if(!["all","capabilities","toolkits","runners","devices","workspace","jobs","assets"].includes(resource))
  throw error(422,"Unknown resource type");
 const result={};
 if(resource==="all"||resource==="capabilities")result.capabilities=CAPS.filter(x=>!q||(x.id+" "+x.description).toLowerCase().includes(q));
 if(resource==="all"||resource==="toolkits")result.toolkits=TOOLKITS.filter(t=>!q||(t.id+" "+t.description).toLowerCase().includes(q));
 if(resource==="all"||resource==="runners")result.runners=(ctx.runners||[]).map(r=>publicRunner(r,ctx)).filter(x=>!q||(x.name+" "+x.os).toLowerCase().includes(q));
 if(resource==="all"||resource==="devices")result.devices=(ctx.devices||[]).filter(d=>
  !q||((d.label||"")+" "+(d.product||"")+" "+(d.port||"")+" "+(d.runnerName||"")).toLowerCase().includes(q))
  .slice(0,50).map(d=>({id:d.id,runnerId:d.runnerId,runnerName:d.runnerName,
   product:d.product,port:d.port,identityConfidence:d.identityConfidence,
   lastSeen:d.lastSeen,lifecycle:d.lifecycle,label:d.label||null}));
 if(resource==="all"||resource==="workspace")result.workspace=ctx.workspace||{name:"Main{Create}"};
 if(resource==="jobs")result.jobs=store().jobs.slice(-30).reverse().map(publicJob);
 if(resource==="assets")result.assets=store().assets.filter(x=>x.complete).map(publicAsset);
 return result;
}
function jobs(args) {
 const s=store(),action=args.action||"list";
 if(action==="list")return {jobs:s.jobs.slice(-50).reverse().map(publicJob)};
 const j=s.jobs.find(x=>x.id===args.job_id);
 if(!j)throw error(404,"Job not found");
 if(action==="get"||action==="logs")return action==="get"?{job:publicJob(j)}:
  {id:j.id,status:j.status,logs:j.logs||"",steps:j.steps,progress:publicProgress(j)};
 if(action==="cancel"){
  if(!["awaiting_approval","queued"].includes(j.status))throw error(409,"Only unclaimed jobs may be cancelled");
  j.status="cancelled";j.completedAt=new Date().toISOString();save(s);
  return {job:publicJob(j)};
 }
 throw error(422,"Unknown job action");
}
function assetFile(id){if(!/^[a-f0-9]{32}$/.test(id))throw error(422,"Invalid asset identifier");return join(assetDir,id);}
// Rolling cache: evict complete historical job bundles, never active inputs.
// Metadata is committed before unlinking so a crash cannot leave dangling references.
function reserveAsset(s,size){
 const protectedJobs=new Set();
 for(const j of s.jobs){
  if(["running","queued","awaiting_approval"].includes(j.status)){
   protectedJobs.add(j.id);
   for(const [k,v] of Object.entries(j.parameters||{})){
    if(k.endsWith("_job_id")&&typeof v==="string")protectedJobs.add(v);
   }
  }
 }
 // Keep latest successful source per repository/runner and security per device.
 const seen=new Set();
 for(const j of [...s.jobs].reverse()){
  if(j.status!=="completed")continue;
  const p=j.parameters||{};
  let key=null;
  if(j.capability==="firmware.esp_idf.import_build")key="source:"+j.runnerId+":"+p.repository;
  if(j.capability==="firmware.esp_idf.security_preflight")key="security:"+j.runnerId+":"+p.port+":"+p.expected_mac;
  if(key&&!seen.has(key)&&s.assets.some(a=>a.jobId===j.id&&a.complete)){seen.add(key);protectedJobs.add(j.id);}
 }
 const ordinary=s.assets.filter(a=>a.kind!=="diagnostic");
 let count=ordinary.length,bytes=ordinary.reduce((n,a)=>n+a.size,0);
 const removed=[],groups=new Map();
 for(const a of ordinary){
  const key=a.jobId||a.id;
  if(!groups.has(key))groups.set(key,[]);
  groups.get(key).push(a);
 }
 for(const group of [...groups.values()].sort((a,b)=>String(a[0].createdAt).localeCompare(String(b[0].createdAt)))){
  if(count<100&&bytes+size<=MAX_STORED)break;
  if(group.some(a=>!a.complete||protectedJobs.has(a.jobId)))continue;
  removed.push(...group);count-=group.length;bytes-=group.reduce((n,a)=>n+a.size,0);
 }
 // Soft limit: active/pinned artifacts can temporarily exceed the target.
 if(removed.length){
  const ids=new Set(removed.map(a=>a.id));
  s.assets=s.assets.filter(a=>!ids.has(a.id));
  for(const j of s.jobs)j.assetIds=(j.assetIds||[]).filter(id=>!ids.has(id));
  save(s);
  for(const a of removed){try{rmSync(assetFile(a.id),{force:true});}catch(e){console.warn("Asset eviction unlink failed",a.id,e.code);}}
 }
}
function reserveDiagnosticAsset(s,size){
 const rows=s.assets.filter(a=>a.kind==="diagnostic").sort((a,b)=>String(a.createdAt).localeCompare(String(b.createdAt)));
 const removed=[];let bytes=rows.reduce((n,a)=>n+a.size,0),count=rows.length;
 for(const a of rows){
  const job=s.jobs.find(j=>j.id===a.jobId);
  if(job&&["running","queued","awaiting_approval"].includes(job.status))continue;
  if(a.complete&&count<5&&bytes+size<=MAX_DIAGNOSTIC_STORED)continue;
  removed.push(a);count--;bytes-=a.size;
 }
 if(count>=5||bytes+size>MAX_DIAGNOSTIC_STORED)throw error(409,"Diagnostic storage busy; bundle retained on Builder");
 if(removed.length){
  const ids=new Set(removed.map(a=>a.id));
  s.assets=s.assets.filter(a=>!ids.has(a.id));for(const j of s.jobs)j.assetIds=(j.assetIds||[]).filter(id=>!ids.has(id));save(s);
  for(const a of removed){try{rmSync(assetFile(a.id),{force:true});}catch(e){console.warn("Diagnostic cache eviction failed",a.id,e.code);}}
 }
 mkdirSync(assetDir,{recursive:true,mode:0o700});
 const fs=statfsSync(assetDir);
 if(fs.bavail*fs.bsize<size+256*1024*1024)throw error(409,"Insufficient Platform space; bundle retained on Builder");
}
function beginAsset(args,{jobId=null,diagnostic=false}={}){
 const size=args.size;
 if(!Number.isSafeInteger(size)||size<1||size>(diagnostic?MAX_DIAGNOSTIC_ASSET:MAX_ASSET))throw error(422,"Invalid asset size");
 if(!bounded(args.name,120)||!awaitName(args.name))throw error(422,"Invalid filename");
 const s=store();
 if(jobId&&!s.jobs.some(j=>j.id===jobId&&j.status==="running"))throw error(409,"Job not running");
 if(diagnostic)reserveDiagnosticAsset(s,size);else reserveAsset(s,size);
 const asset={id:uid(),name:args.name,mime:bounded(args.mime,80)?args.mime:"application/octet-stream",
  size,received:0,complete:false,createdAt:new Date().toISOString(),jobId,...(diagnostic?{kind:"diagnostic"}:{})};
 mkdirSync(assetDir,{recursive:true,mode:0o700});
 const fd=openSync(assetFile(asset.id),"wx",0o600);closeSync(fd);
 s.assets.push(asset);save(s);return {asset:publicAsset(asset),max_chunk_bytes:diagnostic?MAX_DIAGNOSTIC_CHUNK:MAX_CHUNK};
}
const awaitName=s=>/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(s)&&!s.includes("..");
function chunkAsset(args){
 const s=store(),a=s.assets.find(x=>x.id===args.asset_id);
 if(!a||a.complete)throw error(404,"Open asset not found");
 if(!Number.isSafeInteger(args.offset)||args.offset!==a.received)throw error(409,"Upload offset mismatch");
 if(typeof args.content_base64!=="string"||!/^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(args.content_base64))
  throw error(422,"Invalid base64 upload");
 const chunk=Buffer.from(args.content_base64,"base64");
 if(chunk.length<1||chunk.length>(a.kind==="diagnostic"?MAX_DIAGNOSTIC_CHUNK:MAX_CHUNK)||a.received+chunk.length>a.size)
  throw error(422,"Upload chunk size exceeds bounds");
 const fd=openSync(assetFile(a.id),"r+");
 try{if(writeSync(fd,chunk,0,chunk.length,a.received)!==chunk.length)throw error(503,"Short asset write");}finally{closeSync(fd);}
 a.received+=chunk.length;save(s);
 return {asset_id:a.id,received:a.received,remaining:a.size-a.received};
}
function hashDiagnosticFile(a){
 const fd=openSync(assetFile(a.id),"r"),h=createHash("sha256"),buffer=Buffer.alloc(512*1024);
 let total=0;
 try{for(;;){const n=readSync(fd,buffer,0,buffer.length,null);if(n===0)break;h.update(buffer.subarray(0,n));total+=n;}}finally{closeSync(fd);}
 if(total!==a.size)throw error(503,"Diagnostic asset file size mismatch");
 return h.digest("hex");
}
export function diagnosticDownload(id){
 const a=store().assets.find(x=>x.id===id&&x.complete&&x.kind==="diagnostic");
 if(!a)throw error(404,"Diagnostic bundle not found");
 const file=assetFile(a.id);
 if(statSync(file).size!==a.size)throw error(503,"Diagnostic bundle truncated");
 return new Response(Readable.toWeb(createReadStream(file)),{headers:{"content-type":"application/zip","content-length":String(a.size),"content-disposition":"attachment; filename=\"support-"+a.id+".zip\"","cache-control":"no-store","x-content-type-options":"nosniff"}});
}
function finishAsset(args){
 const s=store(),a=s.assets.find(x=>x.id===args.asset_id);
 if(!a)throw error(404,"Asset not found");
 if(a.complete)return {asset:publicAsset(a)};
 if(a.received!==a.size)throw error(409,"Asset upload incomplete");
 const hash=a.kind==="diagnostic"?hashDiagnosticFile(a):sha(readFileSync(assetFile(a.id)));
 if((a.kind==="diagnostic"&&!/^[a-f0-9]{64}$/.test(args.sha256||""))||(args.sha256&&args.sha256!==hash))throw error(422,"Asset digest mismatch");
 a.complete=true;a.sha256=hash;save(s);
 if(a.jobId){
  const j=s.jobs.find(x=>x.id===a.jobId);
  if(j&&!j.assetIds.includes(a.id)){j.assetIds.push(a.id);save(s);}
 }
 return {asset:publicAsset(a)};
}
function getAsset(args){
 const a=store().assets.find(x=>x.id===args.asset_id&&x.complete);
 if(!a)throw error(404,"Asset not found");
 const offset=args.offset??0,length=args.length??MAX_CHUNK;
 if(!Number.isSafeInteger(offset)||offset<0||offset>a.size||
  !Number.isSafeInteger(length)||length<1||length>MAX_CHUNK)
  throw error(422,"Invalid range");
 const chunk=Buffer.alloc(Math.min(length,a.size-offset));
 const fd=openSync(assetFile(a.id),"r");
 let bytes;
 try{bytes=readSync(fd,chunk,0,chunk.length,offset);}finally{closeSync(fd);}
 if(bytes!==chunk.length)throw error(503,"Asset file truncated");
 return {asset:publicAsset(a),offset,content_base64:chunk.toString("base64"),next_offset:offset+bytes,
  complete:offset+bytes>=a.size};
}
function assets(args){
 switch(args.action||"list"){
  case "list":return {assets:store().assets.filter(x=>x.complete&&(!args.job_id||x.jobId===args.job_id)).map(publicAsset)};
  case "begin":return beginAsset(args);
  case "chunk":return chunkAsset(args);
  case "finish":return finishAsset(args);
  case "get":return getAsset(args);
  default:throw error(422,"Unknown assets action");
 }
}
export function fabricCall(tool,raw,ctx={}){
 const args=clean(raw);
 switch(tool){
  case "maincreate_discover":return discover(args,ctx);
  case "maincreate_inspect":return inspect(args,ctx);
  case "maincreate_plan":return createPlan(args,ctx);
  case "maincreate_execute":return createJob(args,ctx);
  case "maincreate_jobs":return jobs(args);
  case "maincreate_assets":return assets(args);
  default:throw error(404,"Unknown fabric tool");
 }
}
export function approveJob(id,decision,confirmedMAC=null){
 const s=store(),j=s.jobs.find(x=>x.id===id);
 if(!j)throw error(404,"Job not found");
 if(j.status!=="awaiting_approval")throw error(409,"Job already handled");
 if(!["approve","reject"].includes(decision))throw error(422,"Invalid decision");
 if(j.capability==="firmware.esp_idf.flash"&&decision==="approve"&&
    (typeof confirmedMAC!=="string"||confirmedMAC!==j.parameters?.expected_mac))
  throw error(422,"Exact device MAC confirmation required for firmware flash");
 if(decision==="approve"&&j.capability==="firmware.esp_idf.flash")
  verifyFlashEvidence({flashJob:j,jobs:s.jobs,assets:s.assets,readAsset:a=>readFileSync(assetFile(a.id))});
 j.status=decision==="approve"?"queued":"rejected";
 j.approvedAt=decision==="approve"?new Date().toISOString():null;
 if(decision==="reject")j.completedAt=new Date().toISOString();
 save(s);return {job:publicJob(j)};
}
/** Select the newest, fully verified same-device backup and security report.
 * Selection is infrastructure work, never caller-supplied artifact identity.
 */
/** Resolve observed MAC from an authenticated security probe; never from USB product text. */
export function observedFlashIdentity({runnerId,port}){
 if(!validRunnerId(runnerId)||
  !/^\/dev\/(ttyUSB[0-9]+|ttyACM[0-9]+)$/.test(port||""))
  throw error(422,"Exact enrolled device attachment required");
 const s=store(),now=Date.now();
 for(const j of [...s.jobs].reverse()){
  if(j.capability!=="firmware.esp_idf.security_preflight"||
   j.status!=="completed"||j.runnerId!==runnerId||j.parameters?.port!==port)continue;
  const stamped=Date.parse(j.completedAt||"");
  if(!Number.isFinite(stamped)||stamped>now||now-stamped>7*86400000)continue;
  const a=s.assets.find(a=>a.jobId===j.id&&a.name==="esp32-security-info.json"&&a.complete&&j.assetIds?.includes(a.id));
  if(!a||sha(readFileSync(assetFile(a.id)))!==a.sha256)continue;
  let report;try{report=JSON.parse(readFileSync(assetFile(a.id),"utf8"))}catch{continue}
  if(report.schema===1&&((report.chip==="ESP32-S3"&&report.flash_size==="16MB")||(report.chip==="ESP32-P4"&&report.flash_size==="32MB"))&&
   report.port===port&&report.mac===j.parameters?.expected_mac&&
   /^[a-f0-9]{2}(:[a-f0-9]{2}){5}$/.test(report.mac))
    return {mac:report.mac,chip:report.chip,flash_size:report.flash_size,security_job_id:j.id,observed_at:j.completedAt};
 }
 throw error(409,"Connected device requires a recent authenticated ESP32 identity/security preflight");
}
export function findDeploymentEvidence({runnerId,port,mac,sourceJobId}){
 if(!validRunnerId(runnerId)||
  !/^\/dev\/(ttyUSB[0-9]+|ttyACM[0-9]+)$/.test(port||"")||
  !/^[a-f0-9]{2}(:[a-f0-9]{2}){5}$/.test(mac||"")||
  !/^[a-f0-9]{32}$/.test(sourceJobId||""))
  throw error(422,"Exact enrolled runner, device port, MAC and source required");
 const s=store(),source=s.jobs.find(j=>j.id===sourceJobId&&
  j.capability==="firmware.esp_idf.import_build"&&j.status==="completed");
 if(!source||source.runnerId!==runnerId)
  throw error(409,"Verified GitHub firmware build must be imported on the target builder");
 const eligible=cap=>s.jobs.filter(j=>j.capability===cap&&
   j.status==="completed"&&j.runnerId===runnerId&&
   j.parameters?.port===port&&j.parameters?.expected_mac===mac)
  .sort((a,b)=>String(b.completedAt).localeCompare(String(a.completedAt)));
 const security=eligible("firmware.esp_idf.security_preflight");
 let reason="No matching recent security report";
 for(const sec of security){
  const synthetic={id:uid(),capability:"firmware.esp_idf.flash",
   runnerId,status:"awaiting_approval",parameters:{
    port,expected_mac:mac,source_job_id:sourceJobId,
    security_job_id:sec.id}};
  try{
   verifyFlashEvidence({flashJob:synthetic,jobs:s.jobs,assets:s.assets,
    readAsset:a=>readFileSync(assetFile(a.id))});
   return {security_job_id:sec.id,source_job_id:source.id,
    port,expected_mac:mac};
  }catch(e){reason=e.message;}
 }
 throw error(409,"Deployment preflight not ready: "+reason);
}
/** Reuse a pending/running write rather than scheduling duplicate writes. */
export function activeDeviceFlash({runnerId,mac}){
 const s=store(),found=s.jobs.find(j=>j.capability==="firmware.esp_idf.flash"&&
  j.runnerId===runnerId&&j.parameters?.expected_mac===mac&&
  ["awaiting_approval","queued","running"].includes(j.status));
 if(!found)return null;
 const source=s.jobs.find(j=>j.id===found.parameters?.source_job_id);
 return {...publicJob(found),source_repository:source?.parameters?.repository||null,
  source_capability:source?.capability||null,
  source_revision:source?.parameters?.revision||null,
  source_run_id:source?.parameters?.run_id||null,
  source_artifact_id:source?.parameters?.artifact_id||null,source_artifact_digest:source?.parameters?.artifact_digest||null,source_run_attempt:source?.parameters?.run_attempt||null};
}
export function runnerHasActiveFabricWork(runner){return !!runner?.id&&store().jobs.some(job=>job.runnerId===runner.id&&job.status==="running");}
export function runnerHasExecutableFabricWork(runner){
 if(!runner?.id)return false;
 const supported=new Set(Array.isArray(runner.fabricCapabilities)?runner.fabricCapabilities:[]);
 return store().jobs.some(job=>job.runnerId===runner.id&&(
  job.status==="running"||
  (["queued","awaiting_approval"].includes(job.status)&&
   Array.isArray(job.steps)&&job.steps.length>0&&
   job.steps.every(step=>supported.has(step.capability)))
 ));
}
export function claimJob(runner,supported=null){
 const s=store();
 let expired=false;
 for(const j of s.jobs)if(j.runnerId===runner.id&&j.capability==="host.reboot"&&j.status==="queued"&&Date.now()-Date.parse(j.createdAt)>300000){j.status="cancelled";j.completedAt=new Date().toISOString();j.error="Reboot request expired before claim";expired=true;}
 if(expired)save(s);
 if(s.jobs.some(j=>j.runnerId===runner.id&&j.status==="running"))return {job:null};
 // Carry pre-upgrade approval-pending jobs forward when their runner polls.
 // These are already typed jobs submitted by an authenticated caller.
 for(const old of s.jobs)if(old.runnerId===runner.id&&old.status==="awaiting_approval"&&
   old.capability!=="firmware.esp_idf.flash")old.status="queued";
 const allowed=supported===null?null:new Set(supported);
 const j=s.jobs.find(x=>x.runnerId===runner.id&&x.status==="queued"&&
  (x.capability!=="host.reboot"||(allowed?.has("host.reboot")&&runner.managedHost&&!runner.decommission))&&
  (allowed===null||x.steps.every(step=>allowed.has(step.capability))));
 if(!j)return {job:null};
 j.status="running";j.startedAt=new Date().toISOString();
 j.steps=j.steps.map(x=>({...x,status:"pending"}));
 save(s);
 return {job:{id:j.id,capability:j.capability,parameters:j.parameters,steps:j.steps,
  version:j.version}};
}
// A monotonically sequenced snapshot plus optional bounded log delta. Retries
// are idempotent; the controller supplies timestamps, not the caller.
export function reportJobProgress(runner,args){
 const s=store(),j=s.jobs.find(x=>x.id===args.job_id);
 if(!j||j.runnerId!==runner.id||j.status!=="running")throw error(409,"No claimed job for runner");
 const allowed=new Set(["id","job_id","sequence","phase","step_index","completed","total","unit","rate","eta_seconds","log_delta","activity"]);
 if(Object.keys(args).some(k=>!allowed.has(k)))throw error(422,"Unknown telemetry field");
 if(!Number.isSafeInteger(args.sequence)||args.sequence<1)throw error(422,"Invalid telemetry sequence");
 const previous=j.telemetry;
 if(previous&&args.sequence<=previous.sequence)return {accepted:false,job:publicJob(j)};
 if(args.phase!==undefined&&args.phase!==null&&(!bounded(args.phase,128)||/[\x00-\x1f\x7f]/.test(args.phase)))throw error(422,"Invalid phase");
 if(args.step_index!==undefined&&(!Number.isInteger(args.step_index)||args.step_index<0||args.step_index>=j.steps.length))throw error(422,"Invalid step index");
 if(previous?.step_index!=null&&args.step_index!==undefined&&args.step_index<previous.step_index)throw error(422,"Step cannot move backward");
 for(const k of ["completed","total","rate","eta_seconds"]){
  const v=args[k];if(v!==undefined&&v!==null&&(!Number.isFinite(v)||v<0||v>Number.MAX_SAFE_INTEGER))throw error(422,"Invalid "+k);
 }
 if(args.unit!==undefined&&args.unit!==null&&(!bounded(args.unit,32)||!/^[a-zA-Z0-9_ /.-]+$/.test(args.unit)))throw error(422,"Invalid unit");
 if(args.log_delta!==undefined&&(typeof args.log_delta!=="string"||args.log_delta.length>4096))throw error(422,"Invalid log delta");
 if(args.activity!==undefined&&typeof args.activity!=="boolean")throw error(422,"Invalid activity flag");
 const now=new Date().toISOString(),phase=args.phase!==undefined?args.phase:previous?.phase??null;
 const step_index=args.step_index??previous?.step_index??null;
 const changed=phase!==(previous?.phase??null)||step_index!==(previous?.step_index??null);
 const next={phase,step_index};
 for(const k of ["completed","total","unit","rate","eta_seconds"])next[k]=args[k]!==undefined?args[k]:changed?null:previous?.[k]??null;
 if(next.total!==null&&(next.total<=0||(next.completed!==null&&next.completed>next.total)))throw error(422,"Invalid progress range");
 const activity=changed||!!args.log_delta||args.activity===true||next.completed!==(previous?.completed??null);
 j.telemetry={...next,sequence:args.sequence,heartbeatAt:now,activityAt:activity?now:previous?.activityAt??null};
 if(args.log_delta)j.logs=((j.logs||"")+args.log_delta).slice(-24000);
 if(step_index!==null)j.steps=j.steps.map((step,i)=>({...step,status:i<step_index?"completed":i===step_index?"running":"pending"}));
 save(s);return {accepted:true,job:publicJob(j)};
}
export function reportJob(runner,args){
 const s=store(),j=s.jobs.find(x=>x.id===args.job_id);
 // A lost ACK must not trigger another reboot or strand its persisted marker.
 if(j?.runnerId===runner.id&&j.capability==="host.reboot"&&((j.status==="failed"&&args.success===false)||(j.status==="completed"&&args.success===true&&validRebootProof(args.reboot_proof)&&j.rebootProof?.before===args.reboot_proof.before&&j.rebootProof?.after===args.reboot_proof.after)))return {job:publicJob(j)};
 if(!j||j.runnerId!==runner.id||j.status!=="running")throw error(409,"No claimed job for runner");
 if(typeof args.success!=="boolean")throw error(422,"success must be boolean");
 if(typeof args.logs!=="string"||args.logs.length>24000)throw error(422,"Logs exceed limit");
 const steps=Array.isArray(args.steps)?args.steps:[];
 if(steps.length!==j.steps.length||steps.some((step,i)=>step.capability!==j.steps[i].capability||
   !["completed","failed","skipped"].includes(step.status)))
  throw error(422,"Invalid job step results");
 if((args.success&&!steps.every(step=>step.status==="completed"))||
   (!args.success&&!steps.some(step=>step.status==="failed")))
  throw error(422,"Reported status and step outcomes disagree");
 if(j.capability==="host.reboot"&&args.success){
  if(!validRebootProof(args.reboot_proof))throw error(422,"Successful reboot requires different valid Linux boot IDs");
  j.rebootProof={before:args.reboot_proof.before,after:args.reboot_proof.after};
 }
 // Preserve live output when a terminal report contains no final log summary.
 j.logs=args.logs||j.logs||"";j.steps=steps.map((st,i)=>({index:i,capability:st.capability,status:st.status}));
 j.status=args.success?"completed":"failed";
 j.completedAt=new Date().toISOString();
 j.error=args.success?null:"Runner reported execution failure";
 save(s);
 return {job:publicJob(j)};
}
export function agentAsset(runner,args){
 const jobId=args.job_id,s=store(),j=s.jobs.find(x=>x.id===jobId);
 if(!j||j.runnerId!==runner.id||j.status!=="running")throw error(403,"Runner does not own this running job");
 if(args.action==="flash_preflight"){
  if(j.capability!=="firmware.esp_idf.flash"||
    args.port!==j.parameters?.port||args.expected_mac!==j.parameters?.expected_mac||
    args.security_job_id!==j.parameters?.security_job_id)
   throw error(403,"Flash preflight is not bound to the approved job");
  return verifyFlashEvidence({flashJob:j,jobs:s.jobs,assets:s.assets,
    readAsset:a=>readFileSync(assetFile(a.id))});
 }
 if(args.action==="source_get"){
  // Only the currently claimed, separately approved flash job can retrieve
  // firmware from its immutable, completed source build.
  if(j.capability!=="firmware.esp_idf.flash"||
     !/^[a-f0-9]{32}$/.test(args.source_job_id||"")||
     j.parameters?.source_job_id!==args.source_job_id)
   throw error(403,"Source asset access is not authorized for this job");
  const source=s.jobs.find(x=>x.id===args.source_job_id&&
   x.status==="completed"&&["firmware.esp_idf.smoke_build","firmware.esp_idf.import_build"].includes(x.capability));
  if(!source)throw error(403,"Approved firmware source build not available");
  const target=source.parameters?.target||"esp32s3";
  if(!["esp32s3","esp32p4"].includes(target))throw error(403,"Unsupported source target");
  const allowed=["firmware.bin","bootloader.bin","partitions.bin","firmware-manifest.json"].map(n=>target+"-"+n);
  if(!allowed.includes(args.name))throw error(403,"Firmware source filename not approved");
  const asset=s.assets.find(a=>a.jobId===source.id&&a.name===args.name&&a.complete);
  if(!asset||!source.assetIds.includes(asset.id))throw error(404,"Source artifact incomplete");
  return getAsset({asset_id:asset.id,offset:args.offset,length:args.length});
 }
 if(args.action==="begin"){
  const diagnostic=j.capability==="device.diagnostics.collect"&&args.name==="support.zip"&&args.mime==="application/zip";
  if(j.capability==="device.diagnostics.collect"&&!diagnostic)throw error(422,"Diagnostic collection accepts only support.zip");
  return beginAsset(args,{jobId,diagnostic});
 }
 const asset=s.assets.find(a=>a.id===args.asset_id&&a.jobId===jobId);
 if(!asset)throw error(403,"Asset not owned by running job");
 if(args.action==="chunk")return chunkAsset(args);
 if(args.action==="finish")return finishAsset(args);
 throw error(422,"Invalid runner asset action");
}
export function importReviewedFirmwareBuild({repository,revision,runId,runnerId,images,sourceSha256,artifactId=null,artifactDigest=null,runAttempt=null,workflowId=null,workflow=null,framework="arduino-esp32",frameworkVersion="3.2.0",target="esp32s3"}){
 if(! /^[\w.-]+\/[\w.-]+$/.test(repository||"")||
  !/^[a-f0-9]{40}$/.test(revision||"")||
  !Number.isSafeInteger(runId)||runId<1||
  !/^[a-f0-9]{64}$/.test(sourceSha256||""))
  throw error(422,"Verified GitHub Actions firmware provenance required");
 const provenance={artifact_id:artifactId,artifact_digest:artifactDigest,run_attempt:runAttempt,workflow_id:workflowId,workflow};
 if(artifactId!==null&&(!Number.isSafeInteger(artifactId)||artifactId<1||!/^sha256:[a-f0-9]{64}$/.test(artifactDigest||"")||!Number.isSafeInteger(runAttempt)||runAttempt<1||!Number.isSafeInteger(workflowId)||workflowId<1||!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflow||"")))throw error(422,"Incomplete GitHub archive provenance");
 if(!validRunnerId(runnerId))throw error(422,"Existing runner ID required");
 if(!["esp32s3","esp32p4"].includes(target))throw error(422,"Unsupported firmware target");
 const expected=["firmware","bootloader","partitions"].map(n=>target+"-"+n+".bin");
 if(Object.keys(images||{}).length!==3)throw error(422,"Exactly three firmware images required");
 for(const name of expected){
  const data=images[name];
  if(!Buffer.isBuffer(data)||data.length<1024||data.length>8*1024*1024)
   throw error(422,"Firmware image not within reviewed size bounds");
 }
 const s=store();
 const duplicate=s.jobs.find(j=>j.capability==="firmware.esp_idf.import_build"&&
   j.parameters?.repository===repository&&j.parameters?.run_id===runId&&j.runnerId===runnerId);
 if(duplicate){
  if(duplicate.parameters.revision!==revision||duplicate.status==="running"||Object.entries(provenance).some(([key,value])=>value!==null&&duplicate.parameters[key]!==undefined&&duplicate.parameters[key]!==value))
   throw error(409,"Conflicting or incomplete firmware source import");
  const names=new Set(s.assets.filter(a=>a.jobId===duplicate.id&&a.complete).map(a=>a.name));
  if(duplicate.status==="completed"&&Object.entries(provenance).every(([key,value])=>value===null||duplicate.parameters[key]===value)&&[...expected,target+"-firmware-manifest.json"].every(n=>names.has(n)))
   return {job:publicJob(duplicate),created:false};
  // Expired or failed imports can be reconstructed from verified GitHub artifacts.
  duplicate.parameters.expired_run_id=duplicate.parameters.run_id;
  delete duplicate.parameters.run_id;
 }
 const id=uid(),now=new Date().toISOString();
 const job={id,planId:null,capability:"firmware.esp_idf.import_build",
  version:"1.0.0",runnerId,parameters:{repository,revision,run_id:runId,target,...provenance},
  steps:[{index:0,capability:"firmware.esp_idf.import_build",status:"pending"}],
  status:"running",createdAt:now,startedAt:now,approvedAt:null,completedAt:null,
  logs:"",assetIds:[],error:null};
 s.jobs.push(job);save(s);
 const manifest={schema:1,job_id:id,framework,framework_version:frameworkVersion,
  target,source_sha256:sourceSha256,provenance:{repository,revision,run_id:runId,...provenance},
  files:expected.map(name=>({name,size:images[name].length,sha256:sha(images[name])}))};
 const payloads=[...expected.map(name=>({name,mime:"application/octet-stream",bytes:images[name]})),
  {name:target+"-firmware-manifest.json",mime:"application/json",
   bytes:Buffer.from(JSON.stringify(manifest))}];
 try{
  for(const entry of payloads){
   const a=beginAsset({size:entry.bytes.length,name:entry.name,mime:entry.mime},{jobId:id}).asset;
   for(let offset=0;offset<entry.bytes.length;offset+=MAX_CHUNK){
    const bytes=entry.bytes.subarray(offset,Math.min(offset+MAX_CHUNK,entry.bytes.length));
    chunkAsset({asset_id:a.id,offset,content_base64:bytes.toString("base64")});
   }
   finishAsset({asset_id:a.id,sha256:sha(entry.bytes)});
  }
  const updated=store(),finished=updated.jobs.find(j=>j.id===id);
  finished.status="completed";finished.completedAt=new Date().toISOString();
  finished.steps=[{index:0,capability:job.capability,status:"completed"}];
  finished.logs="GitHub Actions verified source "+repository+"@"+revision+" run "+runId+
   "; three immutable firmware images and SHA-256 manifest imported";
  save(updated);
  return {job:publicJob(finished),created:true};
 }catch(e){
  const updated=store(),failed=updated.jobs.find(j=>j.id===id);
  if(failed){failed.status="failed";failed.completedAt=new Date().toISOString();
   failed.error="Authenticated firmware artifact import failed";save(updated);}
  throw e;
 }
}
export function fabricStats(){
 const s=store();return {capabilities:CAPS.length,jobs:s.jobs.length,assets:s.assets.length};
}
