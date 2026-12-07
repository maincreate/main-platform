import {releases,classifyBuilder} from "./marketplace_planning.mjs";

export const TOOLKIT_HEALTH_INTERVAL_MS=8*60*60*1000;
export const TOOLKIT_HEARTBEAT_MAX_AGE_MS=120000;

// Lifecycle events invalidate readiness immediately; periodic checks renew it.
export function toolkitHealthCheckDue(lastVerifiedAt,now=Date.now()){
 const verified=Date.parse(lastVerifiedAt);
 return !Number.isFinite(verified)||verified>now||now-verified>=TOOLKIT_HEALTH_INTERVAL_MS;
}

export function toolkitBuildLabel(family,version){
 const release=releases().find(r=>r.family===family&&r.version===version);
 if(!release||!release.operations?.build?.capabilityId||!release.compatibility?.build?.some(v=>v.status==="supported"))
  throw new Error("Unsupported toolkit build release");
 if(!/^[a-z0-9-]+$/.test(family)||!/^\d+\.\d+\.\d+$/.test(version))
  throw new Error("Invalid versioned build label");
 return "toolkit-"+family+"-"+version.replaceAll(".","-");
}

// Host package inventory is installation evidence, NOT runner build evidence.
// Initial reference build and subsequent runtime health checks must execute
// under the runner identity. Lifecycle changes must invalidate prior proof.
export function desiredToolkitLabels(host,now=Date.now()){
 if(!host?.managedHost||host.decommission||host.upgrade?.phase==="installing"||!host.githubRunnerName||
  !Number.isFinite(Date.parse(host.lastSeen))||now-Date.parse(host.lastSeen)>TOOLKIT_HEARTBEAT_MAX_AGE_MS||Date.parse(host.lastSeen)>now)return [];
 const result=new Set();
 for(const proof of host.toolkitBuildReadiness||[]){
  if(proof?.state!=="ready"||proof.runnerIdentity!=="maincreate-runner"||
   proof.hostVersion!==host.hostVersion||toolkitHealthCheckDue(proof.verifiedAt,now))continue;
  const release=releases().find(r=>r.family===proof.family&&r.version===proof.version);
  if(!release||!classifyBuilder(host,release,"build").compatible)continue;
  try{result.add(toolkitBuildLabel(proof.family,proof.version));}catch{}
 }
 return [...result].sort();
}

export function toolkitLabelDelta(current,desired){
 const managed=/^toolkit-[a-z0-9-]+-\d+-\d+-\d+$/;
 const have=new Set(current),want=new Set(desired);
 return {add:[...want].filter(x=>managed.test(x)&&!have.has(x)).sort(),
  remove:[...have].filter(x=>managed.test(x)&&!want.has(x)).sort()};
}

export async function reconcileToolkitLabels({organization,token,hosts,fetchImpl=fetch}){
 const base="https://api.github.com/orgs/"+encodeURIComponent(organization)+"/actions/runners";
 const headers={authorization:"Bearer "+token,accept:"application/vnd.github+json","x-github-api-version":"2022-11-28","user-agent":"Main{Create}"};
 async function request(url,options={}){
  const response=await fetchImpl(url,{...options,headers:{...headers,...options.headers},signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error("GitHub runner label reconciliation HTTP "+response.status);
  return response.json();
 }
 const registered=[];
 for(let page=1;page<=20;page++){
  const data=await request(base+"?per_page=100&page="+page);
  if(!Array.isArray(data.runners))throw Error("Invalid runner inventory");
  registered.push(...data.runners);
  if(data.runners.length<100)break;
 }
 const updates=[];
 for(const host of hosts){
  if(!host.managedHost||!host.githubRunnerName||!Array.isArray(host.toolkitBuildReadiness))continue;
  const matches=registered.filter(r=>r.name===host.githubRunnerName);
  if(matches.length!==1||!Number.isSafeInteger(matches[0].id))continue;
  const runner=matches[0],endpoint=base+"/"+runner.id+"/labels";
  const labels=(runner.labels||[]).map(l=>l.name);
  const desired=desiredToolkitLabels(host);
  const delta=toolkitLabelDelta(labels,desired);
  for(const label of delta.remove)await request(endpoint+"/"+encodeURIComponent(label),{method:"DELETE"});
  if(delta.add.length&&runner.status==="online")await request(endpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({labels:delta.add})});
  const confirmed=await request(endpoint);
  if(!Array.isArray(confirmed.labels))throw Error("GitHub did not confirm toolkit labels");
  updates.push({id:host.id,name:host.githubRunnerName,labels:confirmed.labels.map(l=>l.name),at:new Date().toISOString()});
 }
 return updates;
}
