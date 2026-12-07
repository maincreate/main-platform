import {RELEASE} from './release.mjs';
import {reconcileStorage} from './storage.mjs';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {discoverHosts,hostFingerprint,pairOverSsh,validHost} from './hosts.mjs';
import {queueRunnerProvisioning,actionStatus} from './runner_provisioning.mjs';

const builderFresh = r => !!(r.lastSeen&&Date.now()-Date.parse(r.lastSeen)<120000);
function actionLeaseActive(action,now=Date.now()){
 return ['queued','claimed'].includes(action.status)&&
  Number.isFinite(Date.parse(action.expiresAt))&&Date.parse(action.expiresAt)>now;
}
function expireStaleHostActions(s,id,now=Date.now()){
 let changed=false;
 for(const action of s.hostActions||[]){
  if(action.runnerId!==id||!['queued','claimed'].includes(action.status))continue;
  if(actionLeaseActive(action,now))continue;
  action.status='expired';action.completedAt=new Date(now).toISOString();
  action.message='Action expired without completion acknowledgement';
  delete action.secret;changed=true;
 }
 return changed;
}

// Active work must have a live action lease. Persisted phases alone are not evidence.
export const HOST_RELEASE = RELEASE.host.version;
const parseHostVersion = value => /^\d+\.\d+\.\d+$/.test(value || '') ? value.split('.').map(Number) : null;
const compareHostVersions = (a, b) => a[0]-b[0] || a[1]-b[1] || a[2]-b[2];
export function supportsRemoteHostUpgrade(version) {
 const installed = parseHostVersion(version);
 return installed !== null && compareHostVersions(installed, [0, 7, 0]) >= 0;
}

// Development workspaces keep managed agents current without an extra approval click.
// Failed or in-flight upgrades are never automatically retried; checksum and host
// rollback protections remain enforced by the installed Host Service.
export function pendingHostUpgrade(s,runnerId,now=Date.now()){
 return !!(s.hostActions||[]).some(a=>a.runnerId===runnerId&&a.type==='host.upgrade'&&
  ['queued','claimed'].includes(a.status)&&Number.isFinite(Date.parse(a.expiresAt))&&
  Date.parse(a.expiresAt)>now);
}
export function queueManagedHostUpgrade(s,host,rnd,{now=Date.now(),binaryHash=null,fabricBusy=false}={}){
 if(fabricBusy)return null; // Never interrupt a claimed or executable queued Fabric job.
 if(!host||host.os!=='linux'||!['arm64','x64'].includes(host.arch)||host.decommission||
    !supportsRemoteHostUpgrade(host.hostVersion))return null;
 const current=parseHostVersion(host.hostVersion),target=parseHostVersion(HOST_RELEASE);
 if(!current||!target||compareHostVersions(current,target)>=0)return null;
 if(host.upgrade?.targetVersion===HOST_RELEASE&&host.upgrade.phase!=='completed')return null;
 if((s.hostActions||[]).some(a=>a.runnerId===host.id&&actionLeaseActive(a,now)))return null;
 const binaryName=host.arch==='x64'?'maincreate-host-linux-amd64':'maincreate-host-linux-arm64';
 const hash=binaryHash||createHash('sha256').update(
  readFileSync(new URL('../downloads/'+binaryName,import.meta.url))).digest('hex');
 if(!/^[a-f0-9]{64}$/.test(hash))throw Error('Host upgrade checksum unavailable');
 const action={id:rnd(),runnerId:host.id,runnerName:host.name,type:'host.upgrade',
  targetVersion:HOST_RELEASE,sha256:hash,status:'queued',createdAt:new Date(now).toISOString(),
  expiresAt:new Date(now+10*60*1000).toISOString()};
 s.hostActions=[...(s.hostActions||[]).slice(-99),action];
 host.upgrade={phase:'queued',targetVersion:HOST_RELEASE,actionId:action.id,startedAt:action.createdAt};
 return action;
}

export function removalActivity(host,actions=[],now=Date.now()){
 const d=host?.decommission;
 if(!d)return null;
 if(d.phase==='failed')return {stalled:false,active:false,reason:d.error||'Removal failed'};
 const relevant=actions.filter(a=>a.runnerId===host.id&&
  ['github-runner.stop','host.cleanup'].includes(a.type)).at(-1);
 const active=!!relevant&&actionLeaseActive(relevant,now);
 // Unregistration is controller-side work after stop completes, not another host action.
 const recentControllerStep=['unregistering','unregistered','controller'].includes(d.phase)&&
  relevant?.status==='completed'&&Number.isFinite(Date.parse(relevant.completedAt))&&
  now-Date.parse(relevant.completedAt)<30000;
 return {active:active||recentControllerStep,stalled:!active&&!recentControllerStep,
  actionStatus:relevant?.status||null,expiresAt:relevant?.expiresAt||null,
  reason:active||recentControllerStep?null:'No active removal action; previous step may have stopped'};
}
// A durable, ordered view of the four removal phases. The source of truth is
// controller state and completed action acknowledgements, never a timer.
const REMOVAL_STEPS=['stopping','unregistering','cleaning','controller'];
function removalStage(phase){
 if(['requested','stopping'].includes(phase))return 'stopping';
 if(phase==='unregistering')return 'unregistering';
 if(['unregistered','cleaning'].includes(phase))return 'cleaning';
 return 'controller';
}
export function removalTimeline(host,actions=[],audit=null){
 const d=host?.decommission;
 if(!d&&!audit)return null;
 const done=!!audit,mode=d?.mode||(audit?.localResult==='not_reachable'?'remote':'managed');
 const phase=d?.phase||'completed';
 const failed=phase==='failed',failedAt=d?.failedStage||'stopping';
 const current=done?'controller':failed?failedAt:removalStage(phase);
 const activeIndex=REMOVAL_STEPS.indexOf(current);
 const stop=actions.filter(a=>a.runnerId===(host?.id||audit?.id)&&a.type==='github-runner.stop').at(-1);
 const cleanup=actions.filter(a=>a.runnerId===(host?.id||audit?.id)&&a.type==='host.cleanup').at(-1);
 const hasRunner=!!(host?.githubRunnerName||audit?.githubRunnerName);
 return {removed:done,phase,mode,error:d?.error||null,
  stages:REMOVAL_STEPS.map((id,index)=>{
   let status=done?'completed':index<activeIndex?'completed':index===activeIndex?(failed?'failed':'active'):'pending';
   if(mode==='remote'&&(id==='stopping'||id==='cleaning'))status='skipped';
   if(!hasRunner&&id==='stopping')status='skipped';
   if(id==='stopping'&&stop?.status==='completed')status='completed';
   if(id==='cleaning'&&cleanup?.status==='completed')status='completed';
   if(done&&Array.isArray(audit?.completedStages)){
    const saved=audit.completedStages.find(s=>s.id===id);
    if(saved?.status==='skipped')status='skipped';
   }
   if(failed&&id===failedAt)status='failed';
   return {id,status,detail:id===failedAt&&failed?d.error||'Removal failed':null};
  })};
}
function failedInitialSetup(host,actions){
 if(host.githubRunnerName)return false;
 const items=actions.filter(a=>a.runnerId===host.id);
 const last=items.at(-1);
 return !!host.managedHost&&(!last||['failed','expired','completed'].includes(last.status));
}

const runnerForRemoval = (host, actions) => host.githubRunnerName||
  actions.filter(a=>a.runnerId===host.id&&a.runnerName===host.name&&a.organization).at(-1)?.runnerName||null;
async function unregisterGithubRunner(host,actions,ctx){
 const name=runnerForRemoval(host,actions);
 if(!name)return 'not_registered';
 const {state,unseal,githubIdentityCurrent}=ctx;
 const gh=state().github||{},org=gh.selectedOrganization;
 const actualOrg=actions.filter(a=>a.runnerId===host.id&&a.organization).at(-1)?.organization||null;
 if(!githubIdentityCurrent(gh)||!org||org!==actualOrg)throw Error('Reconnect the original GitHub organization to remove its runner.');
 const headers={authorization:'Bearer '+unseal(gh.oauthToken),accept:'application/vnd.github+json',
   'user-agent':'Main{Create}','x-github-api-version':'2022-11-28'};
 const base='https://api.github.com/orgs/'+encodeURIComponent(org)+'/actions/runners';
 for(let attempt=0;attempt<4;attempt++){
  const response=await fetch(base+'?per_page=100',{headers,signal:AbortSignal.timeout(15000)});
  if(!response.ok)throw Error('GitHub runner inventory unavailable (HTTP '+response.status+').');
  const data=await response.json();
  if(!Array.isArray(data.runners)||Number(data.total_count)>data.runners.length)
   throw Error('GitHub runner inventory is incomplete; manual review required.');
  const matches=data.runners.filter(r=>r.name===name);
  if(matches.length>1)throw Error('Ambiguous GitHub runner identity; manual review required.');
  if(!matches.length)return 'not_found';
  const found=matches[0];
  if(found.busy)throw Error('GitHub runner has an active job. Wait for it to finish.');
  if(found.status!=='offline'&&host.decommission?.mode!=='remote'){
   if(attempt===3)throw Error('GitHub runner is still online. Wait for shutdown or select unreachable removal once the host is offline.');
   await new Promise(resolve=>setTimeout(resolve,2000));continue;
  }
  const deleted=await fetch(base+'/'+found.id,{method:'DELETE',headers,signal:AbortSignal.timeout(15000)});
  if(deleted.status===204)return 'removed';
  if(deleted.status===404)return 'already_removed';
  throw Error('GitHub runner deletion failed (HTTP '+deleted.status+').');
 }
 throw Error('GitHub runner did not stop.');
}
function finishBuilderRemoval(id,ctx,localResult){
 const {state,save,session}=ctx;const s=state(),host=s.runners.find(r=>r.id===id);
 if(!host)return null;
 const lifecycle=host.decommission||{};
 s.runners=s.runners.filter(r=>r.id!==id);
 s.hostActions=(s.hostActions||[]).map(a=>a.runnerId===id?{...a,secret:undefined}:a);
 s.builderRemovalAudit=[...(s.builderRemovalAudit||[]).slice(-49),{
  id,name:host.name,githubRunnerName:runnerForRemoval(host,s.hostActions||[]),
  completedStages:removalTimeline(host,s.hostActions||[])?.stages||[],
  githubResult:lifecycle.githubResult||'not_registered',localResult,
  removedAt:new Date().toISOString(),actor:lifecycle.actor||'controller'
 }];
 save(s);
 return {removed:true,name:host.name,githubResult:lifecycle.githubResult||'not_registered',
  localResult,localCleanupRequired:localResult!=='cleanup_scheduled'};
}
function queueDecommissionAction(id,type,ctx){
 const s=ctx.state(),host=s.runners.find(r=>r.id===id);
 if(!host?.decommission)throw Error('Decommissioning record missing.');
 if(expireStaleHostActions(s,id))ctx.save(s);
 if((s.hostActions||[]).some(a=>a.runnerId===id&&actionLeaseActive(a)))
  throw Error('Another host action is still active.');
 const action={id:ctx.rnd(),runnerId:id,type,runnerName:host.name,
  expiresAt:new Date(Date.now()+5*60*1000).toISOString(),status:'queued',
  createdAt:new Date().toISOString()};
 s.hostActions=[...(s.hostActions||[]).slice(-99),action];
 host.decommission.phase=type==='github-runner.stop'?'stopping':'cleaning';
 ctx.save(s);return action;
}
async function progressBuilderDecommission(id,ctx){
 const saved=ctx.state(),host=saved.runners.find(r=>r.id===id);
 if(!host?.decommission)return null;
 try{
  if(!host.decommission.githubResult){
   const pending=ctx.state(),entry=pending.runners.find(r=>r.id===id);
   if(entry?.decommission){entry.decommission.phase='unregistering';ctx.save(pending);}
  }
  const githubResult=host.decommission.githubResult||await unregisterGithubRunner(host,saved.hostActions||[],ctx);
  const s=ctx.state(),current=s.runners.find(r=>r.id===id);
  if(!current?.decommission)return null;
  current.decommission.githubResult=githubResult;current.decommission.phase='unregistered';
  ctx.save(s);
  if(current.decommission.mode==='remote')return finishBuilderRemoval(id,ctx,'not_reachable');
  queueDecommissionAction(id,'host.cleanup',ctx);
  return {queued:true,phase:'cleaning'};
 }catch(error){
  const s=ctx.state(),current=s.runners.find(r=>r.id===id);
  if(current?.decommission){current.decommission.failedStage=removalStage(current.decommission.phase);current.decommission.phase='failed';current.decommission.error=String(error.message||error).slice(0,300);ctx.save(s);}
  return {error:String(error.message||error)};
 }
}


export function hostDistributionRoute(req){
 const path=new URL(req.url).pathname,method=req.method;
 if(method!=='GET')return null;
 if(path==='/install.sh')return new Response(readFileSync(new URL('../scripts/install-linux.sh',import.meta.url)),{headers:{'content-type':'text/x-shellscript; charset=utf-8','cache-control':'no-store'}});
 if(path==='/uninstall.sh')return new Response(readFileSync(new URL('../scripts/uninstall-linux.sh',import.meta.url)),{headers:{'content-type':'text/x-shellscript; charset=utf-8','cache-control':'no-store'}});
 const hostBinary=path.match(/^\/downloads\/(maincreate-host-linux-(?:arm64|amd64))(\.sha256)?$/);
 if(hostBinary){
  const [,name,checksum]=hostBinary;
  const data=readFileSync(new URL('../downloads/'+name,import.meta.url));
  if(checksum)return new Response(createHash('sha256').update(data).digest('hex')+'  '+name+'\n',{headers:{'content-type':'text/plain; charset=utf-8','cache-control':'no-store'}});
  return new Response(data,{headers:{'content-type':'application/octet-stream','cache-control':'public, max-age=3600','x-content-type-options':'nosniff'}});
 }
 return null;
}
export async function adminHostRoute(req,ctx){
 const path=new URL(req.url).pathname,method=req.method;
 const {state,save,body,reply,deny,rnd,digest,session,seal,unseal,githubIdentityCurrent,limited,verifyPassword}=ctx;
 if(path==='/api/local/builders/discover'&&method==='GET'){
  try{return reply({hosts:await discoverHosts()})}catch{return reply({hosts:[],warning:'mDNS not reachable from controller. Use hostname or IP.'})}
 }
 if(path==='/api/local/builders/fingerprint'&&method==='GET'){
  const host=new URL(req.url).searchParams.get('host')||'';
  if(!validHost(host))return deny(422,'Enter a valid hostname or IPv4 address');
  try{const found=await hostFingerprint(host);return reply({host,fingerprint:found.fingerprint})}
  catch{return deny(502,'SSH host key unavailable. Check hostname/IP and SSH reachability.')}
 }
 if(path==='/api/local/builders/pair'&&method==='POST'){
  const input=await body(req),host=input.host,username=input.username,password=input.password,fingerprint=input.fingerprint;
  if(!validHost(host)||typeof username!=='string'||typeof fingerprint!=='string'||input.confirmFingerprint!==true)
   return deny(422,'Confirm the SSH fingerprint and enter valid host details');
  if(limited('builder-pair:'+session(req).username,15))return deny(429,'Too many pairing attempts');
  const forwarded=(req.headers.get('x-forwarded-host')||req.headers.get('host')||'').split(',')[0].trim();
  const controller=process.env.MAIN_PUBLIC_URL||'https://'+forwarded;
  if(!/^https:\/\/[a-z0-9.-]+(:[0-9]{1,5})?$/i.test(controller))
   return deny(422,'Configure MAIN_PUBLIC_URL with the HTTPS controller origin');
  const before=state();
  if(before.runners.some(r=>r.managedHost?.host===host))
   return deny(409,'This address is already paired. If you re-imaged the host, reconcile its previous enrollment first.');
  const invitation=rnd();
  before.invites=(before.invites||[]).filter(x=>x.expires>Date.now());
  before.invites.push({hash:digest(invitation),expires:Date.now()+10*60*1000});
  save(before);
  let paired;
  try{paired=await pairOverSsh({host,username,password,fingerprint,controller,invitation})}
  catch(e){return deny(502,'Pairing failed: '+String(e.message||'SSH unavailable').slice(0,200))}
  const stored=state(),runner=stored.runners.find(r=>r.id===paired.runnerId);
  if(!runner)return deny(502,'Host enrolled without a controller record');
  runner.managedHost={host,sshFingerprint:paired.fingerprint,pairedAt:new Date().toISOString()};
  save(stored);
  // Enrollment is complete here, independently of GitHub. Auto-provision only after pairing.
  // GitHub failure must not roll back or conceal a valid, authenticated host enrollment.
  let provisioning=null,provisioningError=null;
  try{
   provisioning=await queueRunnerProvisioning(runner.id,{state,save,seal,unseal,githubIdentityCurrent,rnd},
    {permitPendingHeartbeat:true});
  }catch(e){provisioningError=String(e.message||'Runner registration unavailable').slice(0,300)}
  const current=state(),savedRunner=current.runners.find(r=>r.id===paired.runnerId);
  return reply({runner:{id:runner.id,name:runner.name,os:runner.os,arch:runner.arch,
    managedHost:savedRunner?.managedHost,githubRunnerName:savedRunner?.githubRunnerName||null},
    provisioning,provisioningError,
    message:provisioning?'Host Service paired; GitHub runner installation and registration queued for '+runner.name+'. Builder not ready until GitHub confirms Online.':
      'Host Service paired; GitHub runner setup incomplete. Inspect the Builders error before retrying.'});
 }
 if(path==='/api/local/builders/validate'&&method==='POST'){
  const input=await body(req),s=state();
  const host=s.runners.find(r=>r.id===input.runnerId);
  if(!host)return deny(404,'Builder not found.');
  const last=host.lastSeen?Date.parse(host.lastSeen):NaN;
  const heartbeatFresh=Number.isFinite(last)&&Date.now()-last>=0&&Date.now()-last<120000;
  const checks=[{label:'Host heartbeat',status:heartbeatFresh?'pass':'fail',
    detail:heartbeatFresh?'Last seen '+Math.round((Date.now()-last)/1000)+'s ago':
      host.lastSeen?'Last seen '+host.lastSeen:'No heartbeat received'}];
  if(host.managedHost)checks.push({label:'Host enrollment',status:'pass',
    detail:'Paired '+host.managedHost.host});
  else checks.push({label:'Host enrollment',status:'fail',detail:'No paired Host Service'});
  const actions=s.hostActions||[],name=runnerForRemoval(host,actions);
  if(!name){
   checks.push({label:'GitHub registration',status:'fail',detail:'Registration not completed'});
  }else{
   const gh=s.github||{},org=gh.selectedOrganization;
   const provision=actions.filter(a=>a.runnerId===host.id&&a.organization).at(-1);
   if(!githubIdentityCurrent(gh)||!org||provision?.organization!==org){
    checks.push({label:'GitHub runner',status:'unknown',detail:'Original GitHub organization is not connected'});
   }else{
    try{
     const url='https://api.github.com/orgs/'+encodeURIComponent(org)+'/actions/runners?per_page=100';
     const response=await fetch(url,{headers:{authorization:'Bearer '+unseal(gh.oauthToken),
       accept:'application/vnd.github+json','user-agent':'Main{Create}',
       'x-github-api-version':'2022-11-28'},signal:AbortSignal.timeout(15000)});
     if(!response.ok)throw Error('GitHub API returned HTTP '+response.status);
     const data=await response.json();
     if(!Array.isArray(data.runners)||Number(data.total_count)>data.runners.length)
      throw Error('Runner list incomplete; validation unavailable');
     const match=data.runners.filter(r=>r.name===name);
     if(match.length!==1)checks.push({label:'GitHub runner',status:'fail',
       detail:match.length?'Duplicate runner name':'Runner not found'});
     else{
      checks.push({label:'GitHub registration',status:'pass',detail:'Runner ID '+match[0].id});
      checks.push({label:'GitHub runner online',status:match[0].status==='online'?'pass':'fail',
       detail:match[0].status+(match[0].busy?' · busy':' · idle')});
     }
    }catch(e){checks.push({label:'GitHub API',status:'unknown',detail:String(e.message||e).slice(0,180)})}
   }
  }
  const ready=checks.length>0&&checks.every(c=>c.status==='pass');
  // Removal history cannot override fresh validated operational state.
  if(ready&&(host.decommission?.phase==='failed'||removalActivity(host,s.hostActions||[])?.stalled)){
   const latest=state(),current=latest.runners.find(r=>r.id===host.id);
   if(current?.decommission&&(current.decommission.phase==='failed'||removalActivity(current,latest.hostActions||[])?.stalled)){
    latest.builderRecoveryAudit=[...(latest.builderRecoveryAudit||[]).slice(-49),{
     id:current.id,name:current.name,previousDecommission:current.decommission,
     recoveredAt:new Date().toISOString(),reason:'successful_validation'
    }];
    delete current.decommission;
    save(latest);
   }
  }
  return reply({runnerId:host.id,name:host.name,ready,checkedAt:new Date().toISOString(),checks});
 }
 if(path==='/api/local/builders/removal/reconcile'&&method==='POST'){
  const input=await body(req),s=state(),host=s.runners.find(r=>r.id===input.runnerId);
  if(!host)return deny(404,'Builder not found.');
  if(!host.decommission)return reply({status:'not_removing'});
  const activity=removalActivity(host,s.hostActions||[]);
  if(!activity.stalled)return reply({status:'active',activity});
  for(const action of s.hostActions||[]){
   if(action.runnerId===host.id&&['github-runner.stop','host.cleanup'].includes(action.type)&&
      ['queued','claimed'].includes(action.status)&&!actionLeaseActive(action)){
    action.status='expired';action.completedAt=new Date().toISOString();delete action.secret;
   }
  }
  host.decommission.failedStage=removalStage(host.decommission.phase);
  host.decommission.phase='failed';
  host.decommission.error='Removal stopped: no active action. Inspect the host and GitHub state before retrying.';
  save(s);return reply({status:'stalled',activity:removalActivity(host,s.hostActions||[])});
 }
 if(path==='/api/local/builders/remove'&&method==='POST'){
  const input=await body(req),id=input.runnerId;
  if(typeof id!=='string'||!/^[a-f0-9]{24}$/.test(id))return deny(422,'Select a valid builder');
  const initial=state(),host=initial.runners.find(r=>r.id===id);
  if(!host)return deny(404,'Builder already removed. Refresh the list.');
  if(input.confirmName!==host.name)return deny(422,'Type the exact hostname to confirm.');
  if(limited('builder-remove:'+session(req).username,5))return deny(429,'Too many removal attempts.');
  if(typeof input.password!=='string'||input.password.length>256||
     !(await verifyPassword(input.password,initial.admin?.password)))
    return deny(401,'Administrator password confirmation failed.');
  const mode=input.mode;
  if(!['managed','remote'].includes(mode))return deny(422,'Select full cleanup or unreachable removal.');
  if(mode==='remote'&&builderFresh(host)&&!failedInitialSetup(host,initial.hostActions||[])&&
     host.decommission?.phase!=='failed')
   return deny(409,'Healthy connected builders require managed removal. Force removal is for failed setup, unsuccessful cleanup or unreachable hosts.');
  if(expireStaleHostActions(initial,id))save(initial);
  if((initial.hostActions||[]).some(a=>a.runnerId===id&&actionLeaseActive(a)))
   return deny(409,'A host operation is in progress. Wait for it to finish.');
  if(mode==='managed'&&!builderFresh(host))return deny(409,'Host is unreachable. Choose unreachable removal.');
  const s=state(),entry=s.runners.find(r=>r.id===id);
  if(!entry)return deny(409,'Builder changed. Refresh.');
  entry.decommission={mode,phase:'requested',actor:session(req).username,startedAt:new Date().toISOString(),error:null,
   githubResult:entry.decommission?.githubResult||null};
  save(s);
  if(mode==='remote'){
   const outcome=await progressBuilderDecommission(id,{state,save,rnd,unseal,githubIdentityCurrent});
   if(outcome?.error)return deny(502,outcome.error+' Builder kept for retry.');
   return reply(outcome);
  }
  try{
   const action=queueDecommissionAction(id,runnerForRemoval(entry,s.hostActions||[])?
     'github-runner.stop':'host.cleanup',{state,save,rnd});
   return reply({queued:true,phase:action.type==='github-runner.stop'?'stopping':'cleaning',name:entry.name});
  }catch(e){return deny(409,String(e.message||e))}
 }
 if(path==='/api/local/builders/remove/status'&&method==='GET'){
  const id=new URL(req.url).searchParams.get('id');
  const current=state(),host=current.runners.find(r=>r.id===id);
  if(host){
   if(!host.decommission)return reply({removed:false,phase:null,error:null,mode:null,stages:[]});
   const activity=removalActivity(host,current.hostActions||[]);
   const timeline=removalTimeline(host,current.hostActions||[]);
   return reply({...timeline,stalled:activity?.stalled||false});
  }
  const audit=(current.builderRemovalAudit||[]).findLast(r=>r.id===id);
  return audit?reply({...audit,...removalTimeline(null,[],audit)}):deny(404,'Builder not found');
 }
  if(path==='/api/local/builders/actions'&&method==='GET'){
   const filter=new URL(req.url).searchParams.get('runnerId');
   if(filter&&!/^[a-f0-9]{24}$/.test(filter))return deny(422,'Invalid builder ID');
   const actions=(state().hostActions||[]).filter(a=>!filter||a.runnerId===filter).slice(-30);
   return reply({actions:actions.map(({id,runnerId,runnerName,type,organization,status,createdAt,completedAt,expiresAt,message})=>({
    id,runnerId,runnerName,type:type||'github-runner.provision',organization,status,createdAt,completedAt,expiresAt,message
   }))});
  }
 if(path==='/api/local/builders/upgrade'&&method==='POST'){
  const input=await body(req),s=state(),host=s.runners.find(r=>r.id===input.runnerId);
  if(!host)return deny(404,'Builder not found');
  if(!host.managedHost||host.os!=='linux'||!['arm64','x64'].includes(host.arch))
   return deny(422,'Remote upgrades require a managed Linux ARM64 or x64 builder');
  if(!builderFresh(host))return deny(409,'Builder must be reachable before upgrading');
  if(host.decommission)return deny(409,'Finish or reconcile builder removal before upgrading');
  if(ctx.runnerHasExecutableFabricWork?.(host))return deny(409,'Builder has active or executable queued Fabric work; retry after it drains');
  const release=HOST_RELEASE;
  if(host.hostVersion===release)return deny(409,'Host Service is already up to date');
  // Older agents expect the previous binary and service paths. Migrate them manually.
  if(!supportsRemoteHostUpgrade(host.hostVersion))
   return deny(409,'Remote upgrade requires Host Service 0.7.0 or newer. Run the manual installer to upgrade to '+release+'.');
  if(compareHostVersions(parseHostVersion(host.hostVersion),parseHostVersion(release))>0)
   return deny(409,'Host has a newer version than the controller release. Downgrades are not supported.');
  if(expireStaleHostActions(s,host.id))save(s);
  if((s.hostActions||[]).some(a=>a.runnerId===host.id&&actionLeaseActive(a)))
   return deny(409,'Another host operation is active');
  const binaryName=host.arch==='x64'?'maincreate-host-linux-amd64':'maincreate-host-linux-arm64';
  const binary=readFileSync(new URL('../downloads/'+binaryName,import.meta.url));
  const hash=createHash('sha256').update(binary).digest('hex');
  const action={id:rnd(),runnerId:host.id,runnerName:host.name,type:'host.upgrade',
   targetVersion:release,sha256:hash,status:'queued',createdAt:new Date().toISOString(),
   expiresAt:new Date(Date.now()+10*60*1000).toISOString()};
  s.hostActions=[...(s.hostActions||[]).slice(-99),action];
  host.upgrade={phase:'queued',targetVersion:release,actionId:action.id,startedAt:action.createdAt};
  save(s);return reply({queued:true,targetVersion:release,actionId:action.id});
 }
 if(path==='/api/local/builders/provision'&&method==='POST'){
  const input=await body(req);
  try{
   const action=await queueRunnerProvisioning(input.runnerId,{state,save,seal,unseal,githubIdentityCurrent,rnd});
   return reply({action});
  }catch(e){return deny(e.status||502,e.message||'Unable to provision GitHub Actions runner')}
 }
 return null;
}
export async function agentHostRoute(req,ctx){
 const path=new URL(req.url).pathname,method=req.method;
 if(method!=='POST'||!['/api/agent/actions/claim','/api/agent/actions/complete'].includes(path))return null;
 const {state,save,body,reply,deny,digest,equal,unseal}=ctx;
 const input=await body(req),s=state(),token=(req.headers.get('authorization')||'').replace(/^Bearer /i,'');
 const runner=s.runners.find(r=>r.id===input.id&&equal(r.tokenHash,digest(token)));
 if(!runner)return deny(401,'Invalid host credential');
 s.hostActions=s.hostActions||[];
 if(path.endsWith('/claim')){
  runner.lastSeen=new Date().toISOString();
  if(expireStaleHostActions(s,runner.id))save(s);
  reconcileStorage(s,runner.id);
  const action=s.hostActions.find(a=>a.runnerId===runner.id&&a.status==='queued'&&actionLeaseActive(a));
  if(!action){save(s);return reply({action:null})}
  if(action.type==='host.upgrade'&&ctx.runnerHasActiveFabricWork?.(runner)){save(s);return reply({action:null})}
  if(Date.now()>=Date.parse(action.expiresAt)){action.status='expired';delete action.secret;save(s);return reply({action:null})}
  const secret=action.secret?unseal(action.secret):null;
  action.status='claimed';action.claimedAt=new Date().toISOString();save(s);
  return reply({action:{id:action.id,type:action.type||'github-runner.provision',organization:action.organization,runner_name:action.runnerName,labels:action.labels,registration_token:secret,expires_at:action.expiresAt,target_version:action.targetVersion,sha256:action.sha256,storage:action.storage}});
 }
 const action=s.hostActions.find(a=>a.id===input.action_id&&a.runnerId===runner.id&&a.status==='claimed');
 if(!action)return deny(409,'Unknown or previously completed host action');
 if(typeof input.success!=='boolean')return deny(422,'Action success required');
 action.status=input.success?'completed':'failed';action.completedAt=new Date().toISOString();
 if(action.type==='host.upgrade'&&runner.upgrade?.actionId===action.id){
  runner.upgrade.phase=input.success?'installing':'failed';
  if(!input.success)runner.upgrade.error=String(input.message||'Upgrade failed').slice(0,250);
  runner.upgrade.updatedAt=action.completedAt;
 }
 action.message=String(input.message||'').slice(0,1000);delete action.secret;
 if(input.success&&(!action.type||action.type==='github-runner.provision')){
  runner.githubRunnerName=action.runnerName;runner.labels=action.labels;
 }
 if(['github-runner.stop','host.cleanup'].includes(action.type)&&runner.decommission){
  if(!input.success){
   runner.decommission.failedStage=action.type==='github-runner.stop'?'stopping':'cleaning';
   runner.decommission.phase='failed';
   runner.decommission.error=action.message==='unsupported action'?
     'Installed Host Service does not support removal. Upgrade using the current Main{Create} installer on this machine, then retry.':
     action.message;
  }
  else runner.decommission.phase=action.type==='github-runner.stop'?'unregistering':'cleanup_scheduled';
 }
 save(s);
 if(input.success&&action.type==='github-runner.stop'){
  const result=await progressBuilderDecommission(runner.id,{state,save,rnd:ctx.rnd,unseal,githubIdentityCurrent:ctx.githubIdentityCurrent});
  return reply({ok:true,status:action.status,progress:result});
 }
 if(input.success&&action.type==='host.cleanup'){
  const beforeFinish=state(),finishing=beforeFinish.runners.find(r=>r.id===runner.id);
  if(finishing?.decommission){finishing.decommission.phase='controller';save(beforeFinish);}
  const result=finishBuilderRemoval(runner.id,{state,save},'cleanup_scheduled');
  return reply({ok:true,status:action.status,progress:result});
 }
 return reply({ok:true,status:action.status});
}
