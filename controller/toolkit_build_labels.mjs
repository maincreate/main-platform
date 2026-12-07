import {releases,classifyBuilder} from "./marketplace_planning.mjs";

export function toolkitBuildLabel(family,version){
 const release=releases().find(r=>r.family===family&&r.version===version);
 if(!release||!release.operations?.build?.capabilityId||!release.compatibility?.build?.some(v=>v.status==="supported"))
  throw new Error("Unsupported toolkit build release");
 if(!/^[a-z0-9-]+$/.test(family)||!/^\d+\.\d+\.\d+$/.test(version))
  throw new Error("Invalid versioned build label");
 return "toolkit-"+family+"-"+version.replaceAll(".","-");
}

// Host package inventory is installation evidence, NOT runner build evidence.
// Only a fresh successful reference build under the runner identity qualifies.
export function desiredToolkitLabels(host,now=Date.now()){
 if(!host?.managedHost||host.decommission||host.upgrade?.phase==="installing"||!host.githubRunnerName||
  !Number.isFinite(Date.parse(host.lastSeen))||now-Date.parse(host.lastSeen)>120000)return [];
 const result=new Set();
 for(const proof of host.toolkitBuildReadiness||[]){
  if(proof?.state!=="ready"||proof.runnerIdentity!=="maincreate-runner"||
   proof.hostVersion!==host.hostVersion||!Number.isFinite(Date.parse(proof.verifiedAt))||
   now-Date.parse(proof.verifiedAt)>600000||Date.parse(proof.verifiedAt)>now)continue;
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
