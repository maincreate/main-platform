import {createServer} from "node:http";
import {createHash,timingSafeEqual} from "node:crypto";
import {mcpResult,validateMcpView} from "./mcp-view.mjs";

const host=process.env.HOST||"0.0.0.0",port=Number(process.env.PORT||"3001");
const controller=process.env.MAIN_CONTROLLER_URL||"http://portal:3000";
const serviceToken=process.env.MAIN_SERVICE_TOKEN||"",bearer=process.env.MAIN_MCP_TOKEN||"";
// Only the bundled loopback gateway uses this dedicated internal header. The normal
// standalone MCP gateway retains its bearer authorization unchanged.
const privateBridgeToken=process.env.MAIN_PRIVATE_MCP_TOKEN||"";
const allowedOrigins=(process.env.MAIN_MCP_ALLOWED_ORIGINS||"").split(",").map(s=>s.trim()).filter(Boolean);
const version="2025-11-25";
if(!Number.isInteger(port)||port<1||port>65535)throw new Error("Bad PORT");
function equal(a,b){const x=createHash("sha256").update(a).digest(),y=createHash("sha256").update(b).digest();return timingSafeEqual(x,y);}
function send(res,status,body,headers={}){res.writeHead(status,{"cache-control":"no-store","x-content-type-options":"nosniff","content-type":"application/json; charset=utf-8",...headers});res.end(body===null?"":JSON.stringify(body));}
const error=(id,code,message)=>({jsonrpc:"2.0",id,error:{code,message}});
const ok=(id,result)=>({jsonrpc:"2.0",id,result});
const object=(properties={},required=[])=>({type:"object",properties,required,additionalProperties:false});
const textField={type:"string"},idField={type:"string",description:"Server-issued identifier"};
const detailField={type:"string",enum:["compact","full"],description:"Compact by default; full returns legacy details and JSON text."};
const listFields={detail:detailField,limit:{type:"integer",minimum:1,maximum:50},offset:{type:"integer",minimum:0,maximum:100000,description:"Next offset from pagination for the selected resource."}};
const tools=[
 {name:"maincreate_refresh_toolkit_labels",title:"Refresh toolkit labels",description:"Force an immediate toolkit health check and GitHub label reconciliation for one online builder or all online builders. Does not install toolkits or bypass validation.",annotations:{readOnlyHint:false,destructiveHint:false},inputSchema:object({runner_id:idField})},
 {name:"maincreate_discover",title:"Discover Main{Create} resources",description:"Discover compact paginated resources. Prefer specific resource and query; inspect IDs for full schemas. Read only.",
  annotations:{readOnlyHint:true},inputSchema:object({resource:{type:"string",enum:["all","capabilities","toolkits","runners","devices","workspace","jobs","assets"]},query:textField,...listFields})},
 {name:"maincreate_inspect",title:"Inspect one resource",description:"Read the input schema and supported platforms of a capability, an enrolled runner or an existing job. Read only.",
  annotations:{readOnlyHint:true},inputSchema:object({resource:{type:"string",enum:["capability","toolkit","runner","device","job"]},id:idField,detail:detailField},["id"])},
 {name:"maincreate_plan",title:"Plan a validated capability",description:"Validate parameters for a pinned capability or composed workflow against a specific runner. Produces an immutable expiring plan; no execution.",
  annotations:{readOnlyHint:false,destructiveHint:false},inputSchema:object({capability:textField,runner_id:idField,parameters:{type:"object",description:"Capability-specific parameters from maincreate_inspect; no arbitrary shell command."}},["capability","runner_id"])},
 {name:"maincreate_execute",title:"Request approved execution",description:"Submit a previously validated plan as an approval-pending job. Never executes without signed-in portal approval and operator-enabled runner.",
  annotations:{readOnlyHint:false,destructiveHint:false},inputSchema:object({plan_id:idField},["plan_id"])},
 {name:"maincreate_jobs",title:"Track or cancel jobs",description:"List compact paginated jobs, get status/progress, or read bounded logs (tail by default; log_offset for paging). Full detail is available. Cancel only unclaimed jobs.",
  annotations:{readOnlyHint:false,destructiveHint:false},inputSchema:object({action:{type:"string",enum:["list","get","logs","cancel"]},job_id:idField,...listFields,log_offset:{type:"integer",minimum:0,maximum:100000000},log_limit:{type:"integer",minimum:1,maximum:8000}})},
 {name:"maincreate_github_repository_request",title:"Create a GitHub organization repository",
  description:"Create a repository immediately in the authenticated Main{Create} GitHub organization. Uses its private/public default unless overridden. No separate Main{Create} administrator approval; the caller must be authorized. Repository deletion is not supported.",
  annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false},
  inputSchema:object({name:{type:"string",description:"Repository name, 1–100 characters"},
    description:{type:"string",description:"Optional repository description"},
    visibility:{type:"string",enum:["private","public"],description:"Optional override of organization default"},
    organization:{type:"string",description:"Optional organization identity; must match connected organization"}},["name"])},
 {name:"maincreate_deploy_firmware",title:"Build and flash a connected device",
  description:"Deploy a successful firmware build from an authorized repository to a compatible connected device. Verifies artifact hashes and hardware security; no backup required.",
  annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:true},
  inputSchema:object({repository:{type:"string",pattern:"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"},
    device_id:{type:"string",description:"Optional discovered device ID; omit when exactly one device connected"},
    run_id:{type:"integer",description:"Optional successful main-branch GitHub Actions run ID; defaults to latest successful run"}},["repository"])},
 {name:"maincreate_camera_live",title:"Observe active camera preview",description:"Return 1–4 fresh frames from an already active live preview as a JPEG/contact sheet with timestamps. Does not start or change the camera. If observation is still processing, returns a job ID for retrieval.",
  annotations:{readOnlyHint:true},inputSchema:object({runner_id:idField,camera_id:{type:"string",pattern:"^(?:depthai:[A-Za-z0-9]{1,64}|uvc:video[0-9]{1,5})$"},frame_count:{type:"integer",minimum:1,maximum:4,default:4}},["runner_id","camera_id"])},
 {name:"maincreate_camera_record",title:"Record and inspect firmware boot",description:"Arm a timestamped camera recording before flashing, then read chronological frame pages after the flash. Recording continues independently of the flash job. Use action arm/read/stop. Read with frame_count 0 for metadata and flash event indexes, 1 for original JPEG, 2–4 for contact sheet.",
  annotations:{readOnlyHint:false,destructiveHint:false},inputSchema:object({action:{type:"string",enum:["arm","read","stop"]},runner_id:idField,camera_id:textField,recording_id:idField,duration_seconds:{type:"integer",minimum:10,maximum:240,default:120},sample_fps:{type:"integer",minimum:1,maximum:30,default:10},capture_fps:{type:"integer",enum:[5,10,15,20,25,30],description:"Optional: persist camera capture target before arming"},start_index:{type:"integer",minimum:0,maximum:100000,default:0},stride:{type:"integer",minimum:1,maximum:1000,default:1},frame_count:{type:"integer",minimum:0,maximum:4,default:4}},["action","runner_id"])},
 {name:"maincreate_assets",title:"Transfer bounded assets",description:"List, upload in ordered base64 chunks, finish with optional sha256 verification or read artifacts in chunks. Files are isolated in Main{Create} storage; no filesystem paths.",
  annotations:{readOnlyHint:false,destructiveHint:false},inputSchema:object({action:{type:"string",enum:["list","begin","chunk","finish","get","view_image"]},job_id:idField,
   asset_id:idField,name:textField,size:{type:"integer"},mime:textField,offset:{type:"integer"},
   length:{type:"integer"},content_base64:textField,sha256:textField,detail:detailField,limit:listFields.limit})}
];
async function get(path,opts={}){
 const u=new URL(path,controller);
 if(u.origin!==new URL(controller).origin)throw new Error("Invalid controller URL");
 const r=await fetch(u,{...opts,signal:opts.signal||AbortSignal.timeout(15000)});
 const data=await r.json().catch(()=>({error:"Invalid controller response"}));
 if(!r.ok)throw new Error(data.error||"Controller returned HTTP "+r.status);
 return data;
}
async function legacy(name,args){
 const headers={authorization:"Bearer "+serviceToken};
 if(name==="maincreate_status")return get("/api/internal/status",{headers});
 if(name==="maincreate_list_runners"){
  const s=await get("/api/internal/status",{headers});
  return {runners:s.runners||[],jobExecution:s.executionEnabled?"operator-enabled":"disabled"};
 }
 if(name==="maincreate_framework_catalog")return get("/api/v1/catalog");
 if(name==="maincreate_plan_install"){
  if(!["framework","os","arch"].every(k=>typeof args?.[k]==="string"))throw new Error("framework, os, arch required");
  return get("/api/v1/plans",{method:"POST",headers:{"content-type":"application/json"},
   body:JSON.stringify({framework:args.framework,os:args.os,arch:args.arch})});
 }
 throw new Error("Unknown tool");
}
async function viewCameraImage(args){
 if(typeof args.asset_id!=="string"||!/^[a-f0-9]{32}$/.test(args.asset_id))throw new Error("Valid image asset ID required");
 const read=(offset)=>get("/api/internal/fabric",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+serviceToken},body:JSON.stringify({tool:"maincreate_assets",arguments:{action:"get",asset_id:args.asset_id,offset}})});
 const first=await read(0), a=first.asset;
 if(!a||a.mime!=="image/jpeg"||!a.complete||a.size<4||a.size>4*1024*1024)throw new Error("Expected a completed bounded JPEG");
 const chunks=[];let part=first,offset=0;
 for(let i=0;i<100;i++){
  const bytes=Buffer.from(part.content_base64,"base64");
  if(part.asset?.id!==a.id||part.offset!==offset||bytes.length<1||part.next_offset!==offset+bytes.length||part.next_offset>a.size)throw new Error("Invalid image chunk");
  chunks.push(bytes);offset=part.next_offset;
  if(offset===a.size)break;
  part=await read(offset);
 }
 const data=Buffer.concat(chunks);
 if(data.length!==a.size||createHash("sha256").update(data).digest("hex")!==a.sha256||data[0]!==255||data[1]!==216||data[data.length-2]!==255||data[data.length-1]!==217)throw new Error("Image verification failed");
 return {asset:a,image:data.toString("base64")};
}
async function observeLiveCamera(args){
 const count=args.frame_count??4;
 if(typeof args.runner_id!=="string"||!/^[a-f0-9]{24,32}$/.test(args.runner_id)||typeof args.camera_id!=="string"||!/^(?:depthai:[A-Za-z0-9]{1,64}|uvc:video[0-9]{1,5})$/.test(args.camera_id)||!Number.isInteger(count)||count<1||count>4)throw new Error("Invalid live observation parameters");
 const start=Date.now();
 const plan=await call("maincreate_plan",{capability:"camera.live_sample",runner_id:args.runner_id,parameters:{camera_id:args.camera_id,frame_count:String(count)}});
 const submitted=await call("maincreate_execute",{plan_id:plan.plan_id});
 const jobID=submitted.job?.id;if(!jobID)throw new Error("Live observation job was not created");
 while(Date.now()-start<20000){
  const {job}=await call("maincreate_jobs",{action:"get",job_id:jobID});
  if(job.status==="completed"){
   const {assets}=await call("maincreate_assets",{action:"list",job_id:jobID});
   const a=assets.find(x=>x.name==="live-sample.jpg"),m=assets.find(x=>x.name==="live-sample.json");
   if(!a||!m)throw new Error("Live observation assets unavailable");
   const report=await call("maincreate_assets",{action:"get",asset_id:m.id,offset:0});
   const metadata=JSON.parse(Buffer.from(report.content_base64,"base64").toString("utf8"));
   return {...await viewCameraImage({asset_id:a.id}),metadata,job_id:jobID,status:"completed"};
  }
  if(["failed","cancelled","awaiting_approval"].includes(job.status))throw new Error(job.logs||job.error||job.status);
  await new Promise(resolve=>setTimeout(resolve,500));
 }
 return {status:"pending",job_id:jobID,note:"Retrieve the completed live-sample.jpg through maincreate_assets and view_image. This tool does not watch continuously."};
}
async function cameraRecord(args){
 if(typeof args.runner_id!=="string"||!/^[a-f0-9]{24,32}$/.test(args.runner_id)||!["arm","read","stop"].includes(args.action))throw new Error("Invalid recording request");
 let p;
 if(args.action==="arm"){
  p={camera_id:args.camera_id,duration_seconds:String(args.duration_seconds??120),sample_fps:String(args.sample_fps??10),...(args.capture_fps!==undefined?{capture_fps:String(args.capture_fps)}:{})};
 }else if(args.action==="read"){
  p={recording_id:args.recording_id,start_index:String(args.start_index??0),stride:String(args.stride??1),frame_count:String(args.frame_count??4)};
 }else{p={recording_id:args.recording_id}}
 const start=Date.now();
 const plan=await call("maincreate_plan",{capability:"camera.record."+args.action,runner_id:args.runner_id,parameters:p});
 const submitted=await call("maincreate_execute",{plan_id:plan.plan_id});const jobID=submitted.job?.id;if(!jobID)throw new Error("Recording job not created");
 while(Date.now()-start<20000){
  const {job}=await call("maincreate_jobs",{action:"get",job_id:jobID});
  if(job.status==="completed"){
   const {assets}=await call("maincreate_assets",{action:"list",job_id:jobID});
   const a=assets.find(x=>x.name==="recording-frames.jpg"),m=assets.find(x=>x.name==="recording.json");
   let metadata=null;if(m){const r=await call("maincreate_assets",{action:"get",asset_id:m.id,offset:0});metadata=JSON.parse(Buffer.from(r.content_base64,"base64").toString("utf8"))}
   return {status:"completed",job_id:jobID,recording_id:args.action==="arm"?jobID:args.recording_id,metadata,logs:job.logs,...(a?await viewCameraImage({asset_id:a.id}):{})};
  }
  if(["failed","cancelled","awaiting_approval"].includes(job.status))throw new Error(job.logs||job.error||job.status);
  await new Promise(resolve=>setTimeout(resolve,500));
 }
 return {status:"pending",job_id:jobID,recording_id:args.action==="arm"?jobID:args.recording_id,note:"Poll the job before starting firmware flash or reading assets. Pending does not mean armed."};
}
async function call(name,args){
 if(name==="maincreate_refresh_toolkit_labels")return get("/api/internal/builders/toolkit-refresh",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+serviceToken},body:JSON.stringify(args)});
 if(name==="maincreate_deploy_firmware"){
  return get("/api/internal/deploy/firmware",{method:"POST",
   headers:{"content-type":"application/json",authorization:"Bearer "+serviceToken},
   body:JSON.stringify(args),signal:AbortSignal.timeout(90000)});
 }
 if(name==="maincreate_github_repository_request"){
   return get("/api/internal/github/repository/request",{method:"POST",
     headers:{"content-type":"application/json",authorization:"Bearer "+serviceToken},
     body:JSON.stringify(args)});
 }
 if(tools.some(t=>t.name===name)){
  return get("/api/internal/fabric",{method:"POST",
   headers:{"content-type":"application/json",authorization:"Bearer "+serviceToken},
   body:JSON.stringify({tool:name,arguments:args})});
 }
 // Compatibility for users who saved the original 4 tool names; not advertised.
 return legacy(name,args);
}
const legacyNames=["maincreate_status","maincreate_list_runners",
 "maincreate_framework_catalog","maincreate_plan_install"];
async function processMessage(message){
 if(!message||message.jsonrpc!=="2.0"||typeof message.method!=="string")
  return error(message?.id??null,-32600,"Invalid JSON-RPC request");
 if(!("id" in message))return null;
 const id=message.id;
 switch(message.method){
  case "initialize":return ok(id,{protocolVersion:version,
   capabilities:{tools:{listChanged:false}},serverInfo:{name:"maincreate",version:"0.2.0"}});
  case "ping":return ok(id,{});
  case "tools/list":return ok(id,{tools});
  case "tools/call":{
   const name=message.params?.name;
   if(!tools.some(t=>t.name===name)&&!legacyNames.includes(name))
    return error(id,-32602,"Unknown tool");
   try{
    const args=message.params?.arguments||{};
    validateMcpView(name,args);
    if(name==="maincreate_camera_record"){
     const result=await cameraRecord(args);const {image,...metadata}=result;
     return ok(id,{content:[{type:"text",text:JSON.stringify(metadata)},...(image?[{type:"image",mimeType:"image/jpeg",data:image}]:[])],structuredContent:metadata,isError:false});
    }
    if(name==="maincreate_camera_live"){
     const result=await observeLiveCamera(args);
     const {image,...metadata}=result;
     return ok(id,{content:[{type:"text",text:JSON.stringify(metadata)},...(image?[{type:"image",mimeType:"image/jpeg",data:image}]:[])],structuredContent:metadata,isError:false});
    }
    if(name==="maincreate_assets"&&args.action==="view_image"){
     const result=await viewCameraImage(args);
     return ok(id,{content:[{type:"text",text:JSON.stringify(result.asset)},{type:"image",mimeType:"image/jpeg",data:result.image}],structuredContent:{asset:result.asset},isError:false});
    }
    const result=await call(name,args);
    return ok(id,mcpResult(name,args,result));
   }catch(e){
    return ok(id,{content:[{type:"text",text:"Request rejected: "+e.message}],isError:true});
   }
  }
  default:return error(id,-32601,"Method not found");
 }
}
createServer(async(req,res)=>{
 try{
  const pathname=new URL(req.url||"/","http://localhost").pathname;
  if(pathname==="/healthz"&&req.method==="GET")return send(res,200,{ok:true,authConfigured:bearer.length>=32||privateBridgeToken.length>=32,tools:tools.length});
  if(pathname!=="/mcp")return send(res,404,{error:"Not found"});
  if(!["POST","GET"].includes(req.method))return send(res,405,{error:"Method not allowed"},{allow:"POST, GET"});
  if(req.method==="GET")return send(res,405,{error:"SSE GET unsupported"},{allow:"POST"});
  const origin=req.headers.origin;
  if(origin&&!allowedOrigins.includes(origin))return send(res,403,{error:"Origin rejected"});
  if((bearer.length<32&&privateBridgeToken.length<32)||serviceToken.length<32)
   return send(res,503,{error:"MCP gateway not configured"});
  // Bundled tunnel uses an ephemeral private header; independent MetaMCP uses
  // the configured bearer. Either path works without enabling the other.
  const authorized=(privateBridgeToken.length>=32&&
    equal(req.headers["x-maincreate-private-token"]||"",privateBridgeToken))||
    (bearer.length>=32&&equal(req.headers.authorization||"","Bearer "+bearer));
  if(!authorized)return send(res,401,{error:"Unauthorized"},
   {"www-authenticate":'Bearer realm="maincreate-mcp"'});
  const accept=req.headers.accept||"";
  if(!accept.includes("application/json")||!accept.includes("text/event-stream"))
   return send(res,406,{error:"Accept must include application/json and text/event-stream"});
  if(!(req.headers["content-type"]||"").startsWith("application/json"))
   return send(res,415,{error:"JSON body required"});
  let raw="",length=0;
  for await(const chunk of req){
   length+=chunk.length;if(length>85000)return send(res,413,{error:"Request too large"});
   raw+=chunk;
  }
  let message;try{message=JSON.parse(raw);}catch{return send(res,400,error(null,-32700,"Invalid JSON"));}
  if(Array.isArray(message))return send(res,400,error(null,-32600,"Batch requests unsupported"));
  const result=await processMessage(message);
  if(result===null){res.writeHead(202,{"cache-control":"no-store"});return res.end();}
  return send(res,200,result);
 }catch(e){console.error("MCP error:",e.message);return send(res,500,{error:"Internal error"});}
}).listen(port,host,()=>console.log("Main{Create} MCP listening on "+host+":"+port));
