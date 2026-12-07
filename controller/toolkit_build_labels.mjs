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
