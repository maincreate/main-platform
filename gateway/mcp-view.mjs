// MCP presentation only. Controller state, validation, and internal workflows remain unchanged.
const pick=(value,keys)=>Object.fromEntries(keys.filter(k=>Object.hasOwn(value,k)).map(k=>[k,value[k]]));
const short=(value,max)=>typeof value==="string"&&value.length>max?value.slice(0,max-1)+"…":value;
const tail=(value,max)=>typeof value==="string"?value.slice(-max):value;
const boundedInt=(value,fallback,min,max)=>{
 if(value===undefined)return fallback;
 if(!Number.isSafeInteger(value)||value<min||value>max)throw new Error("Invalid pagination or log range");
 return value;
};
const compactJobList=j=>({...pick(j,["id","capability","runner_id","status","created_at","completed_at","source"]),...(j.error?{error:short(j.error,160)}:{})});
function compactJob(j){
 const {logs,...rest}=j;
 const log=typeof logs==="string"?logs:"";
 return {...rest,...(typeof rest.error==="string"?{error:short(rest.error,400)}:{}),
  ...(j.status==="failed"&&log?{logs:tail(log,1000)}:{}),
  log_chars:log.length,logs_omitted:log.length>(j.status==="failed"?1000:0)};
}
const compact={
 capabilities:x=>pick(x,["id","version","state","kind","risk","platforms"]),
 toolkits:x=>pick(x,["id","displayName","state","category"]),
 runners:x=>({...pick(x,["id","name","os","arch","online","fabric_ready"]),host_service:pick(x.host_service||{},["installed_version","version_status"])}),
 devices:x=>pick(x,["id","runnerId","runnerName","product","port","identityConfidence","lifecycle","label"]),
 jobs:compactJobList,
 assets:x=>pick(x,["id","name","mime","size","complete","job_id"])
};
const isList=(name,args)=>name==="maincreate_discover"||(name==="maincreate_jobs"||name==="maincreate_assets")&&(args.action??"list")==="list";
export function validateMcpView(name,args){
 if(!["maincreate_discover","maincreate_inspect","maincreate_jobs","maincreate_assets"].includes(name))return;
 if(args.detail!==undefined&&!["compact","full"].includes(args.detail))throw new Error("Invalid detail");
 if(args.limit!==undefined)boundedInt(args.limit,5,1,50);
 if(args.offset!==undefined&&isList(name,args))boundedInt(args.offset,0,0,100000);
 if(args.log_offset!==undefined)boundedInt(args.log_offset,0,0,100000000);
 if(args.log_limit!==undefined)boundedInt(args.log_limit,1200,1,8000);
}
export function mcpView(name,args,result){
 const full=args.detail==="full";
 if(isList(name,args)){
  // Explicit full view with no pagination retains legacy shape and text serialization.
  if(full&&args.limit===undefined&&args.offset===undefined)return result;
  const output={...result},pagination={};
  for(const [key,map] of Object.entries(compact)){
   if(!Array.isArray(result[key]))continue;
   let values=result[key];
   if(key==="assets")values=[...values].reverse();
   if(args.query&&(key==="jobs"||key==="assets")){
    const query=args.query.toLowerCase();
    values=values.filter(x=>[x.id,x.name,x.capability,x.status,x.job_id,x.source?.repository].some(v=>typeof v==="string"&&v.toLowerCase().includes(query)));
   }
   const limit=boundedInt(args.limit,key==="capabilities"&&args.resource!=="all"&&args.resource!==undefined?20:5,1,50);
   const offset=boundedInt(args.offset,0,0,100000);
   output[key]=values.slice(offset,offset+limit).map(x=>full?x:map(x));
   pagination[key]={available:values.length,offset,limit,next_offset:offset+limit<values.length?offset+limit:null};
  }
  if(Object.keys(pagination).length)output.pagination=pagination;
  return output;
 }
 if(!full&&name==="maincreate_jobs"&&(args.action??"list")==="get"&&result.job)return {...result,job:compactJob(result.job)};
 if(!full&&name==="maincreate_inspect"&&args.resource==="job")return compactJob(result);
 if(name==="maincreate_jobs"&&args.action==="logs"&&(!full||args.log_offset!==undefined||args.log_limit!==undefined)){
  const log=typeof result.logs==="string"?result.logs:"";
  const limit=boundedInt(args.log_limit,1200,1,8000);
  const offset=Math.min(boundedInt(args.log_offset,Math.max(0,log.length-limit),0,100000000),log.length);
  const end=Math.min(offset+limit,log.length);
  return {...result,logs:log.slice(offset,end),log_chars:log.length,log_offset:offset,next_log_offset:end<log.length?end:null,logs_omitted:offset>0||end<log.length};
 }
 return result;
}
export function mcpResult(name,args,result){
 const view=mcpView(name,args,result);
 // Keep MCP text fallback useful without duplicating large compact lists.
 // Full is the backwards-compatible JSON text + structured representation.
 const summary=args.detail!=="full"&&isList(name,args)&&view.pagination;
 const content=summary?Object.entries(view.pagination).map(([key,p])=>key+": "+view[key].length+" of "+p.available+" available"+(p.next_offset!==null?"; next offset "+p.next_offset:"")).join("\n")+"\nEntries and IDs are in structuredContent. Use detail=full for JSON text fallback; inspect an ID for details.":JSON.stringify(view);
 return {content:[{type:"text",text:content}],structuredContent:view,isError:false};
}
