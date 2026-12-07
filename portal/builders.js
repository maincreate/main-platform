"use strict";
const $=id=>document.getElementById(id);
let csrf=null,builders=[],githubRunners=[],hostActions=[];
let platform="linux-arm64",method="manual",step=1;
const isSupportedLinuxPlatform=value=>["linux-arm64","linux-x64"].includes(value);
function installCommandFor(value){
 const expected=value==="linux-x64"?"amd64":"arm64";
 return "curl -fsSLo /tmp/maincreate-install.sh "+location.origin+
  "/install.sh && sudo env MAIN_CONTROLLER_URL="+location.origin+
  " MAIN_EXPECTED_ARCH="+expected+" bash /tmp/maincreate-install.sh";
}
let fingerprint=null,verifiedHost=null,identitySerial=0;
let selectedDiscoveryHost=null,scanActive=false,scanDeadline=0,scanTimer=null,scanClock=null,scanRequest=null,scanSerial=0,scanLastHosts=new Map(),pairing=false;
const SCAN_MAX_MS=5*60*1000,SCAN_INTERVAL_MS=12000;
async function api(path,body,signal){
 const request={credentials:"same-origin",cache:"no-store"};
 if(signal)request.signal=signal;
 if(body!==undefined){request.method="POST";request.headers={"content-type":"application/json","x-maincreate-csrf":csrf};request.body=JSON.stringify(body);}
 const response=await fetch(path,request);
 if(response.status===401){location.replace("/setup");throw Error("Sign in required");}
 const data=await response.json().catch(()=>({}));
 if(!response.ok)throw Error(data.error||"Request failed (HTTP "+response.status+")");
 return data;
}
function el(tag,value,cls){const n=document.createElement(tag);if(value!==undefined)n.textContent=String(value);if(cls)n.className=cls;return n;}
let notificationTimer;
function status(message){
 const banner=$("notification");
 clearTimeout(notificationTimer);
 banner.textContent=message||"";
 banner.hidden=!message;
 if(message)notificationTimer=setTimeout(()=>status(""),10000);
}
function pairStatus(message){$("pairProgress").textContent=message||"";}
function currentState(host){return host.lastSeen&&Date.now()-Date.parse(host.lastSeen)<120000?"online":"offline";}

function removalStatus(host){
 const phase=host.decommission?.phase;
 if(phase==="failed")return "Removal failed: "+(host.decommission.error||"Unknown error");
 if(host.decommission?.stalled)return "Removal stalled · no active removal action";
 const names={requested:"Stopping runner",stopping:"Stopping runner",unregistering:"Unregistering from Github",unregistered:"Removing Software",cleaning:"Removing Software",cleanup_scheduled:"Removing from Controller",controller:"Removing from Controller"};
 return "Removal in Progress: "+(names[phase]||"Preparing removal");
}
function builderSignals(host){
 const reachable=currentState(host)==="online";
 const runner=githubRunners.find(r=>r.name===host.githubRunnerName);
 const sw=host.software||{};
 return {
  host:{level:reachable?"good":"bad",text:reachable?"Reachable":"Not reachable"},
  software:!reachable?{level:"unknown",text:"Unavailable while offline"}:
   sw.error||!host.managedHost?{level:"bad",text:"Software communication error"}:
   sw.updateAvailable?{level:"warn",text:(sw.version?"v"+sw.version+" · ":"")+"Update available",detail:"Target: v"+(sw.expectedVersion||"unknown")}:
   sw.upToDate===true?{level:"good",text:sw.version?"v"+sw.version:"Installed",detail:"Up to date"}:
   {level:"unknown",text:sw.version?"v"+sw.version:"Version unknown",detail:"Installed · version unverified"},
  github:!host.githubRunnerName?{level:"bad",text:"Not registered"}:
   !runner?{level:"warn",text:"Registered · GitHub check unavailable"}:
   runner.status!=="online"?{level:"warn",text:"Registered · "+runner.status}:
   {level:"good",text:"Registered · "+(runner.busy?"busy":"online")},
  fabric:!reachable?{level:"unknown",text:"Host offline"}:
   host.fabricReady?{level:"good",text:"Ready",detail:(host.executorCapabilities||[]).map(c=>"• "+c).join("\n")}:
   {level:"warn",text:"Connected · executor unavailable"}
 };
}
function statusSignal(kind,label,signal){
 const wrap=el("span",undefined,"maincreate-builder-signal maincreate-signal-"+signal.level);
 wrap.title=label+": "+signal.text+(signal.detail?"\n"+signal.detail:"");wrap.setAttribute("aria-label",wrap.title);if(signal.detail)wrap.tabIndex=0;
 const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
 for(const [key,val] of Object.entries({viewBox:"0 0 24 24",width:"19",height:"19",fill:"none",stroke:"currentColor","stroke-width":"1.8","stroke-linecap":"round","stroke-linejoin":"round","aria-hidden":"true"}))svg.setAttribute(key,val);
 const paths={server:["M4 3h16a1 1 0 0 1 1 1v6H3V4a1 1 0 0 1 1-1Z","M3 14h18v6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-6Z","M7 7h.01","M7 18h.01"],tools:["M14.7 6.3 17.7 3.3 20.7 6.3 17.7 9.3","M3 21l8.8-8.8","M4 4l16 16","M7 4 4 7"],github:["M9 19c-4.5 1.4-4.5-2.5-6.5-3","M9 22v-3.1c-3.4-.9-5-3-5-6.5 0-1.6.5-3 1.4-4.1-.3-1.1-.4-2.5.2-3.8 1.6 0 2.7.7 3.5 1.4a13 13 0 0 1 6 0c.8-.7 1.9-1.4 3.5-1.4.6 1.3.5 2.7.2 3.8.9 1.1 1.4 2.5 1.4 4.1 0 3.5-1.6 5.6-5 6.5V22"]};
 for(const d of paths[kind]){
  const node=document.createElementNS("http://www.w3.org/2000/svg","path");
  node.setAttribute("d",d);svg.append(node);
 }
 const symbol=el("span",undefined,"maincreate-builder-signal-icon");symbol.append(svg);
 wrap.append(symbol,el("span",signal.text,"maincreate-builder-signal-text"));return wrap;
}
function recentAction(host){return [...hostActions].reverse().find(a=>a.runnerId===host.id)||null;}
function builderStage(host){
 if(host.decommission?.phase==="failed")return "removal-failed";
 if(host.decommission?.stalled)return "removal-stalled";
 if(host.decommission)return "removing";
 const action=recentAction(host),connected=currentState(host)==="online";
 if(!host.githubRunnerName){
  if(action&&["queued","claimed"].includes(action.status))return "setting-up";
  return "setup-incomplete";
 }
 return connected?"healthy":"unreachable";
}
async function reconcileRemoval(host){
 status("Checking removal activity for "+host.name+"…");
 try{
  const result=await api("/api/local/builders/removal/reconcile",{runnerId:host.id});
  await load();
  status(result.status==="stalled"?"Removal confirmed stalled. Validate or retry removal after checking the runner.":"Removal state: "+result.status);
 }catch(e){status("Removal reconciliation failed: "+e.message);}
}
function closeBuilderMenus(except=null){
 for(const menu of document.querySelectorAll(".maincreate-builder-action-menu")){
  if(menu!==except)menu.open=false;
 }
}
document.addEventListener("pointerdown",event=>{
 if(!event.target.closest(".maincreate-builder-action-menu"))closeBuilderMenus();
});
document.addEventListener("keydown",event=>{
 if(event.key==="Escape")closeBuilderMenus();
});
async function refreshToolkitLabels(host){
 try{
  const result=await api("/api/local/builders/toolkit-refresh",host?{runnerId:host.id}:{});
  await load();
  status("Toolkit refresh queued for "+result.queued.length+" builder(s); "+result.skipped.length+" skipped. See provisioning history for results.");
 }catch(e){status(e.message);}
}
function menuAction(text,callback,disabled=false){
 const b=el("button",text,"maincreate-builder-menu-action");
 b.type="button";b.disabled=disabled;b.setAttribute("role","menuitem");
 b.addEventListener("click",event=>{
  const details=event.currentTarget.closest("details");if(details)details.open=false;
  callback();
 });
 return b;
}
async function requestRunnerSetup(host){
 status("Requesting GitHub registration for "+host.name+"…");
 try{
  const result=await api("/api/local/builders/provision",{runnerId:host.id});
  status(result.action.existing?"Registration already in progress: "+host.name:
    "Registration queued for "+host.name+". Validation will become available when it finishes.");
  await load();
 }catch(e){status("Registration failed: "+e.message)}
}
async function validateBuilder(host){
 status("Validating "+host.name+" against controller heartbeat and GitHub…");
 try{
  const result=await api("/api/local/builders/validate",{runnerId:host.id});
  const lines=[host.name+": "+(result.ready?"VALIDATED":"ATTENTION REQUIRED")];
  for(const item of result.checks||[])lines.push(item.label+": "+item.status+(item.detail?" — "+item.detail:""));
  status(lines.join(" | "));
  await load();
 }catch(e){status("Validation failed: "+e.message)}
}


const removeDialog=$("removeBuilderDialog");
function dismissDialogOnBackdrop(dialog){
 dialog.addEventListener("click",event=>{
  if(event.target!==dialog)return;
  const rect=dialog.getBoundingClientRect();
  if(event.clientX<rect.left||event.clientX>rect.right||
     event.clientY<rect.top||event.clientY>rect.bottom)dialog.close();
 });
}
const historyDialog=$("provisioningHistoryDialog");
let historyRequest;
dismissDialogOnBackdrop(historyDialog);
historyDialog.addEventListener("close",()=>historyRequest?.abort());
async function openProvisioningHistory(host){
 historyRequest?.abort();
 const request=new AbortController();
 historyRequest=request;
 const holder=$("provisioningHistory");
 $("provisioningHistoryTitle").textContent="Provisioning history · "+host.name;
 holder.textContent="Loading provisioning history…";
 historyDialog.showModal();
 try{
  const {actions}=await api("/api/local/builders/actions?runnerId="+encodeURIComponent(host.id),undefined,request.signal);
  if(request.signal.aborted)return;
  const jobs=(actions||[]).filter(action=>action.type==="github-runner.provision").reverse();
  if(!jobs.length){holder.textContent="No provisioning attempts recorded for this host.";return;}
  const list=el("ol");
  for(const job of jobs){
   const when=job.completedAt||job.createdAt;
   const timestamp=when?new Date(when).toLocaleString()+" · ":"";
   list.append(el("li",timestamp+job.status+(job.message?" · "+job.message:"")));
  }
  holder.replaceChildren(list);
 }catch(e){
  if(!request.signal.aborted)holder.textContent="Unable to load provisioning history: "+e.message;
 }
}
dismissDialogOnBackdrop(removeDialog);
removeDialog.addEventListener("close",()=>{
 stopRemovalPoll();progressMode(false);
 $("removeBuilderPassword").value="";
 removeTarget=null;removeMode=null;
});
const upgradeDialog=$("upgradeBuilderDialog");
dismissDialogOnBackdrop(upgradeDialog);
$("closeUpgradeDialog").addEventListener("click",()=>upgradeDialog.close());
$("doneUpgradeDialog").addEventListener("click",()=>upgradeDialog.close());
$("copyUpgradeCommand").addEventListener("click",async()=>{
 try{
  await navigator.clipboard.writeText($("upgradeBuilderCommand").textContent.trim());
  $("upgradeBuilderFeedback").textContent="Upgrade command copied.";
 }catch{
  $("upgradeBuilderFeedback").textContent="Clipboard unavailable. Select and copy the command.";
 }
});
let upgradeTarget=null;
let upgradeWatchTimer=null,upgradeWatchBusy=false,upgradeWatchSerial=0,upgradeWatchStarted=0;
let upgradeWatchExpected=null,upgradeWatchInitiallyCurrent=false,upgradeWatchInitialVersion=null;
function stopUpgradeWatch(){
 upgradeWatchSerial++;
 if(upgradeWatchTimer!==null){clearInterval(upgradeWatchTimer);upgradeWatchTimer=null;}
 upgradeWatchBusy=false;
}
upgradeDialog.addEventListener("close",()=>{
 stopUpgradeWatch();
 upgradeTarget=null;
});
async function checkUpgradeStatus(serial){
 if(serial!==upgradeWatchSerial||upgradeWatchBusy||!upgradeDialog.open||!upgradeTarget)return;
 upgradeWatchBusy=true;
 try{
  const data=await api("/api/local/overview");
  if(serial!==upgradeWatchSerial||!upgradeDialog.open||!upgradeTarget)return;
  const host=data.runners?.items?.find(item=>item.id===upgradeTarget.id);
  if(!host){
   $("upgradeBuilderFeedback").textContent="Builder is no longer enrolled. Check the Builders page.";
   stopUpgradeWatch();return;
  }
  upgradeTarget=host;
  const version=host.software?.version;
  const expected=upgradeWatchExpected||host.software?.expectedVersion;
  const confirmed=host.upgrade?.phase==="completed"&&host.upgrade.targetVersion===expected;
  // For manual bootstrap, the first observed heartbeat must report a new target version.
  const manualConfirmed=!upgradeWatchInitiallyCurrent&&
   (!upgradeWatchInitialVersion||upgradeWatchInitialVersion!==expected)&&
   version===expected&&currentState(host)==="online";
  if(version===expected&&currentState(host)==="online"&&(confirmed||manualConfirmed)){
   stopUpgradeWatch();
   upgradeDialog.close();
   await load();
   status(host.name+" · Host Service upgraded successfully to v"+expected+".");
   return;
  }
  if(host.upgrade?.phase==="failed"){
   $("upgradeBuilderFeedback").textContent="Upgrade failed: "+(host.upgrade.error||"Check the builder logs.");
   stopUpgradeWatch();return;
  }
  if(Date.now()-upgradeWatchStarted>10*60*1000){
   $("upgradeBuilderFeedback").textContent="Upgrade verification timed out. The modal remains open; check builder heartbeat and service status.";
   stopUpgradeWatch();return;
  }
  const phase=host.upgrade?.phase;
  $("upgradeBuilderFeedback").textContent=phase==="queued"?"Upgrade queued · waiting for builder to claim the instruction…":
   phase==="installing"?"Upgrade downloaded and staged · waiting for restart and confirmed heartbeat…":
   upgradeWatchInitialVersion===version&&version!==expected?
    "Waiting for builder to report v"+expected+" · currently "+(version||"unverified")+"…":
    "Checking Host Service version and heartbeat…";
 }catch(e){
  if(serial===upgradeWatchSerial&&upgradeDialog.open)
   $("upgradeBuilderFeedback").textContent="Unable to check upgrade status: "+e.message+" · retrying…";
 }finally{upgradeWatchBusy=false;}
}
function startUpgradeWatch(host,expected){
 stopUpgradeWatch();
 upgradeTarget=host;upgradeWatchStarted=Date.now();
 upgradeWatchExpected=expected||host.software?.expectedVersion||null;
 upgradeWatchInitialVersion=host.software?.version||null;
 upgradeWatchInitiallyCurrent=upgradeWatchInitialVersion===upgradeWatchExpected;
 const serial=upgradeWatchSerial;
 upgradeWatchTimer=setInterval(()=>checkUpgradeStatus(serial),3000);
}
function openUpgradeDialog(host){
 upgradeTarget=host;
 const installed=host.software?.version||null,expected=host.software?.expectedVersion||"current";
 $("upgradeBuilderDescription").textContent=host.name+" · Installed: "+
  (installed||"unverified")+" · Available: "+expected;
 $("upgradeBuilderCommand").textContent=installCommandFor(host.arch==="x64"?"linux-x64":"linux-arm64");
 const bootstrap=!host.software?.remoteUpgradeSupported;
 $("manualUpgradeSteps").hidden=!bootstrap&&!host.software?.updateAvailable;
 $("upgradeBuilderGuidance").textContent=bootstrap?
  "Remote upgrade requires Host Service 0.7.0 or newer. For an existing install, migrate its state first. The command below installs the current release ("+expected+").":
  installed===expected?"Host Service is already at the current version.":
  "Queue a checksum-pinned update from the controller. The host downloads it over its existing HTTPS connection, stages it, restarts, and confirms the new version through heartbeat.";
 $("startRemoteUpgrade").disabled=bootstrap||installed===expected||currentState(host)!=="online"||!!host.decommission||
  !!host.upgrade&&["queued","installing"].includes(host.upgrade.phase);
 $("upgradeBuilderFeedback").textContent=host.upgrade?.phase==="failed"?(host.upgrade.error||"Previous upgrade failed"):"";
 upgradeDialog.showModal();
 // Monitor only an outstanding upgrade or a manual bootstrap. Opening an
 // already-current host's details must not immediately close the dialog.
 if(bootstrap||["queued","installing"].includes(host.upgrade?.phase))
  startUpgradeWatch(host,expected);
 else stopUpgradeWatch();
}
$("startRemoteUpgrade").addEventListener("click",async()=>{
 const host=upgradeTarget;if(!host)return;
 const button=$("startRemoteUpgrade");button.disabled=true;
 $("upgradeBuilderFeedback").textContent="Requesting remote upgrade…";
 try{
  const result=await api("/api/local/builders/upgrade",{runnerId:host.id});
  $("upgradeBuilderFeedback").textContent="Upgrade queued for "+host.name+" to "+result.targetVersion+
   ". Progress will update when the host reports its new version.";
  await load();
  const fresh=builders.find(item=>item.id===host.id)||host;
  startUpgradeWatch(fresh,result.targetVersion);
  $("upgradeBuilderFeedback").textContent="Upgrade queued · waiting for builder to claim the instruction…";
 }catch(e){
  $("upgradeBuilderFeedback").textContent=e.message;
  $("manualUpgradeSteps").hidden=false;
  button.disabled=false;
 }
});
let removeTarget=null;
let removeMode=null;
const removeStageNames={stopping:"Stopping runner",unregistering:"Unregistering from GitHub",cleaning:"Removing Software",controller:"Removing from Controller"};
const removalHelp={
 stopping:["Verify the GitHub runner has no active job.","Check the runner service on the host and stop it only when idle.","Retry removal after checking the host, or use Force remove if recovery is impossible."],
 unregistering:["Check the organization’s GitHub Actions runner inventory.","Reconnect the original GitHub organization to Main{Create} if authorization expired.","If the runner is offline and idle, unregister it through GitHub and retry removal."],
 cleaning:["Inspect the Main{Create} Host Service and runner on the machine.","If cleanup cannot finish, follow the documented uninstall procedure on the host.","Then use Force remove to revoke the controller enrollment; do not delete unrelated files."],
 controller:["Refresh the Builders list and inspect the removal audit.","Confirm the GitHub registration is absent.","If the builder still appears, reconcile or retry its removal."]
};
let removalTimer=null,removalSerial=0,removalBusy=false;
function stopRemovalPoll(){removalSerial++;if(removalTimer!==null)clearInterval(removalTimer);removalTimer=null;removalBusy=false;}
let removalConfirmationStep=1;
function setRemovalStep(step){
 removalConfirmationStep=step;
 $("removeBuilderIdentityStep").hidden=step!==1;
 $("removeBuilderPasswordStep").hidden=step!==2;
 $("removeBuilderProgress").hidden=step!==3;
 $("removeBuilderStepIndicator").hidden=false;
 for(const [index,id] of [[1,"removeBuilderStepOneLabel"],[2,"removeBuilderStepTwoLabel"],[3,"removeBuilderStepThreeLabel"]]){
  if(step===index)$(id).setAttribute("aria-current","step");
  else $(id).removeAttribute("aria-current");
 }
 $("continueRemoveBuilder").hidden=step!==1;
 $("backRemoveBuilder").hidden=step!==2;
 $("confirmRemoveBuilder").hidden=step!==2;
 $("cancelRemoveBuilder").textContent=step===3?"Close":"Cancel";
 syncRemoveConfirmation();
}
function progressMode(enabled){setRemovalStep(enabled?3:1);}
function renderRemovalProgress(result){
 if(result.stalled&&result.phase!=="failed"){
  const current=result.stages?.find(s=>s.status==="active");
  if(current)result={...result,stages:result.stages.map(s=>s.id===current.id?
   {...s,status:"failed",detail:"No active removal action was found. The workflow is stalled."}:s)};
 }
 const list=$("removeBuilderStages");list.replaceChildren();
 for(const id of ["stopping","unregistering","cleaning","controller"]){
  const stage=result.stages?.find(x=>x.id===id)||{status:"pending"};
  const row=el("li",undefined,"maincreate-removal-stage maincreate-removal-"+stage.status);
  const header=el("div",undefined,"maincreate-removal-stage-heading");
  header.append(el("span",({completed:"✓",active:"●",failed:"!",skipped:"–",pending:"○"})[stage.status]||"○","maincreate-removal-symbol"),
   el("strong",removeStageNames[id]),el("small",({completed:"Complete",active:"In progress",failed:"Failed",skipped:"Skipped",pending:"Pending"})[stage.status]||"Pending"));
  row.append(header);
  if(stage.status==="failed"){
   const details=el("details",undefined,"maincreate-removal-failure");details.open=true;
   details.append(el("summary","Failure details and manual recovery"));
   details.append(el("p",stage.detail||result.error||"The operation failed."));
   const instructions=el("ol");
   const help=id==="cleaning"&&result.mode==="remote"?
    ["The host was unreachable; local software was not removed.","When it becomes accessible, use the documented Main{Create} uninstall procedure or reimage it.","Verify GitHub registration is absent before re-enrolling."]:removalHelp[id];
   for(const step of help)instructions.append(el("li",step));
   details.append(instructions);row.append(details);
  }
  list.append(row);
 }
 const active=result.stages?.find(x=>x.status==="active");
 $("removeBuilderProgressHeadline").textContent=result.removed?"Removal complete":
  result.phase==="failed"?"Removal failed · action required":
  result.stalled?"Removal stalled · no active operation":
  "Removal in progress: "+(removeStageNames[active?.id]||"Checking state");
}
async function pollRemoval(serial){
 if(serial!==removalSerial||removalBusy||!removeDialog.open||!removeTarget)return;
 removalBusy=true;
 try{
  const result=await api("/api/local/builders/remove/status?id="+encodeURIComponent(removeTarget.id));
  if(serial!==removalSerial||!removeDialog.open)return;
  renderRemovalProgress(result);
  if(result.removed||result.phase==="failed"||result.stalled){stopRemovalPoll();await load();}
 }catch(e){
  if(serial===removalSerial&&removeDialog.open)$("removeBuilderProgressHeadline").textContent="Status unavailable · "+e.message;
 }finally{removalBusy=false;}
}
function startRemovalPoll(){
 stopRemovalPoll();const serial=removalSerial;
 pollRemoval(serial);
 removalTimer=setInterval(()=>pollRemoval(serial),2500);
}
function viewRemovalProgress(host){
 stopRemovalPoll();
 removeTarget=host;removeMode=host.decommission?.mode||"managed";
 $("removeBuilderFeedback").textContent="";
 $("removeBuilderExplanation").textContent="Builder: "+host.name+
  ". Showing the controller's recorded removal progress. Closing this window does not cancel removal.";
 progressMode(true);
 if(!removeDialog.open)removeDialog.showModal();
 startRemovalPoll();
}
function openRemoveDialog(host,mode){
  stopRemovalPoll();progressMode(false);
  removeTarget=host;removeMode=mode;
  const live=mode==="managed";
  $("removeBuilderName").value="";$("removeBuilderPassword").value="";
  $("removeBuilderNameReference").value=host.name;
  $("removeBuilderExplanation").textContent=
    "Builder: "+host.name+". "+(live?
      "Connected: Main{Create} will stop the idle GitHub runner, unregister it, uninstall its managed software, and revoke this builder's enrollment.":
      "Force removal: Main{Create} will unregister any idle GitHub runner and revoke controller access without uninstalling this machine. You must uninstall or reimage the host manually.")+
    " Active builds cannot be removed. This action cannot be undone.";
  $("removeBuilderFeedback").textContent=host.decommission?.error?.includes("unsupported action")||
    host.decommission?.error?.includes("upgrade")?
    "The installed Host Service is outdated. Run the current Main{Create} installer on the host to upgrade it while keeping enrollment, then retry.":"";
  $("confirmRemoveBuilder").disabled=true;
  removeDialog.showModal();
}
function syncRemoveConfirmation(){
 const named=!!removeTarget&&$("removeBuilderName").value===removeTarget.name;
 $("continueRemoveBuilder").disabled=!named;
 $("confirmRemoveBuilder").disabled=!named||!$("removeBuilderPassword").value||removalConfirmationStep!==2;
}
$("copyRemoveBuilderName").addEventListener("click",async()=>{
 if(!removeTarget)return;
 try{
  await navigator.clipboard.writeText(removeTarget.name);
  $("removeBuilderFeedback").textContent="Machine name copied.";
 }catch{
  $("removeBuilderFeedback").textContent="Clipboard unavailable. Select the name and copy it.";
 }
});
$("continueRemoveBuilder").addEventListener("click",()=>{
 if(removalConfirmationStep!==1||!removeTarget||
    $("removeBuilderName").value!==removeTarget.name)return;
 $("removeBuilderFeedback").textContent="";
 setRemovalStep(2);
 $("removeBuilderPassword").focus();
});
$("backRemoveBuilder").addEventListener("click",()=>{
 if(removalConfirmationStep!==2)return;
 $("removeBuilderPassword").value="";
 $("removeBuilderFeedback").textContent="";
 setRemovalStep(1);
 $("removeBuilderName").focus();
});
$("removeBuilderName").addEventListener("input",syncRemoveConfirmation);
$("removeBuilderPassword").addEventListener("input",syncRemoveConfirmation);
$("cancelRemoveBuilder").addEventListener("click",()=>removeDialog.close());
$("removeBuilderForm").addEventListener("submit",async(event)=>{
 event.preventDefault();if(!removeTarget||removalConfirmationStep!==2)return;
 const host=removeTarget,mode=removeMode;
 if($("removeBuilderName").value!==host.name||!$("removeBuilderPassword").value)return;
 const password=$("removeBuilderPassword").value;
 $("confirmRemoveBuilder").disabled=true;
 $("removeBuilderFeedback").textContent="Starting "+mode+" removal…";
 try{
  const result=await api("/api/local/builders/remove",{
    runnerId:host.id,confirmName:host.name,password,mode
  });
  $("removeBuilderPassword").value="";progressMode(true);
  if(result.removed){
    const output=$("builderRemovalInstructions");
    output.hidden=false;output.replaceChildren();
    output.append(el("strong",host.name+" removed from Main{Create}"));
    output.append(el("p","GitHub and controller access were removed. Local cleanup or reimaging remains your responsibility."));
    status("Remote removal completed for "+host.name+". Local cleanup is still required.");
  }else{
    status(host.name+": decommissioning "+(result.phase||"started")+". Follow status in the Builders table.");
  }
  await load();
  startRemovalPoll();
 }catch(e){
  $("removeBuilderFeedback").textContent=e.message;
  // A controller-side error may occur after removal was recorded. Show its
  // persisted timeline rather than leaving users at an obsolete confirmation.
  try{
   const persisted=await api("/api/local/builders/remove/status?id="+encodeURIComponent(host.id));
   if(persisted.phase||persisted.removed){
    progressMode(true);renderRemovalProgress(persisted);
    if(!persisted.removed&&persisted.phase!=="failed"&&!persisted.stalled)startRemovalPoll();
   }
  }catch{}
 }
 finally{syncRemoveConfirmation()}
});

function builderHealth(host,signals){
 const provision=hostActions.findLast(a=>a.runnerId===host.id&&a.type==="github-runner.provision");
 if(signals.host.level==="bad"||host.decommission?.phase==="failed"||host.upgrade?.phase==="failed"||
    (!host.githubRunnerName&&["failed","expired"].includes(provision?.status)))return "Failed";
 if(host.decommission||["queued","installing"].includes(host.upgrade?.phase)||
    signals.software.level!=="good"||signals.github.level!=="good"||signals.fabric.level!=="good")return "Degraded";
 return "Online";
}
// Reconcile inventory by stable IDs. Polling must never reset expanded details,
 // focused controls, or an in-progress label edit.
 function updateInventory(holder,table){
  const current=holder.querySelector("table");
  if(!current){holder.replaceChildren(table);return;}
  const body=current.tBodies[0],incoming=table.tBodies[0];
  const old=new Map(Array.from(body.rows,row=>[row.dataset.inventoryId,row]));
  let index=0;
  for(const next of Array.from(incoming.rows)){
   const row=old.get(next.dataset.inventoryId);
   if(!row){body.insertBefore(next,body.rows[index]||null);index++;continue;}
   old.delete(next.dataset.inventoryId);
   const freshCells=Array.from(next.cells);
   for(let i=0;i<freshCells.length;i++){
    const cell=row.cells[i],fresh=freshCells[i];
    if(cell.querySelector(".maincreate-runner-label-editor")||
       (holder.id==="githubRunners"&&i===5&&row.querySelector(".maincreate-runner-label-editor")))continue;
    if(cell.innerHTML===fresh.innerHTML)continue;
    const details=cell.querySelector("details"),newDetails=fresh.querySelector("details");
    if(details&&newDetails&&!details.classList.contains("maincreate-builder-action-menu")){
     const oldSummary=details.querySelector("summary"),newSummary=newDetails.querySelector("summary");
     if(oldSummary&&newSummary&&oldSummary.textContent!==newSummary.textContent)oldSummary.textContent=newSummary.textContent;
     const oldList=details.querySelector("ul"),newList=newDetails.querySelector("ul");
     if(oldList&&newList&&oldList.innerHTML!==newList.innerHTML)oldList.replaceWith(newList);
     const oldTags=cell.querySelector(".mc-software-tags"),newTags=fresh.querySelector(".mc-software-tags");
     if(oldTags&&newTags&&oldTags.innerHTML!==newTags.innerHTML)oldTags.replaceWith(newTags);
     continue;
    }
    if(details&&newDetails&&details.classList.contains("maincreate-builder-action-menu")){
     const panel=details.querySelector(".maincreate-builder-menu-panel"),newPanel=newDetails.querySelector(".maincreate-builder-menu-panel");
     if(panel&&newPanel&&panel.innerHTML!==newPanel.innerHTML)panel.replaceWith(newPanel);
     continue;
    }
    cell.replaceWith(fresh);
   }
   if(body.rows[index]!==row)body.insertBefore(row,body.rows[index]||null);
   index++;
  }
  for(const row of old.values())row.remove();
 }
 function renderBuilders(){
 const holder=$("runners-list");
 const search=$("builderSearch").value.toLowerCase().trim(),filter=$("builderStatus").value;
 const shown=builders.map(host=>{
  const signals=builderSignals(host);
  return {host,signals,health:builderHealth(host,signals)};
 }).filter(({host,health})=>(filter==="all"||filter===health.toLowerCase())&&
  (!search||[host.name,host.os,host.arch,...(host.packages||[]).map(p=>p.name)].join(" ").toLowerCase().includes(search)));
 if(!shown.length){holder.replaceChildren(el("p","No builders match this filter."));return}
 const table=el("table",undefined,"inventory-table"),head=el("tr");
 for(const label of ["Hostname","Platform","Build Host","Main{Create} Software","GitHub Registration","Fabric Jobs","Web Client","Toolchains","Status","Actions"])head.append(el("th",label));
 const thead=el("thead");thead.append(head);table.append(thead);const tbody=el("tbody");
 for(const {host,signals,health} of shown){
  const tr=el("tr");tr.dataset.inventoryId=host.id;
  tr.append(el("td",host.name),el("td",(host.os||"unknown")+" / "+(host.arch||"unknown")));
  for(const [kind,label,signal] of [["server","Build Host",signals.host],["tools","Main{Create} Software",signals.software],["github","GitHub Runner Registration",signals.github],["tools","Fabric Job Executor",signals.fabric]]){
   const cell=el("td");cell.append(statusSignal(kind,label,signal));tr.append(cell);
  }
  const web=el("td"),client=host.webClient;
  if(client?.status==="online"&&currentState(host)==="online"&&/^https:\/\/[a-zA-Z0-9.-]+:[0-9]{1,5}$/.test(client.address||"")){
   const link=el("a","Online · Open");link.href=client.address;link.target="_blank";link.rel="noopener noreferrer";link.title=client.address;web.append(link);
  }else{web.textContent=client?.status==="disabled"?"Disabled":client?.status==="error"?"Error":client?"Offline":"Unavailable";web.title=client?.error||client?.observedAt||"No web client report";}
  tr.append(web);
  const tools=el("td"),packages=host.packages||[];
  const software=packages.filter(p=>["arduino-cli","esp-idf","android-sdk","adb"].includes(p.name));
  const tags=el("div",undefined,"mc-software-tags");
  for(const pkg of software){
   const family=pkg.name==="adb"?"android-adb":pkg.name;
   const version=(pkg.version.match(/(?:^|[^0-9])(\d+\.\d+\.\d+)(?!\d)/)||[])[1];
   const tag=el("a",pkg.name+(version?" "+version:""),"mc-software-tag");
   tag.href="/marketplace?software="+encodeURIComponent(family)+"&builder="+encodeURIComponent(host.id)+
    (version?"&version="+encodeURIComponent(version):"");
   tag.title="View verified "+pkg.name+" installation";tags.append(tag);
  }
  const add=el("a","+ Software","mc-software-tag");
  add.href="/marketplace?builder="+encodeURIComponent(host.id);
  add.title="Install software on "+host.name;tags.append(add);
  tools.append(tags);
  if(packages.length){
   const details=el("details"),summary=el("summary",packages.length+" packages reported"),ul=el("ul");
   for(const pkg of packages)ul.append(el("li",pkg.name+" · "+pkg.version));
   details.append(summary,ul);tools.append(details);
  }
  tr.append(tools);
  tr.append(el("td",health));
  const controls=el("td");
  controls.replaceChildren();
  controls.classList.add("maincreate-builder-action-cell");
  const stage=builderStage(host);
  const menu=el("details",undefined,"maincreate-builder-action-menu");
  menu.addEventListener("toggle",()=>{if(menu.open)closeBuilderMenus(menu);});
  const trigger=el("summary","⋮","maincreate-builder-menu-trigger");
  trigger.setAttribute("aria-label","Actions for "+host.name);
  trigger.setAttribute("title","Builder actions");
  const panel=el("div",undefined,"maincreate-builder-menu-panel");
  panel.setAttribute("role","menu");

  if(stage==="setup-incomplete"){
   panel.append(menuAction("View setup progress",()=>openSetupProgress(host)));
   panel.append(menuAction("Retry GitHub registration",()=>requestRunnerSetup(host),
     currentState(host)!=="online"||!host.managedHost));
   panel.append(menuAction("Force remove",()=>openRemoveDialog(host,"remote"),false));
  }else if(stage==="healthy"){
   panel.append(menuAction("Validate runner",()=>validateBuilder(host)));
   panel.append(menuAction("Refresh Toolkit Labels",()=>refreshToolkitLabels(host)));
   if(host.os==="linux"&&["arm64","x64"].includes(host.arch))panel.append(menuAction("Upgrade Host Service",()=>openUpgradeDialog(host)));
   panel.append(menuAction("Remove runner",()=>openRemoveDialog(host,"managed")));
  }else if(stage==="unreachable"){
   panel.append(menuAction("Validate runner",()=>validateBuilder(host)));
   if(host.os==="linux"&&["arm64","x64"].includes(host.arch))panel.append(menuAction("Upgrade Host Service",()=>openUpgradeDialog(host)));
   panel.append(menuAction("Force remove",()=>openRemoveDialog(host,"remote")));
  }else if(stage==="removal-stalled"){
   panel.append(menuAction("View removal progress",()=>viewRemovalProgress(host)));
   panel.append(menuAction("Reconcile stalled removal",()=>reconcileRemoval(host)));
   if(host.os==="linux"&&["arm64","x64"].includes(host.arch))panel.append(menuAction("Upgrade Host Service",()=>openUpgradeDialog(host)));
   panel.append(menuAction("Validate runner",()=>validateBuilder(host)));
  }else if(stage==="removal-failed"){
   panel.append(menuAction("View removal failure",()=>viewRemovalProgress(host)));
   panel.append(menuAction("Validate runner",()=>validateBuilder(host)));
   if(host.os==="linux"&&["arm64","x64"].includes(host.arch))panel.append(menuAction("Upgrade Host Service",()=>openUpgradeDialog(host)));
   panel.append(menuAction("Retry removal",()=>openRemoveDialog(host,currentState(host)==="online"?"managed":"remote")));
   panel.append(menuAction("Force remove",()=>openRemoveDialog(host,"remote")));
  }else{
   panel.append(el("span",stage==="removing"?removalStatus(host):"Setup in progress","maincreate-builder-menu-disabled"));
   if(stage==="setting-up")panel.append(menuAction("View setup progress",()=>openSetupProgress(host)));
   if(stage==="removing"){
    panel.append(menuAction("View removal progress",()=>viewRemovalProgress(host)));
    panel.append(menuAction("Validate runner",()=>validateBuilder(host)));
   }
  }
  panel.append(menuAction("Provisioning history",()=>openProvisioningHistory(host)));
  menu.append(trigger,panel);controls.append(menu);
  tr.append(controls);tbody.append(tr);
 }
 table.append(tbody);updateInventory(holder,table);
}
function renderGithub(){
 const holder=$("githubRunners");
 if(!githubRunners.length){holder.textContent="No organization runners returned. Connect GitHub or check runner-management permissions.";return}
 const table=el("table",undefined,"inventory-table"),head=el("tr");
 for(const label of ["Runner","Platform","Status","Version","Labels","Manage"])head.append(el("th",label));
 const thead=el("thead");thead.append(head);table.append(thead);const tbody=el("tbody");
 for(const runner of githubRunners){
  const tr=el("tr");tr.dataset.inventoryId=String(runner.id);tr.append(el("td",runner.name),el("td",runner.os||"—"),
   el("td",runner.status+(runner.busy?" · Busy":"")));
  const version=runner.version||null,available=runner.availableVersion||null;
  const software=version?"v"+version:"Not reported";
  const update=runner.updateAvailable?" · Update available: v"+available:
    version&&available&&version===available?" · Current":"";
  tr.append(el("td",software+update));
  const labels=(runner.labels||[]).map(l=>l.name);
  const labelCell=el("td",labels.join(", ")),controls=el("td");
  if(builders.some(host=>host.githubRunnerName===runner.name)){
   const button=el("button","Edit labels","plain-button");button.type="button";
   button.addEventListener("click",()=>{
    const editor=el("div",undefined,"maincreate-runner-label-editor"),input=el("input",undefined,"maincreate-runner-label-input");
    input.type="text";input.setAttribute("aria-label","Custom labels for "+runner.name);
    input.value=(runner.labels||[]).filter(l=>l.type==="custom").map(l=>l.name).join(", ");
    const save=el("button","Save","plain-button"),cancel=el("button","Cancel","plain-button");
    const restore=()=>{labelCell.textContent=labels.join(", ");controls.replaceChildren(button)};
    cancel.addEventListener("click",restore);
    save.addEventListener("click",async()=>{
     const chosen=input.value.split(",").map(l=>l.trim()).filter(Boolean);
     save.disabled=true;
     try{
      await api("/api/local/builders/github-runners/labels",{runnerId:runner.id,runnerName:runner.name,labels:chosen});
      await load();status("GitHub runner labels saved.");
     }catch(e){status("Unable to save labels: "+e.message);save.disabled=false}
    });
    input.addEventListener("keydown",event=>{
     if(event.key==="Escape")restore();
     if(event.key==="Enter"){event.preventDefault();save.click();}
    });
    editor.append(input,save,cancel);labelCell.replaceChildren(editor);controls.replaceChildren();input.focus();
   });controls.append(button);
  }
  tr.append(labelCell,controls);tbody.append(tr);
 }
 table.append(tbody);updateInventory(holder,table);
}
let loadSerial=0;
async function load(){
 const serial=++loadSerial;
 const overview=await api("/api/local/overview");
 const [history,listing]=await Promise.allSettled([api("/api/local/builders/actions"),api("/api/local/builders/github-runners")]);
 if(serial!==loadSerial)return;
 csrf=overview.csrf;$("username").textContent=overview.username||"administrator";
 const previous=new Map(builders.map(host=>[host.id,host]));
 builders=(overview.runners?.items||[]).map(host=>{const old=previous.get(host.id);if(!old)return host;for(const key of Object.keys(old))if(!(key in host))delete old[key];return Object.assign(old,host);});
 if(history.status==="fulfilled")hostActions=history.value.actions||[];
 if(listing.status==="fulfilled"){githubRunners=listing.value.runners||[];renderGithub();}
 else if(!$("githubRunners").querySelector("table"))$("githubRunners").textContent=listing.reason.message;
 renderBuilders();
}
const dialog=$("addBuilderDialog");
const setupStageNames={
 connection:"Connecting to machine",
 enrollment:"Enrolling Host Service",
 installation:"Installing GitHub runner",
 registration:"Registering with GitHub",
 online:"Verifying runner online"
};
const setupRecovery={
 connection:["Check that the host is powered on and reachable over SSH.","Verify the hostname/IP, local Linux credentials and confirmed SSH fingerprint.","Correct the connection details and retry pairing."],
 enrollment:["Verify that the Main{Create} Host Service is installed and running.","Confirm the host can reach the controller over HTTPS.","Check Host Service logs, then retry enrollment only if no previous enrollment exists."],
 installation:["Inspect the Host Service logs and the latest provisioning action.","Verify the builder has network access to GitHub and sufficient disk space.","When the host is online, use Retry GitHub registration from the Builders menu."],
 registration:["Check the organization's GitHub Actions runner-management permission.","Verify the runner was registered under the intended organization.","Reconnect GitHub in Settings if authorization expired, then retry registration."],
 online:["In GitHub organization settings, inspect the registered runner's status.","Check the GitHub runner service on the build machine.","Wait for the runner to report online or restart its service; do not create a duplicate registration."]
};
let setupHostId=null,setupName=null,setupPollTimer=null,setupPollSerial=0,setupPollBusy=false,setupStartedAt=0,setupFailed=null;
function stopSetupPoll(){
 setupPollSerial++;
 if(setupPollTimer!==null)clearInterval(setupPollTimer);
 setupPollTimer=null;setupPollBusy=false;
}
function setupProgressMode(enabled){
 $("addBuilderProgress").hidden=!enabled;
 for(let i=1;i<=3;i++)$("builderStep"+i).hidden=enabled||i!==step;
 const progress=dialog.querySelector(".maincreate-builder-progress");
 if(progress)progress.hidden=enabled;
 $("backBuilder").hidden=enabled||step===1;
 $("nextBuilder").hidden=enabled||step===3;
 $("pairHost").hidden=enabled||step!==3;
 $("cancelBuilder").textContent=enabled?"Close":"Cancel";
}
function renderSetupTimeline(stages,headline){
 const holder=$("addBuilderStages");holder.replaceChildren();
 for(const id of ["connection","enrollment","installation","registration","online"]){
  const stage=stages.find(item=>item.id===id)||{id,status:"pending"};
  const item=el("li",undefined,"maincreate-removal-stage maincreate-removal-"+stage.status);
  const heading=el("div",undefined,"maincreate-removal-stage-heading");
  heading.append(el("span",({completed:"✓",active:"●",failed:"!",pending:"○"})[stage.status]||"○","maincreate-removal-symbol"),
   el("strong",setupStageNames[id]),el("small",({completed:"Complete",active:"In progress",failed:"Failed",pending:"Pending"})[stage.status]||"Pending"));
  item.append(heading);
  if(stage.status==="failed"){
   const details=el("details",undefined,"maincreate-removal-failure");details.open=true;
   details.append(el("summary","Failure details and recovery"));
   details.append(el("p",stage.detail||"The current setup step could not complete."));
   const steps=el("ol");for(const instruction of setupRecovery[id])steps.append(el("li",instruction));
   details.append(steps);item.append(details);
  }
  holder.append(item);
 }
 $("addBuilderProgressHeadline").textContent=headline;
}
function setupTimeline(stage,failed=null,detail=null){
 const names=["connection","enrollment","installation","registration","online"];
 const index=names.indexOf(stage);
 return names.map((id,i)=>({id,status:i<index?"completed":i===index?(failed?"failed":"active"):"pending",
  detail:i===index?detail:null}));
}
function setupFailure(stage,message){
 setupFailed={stage,message};
 renderSetupTimeline(setupTimeline(stage,true,message),"Builder setup needs attention · "+setupStageNames[stage]);
 stopSetupPoll();
}
async function pollSetupProgress(serial){
 if(serial!==setupPollSerial||setupPollBusy||!dialog.open||!setupHostId)return;
 setupPollBusy=true;
 try{
  // Use independently persisted host state, action results and GitHub inventory.
  const overview=await api("/api/local/overview");
  if(serial!==setupPollSerial||!dialog.open)return;
  const host=overview.runners?.items?.find(r=>r.id===setupHostId);
  if(!host){setupFailure("enrollment","The controller no longer has this builder enrollment.");return;}
  const recent=await api("/api/local/builders/actions?runnerId="+encodeURIComponent(setupHostId));
  if(serial!==setupPollSerial||!dialog.open)return;
  const action=(recent.actions||[]).filter(a=>a.runnerId===setupHostId&&a.type==="github-runner.provision").at(-1);
  const live=host.lastSeen&&Date.now()-Date.parse(host.lastSeen)<120000;
  const timedOut=Date.now()-setupStartedAt>10*60*1000;
  if(action?.status==="failed"||action?.status==="expired"){
   setupFailure(action.status==="expired"?"installation":"installation",
    action.message||"The GitHub runner provisioning action "+action.status+".");return;
  }
  if(!host.managedHost){
   if(timedOut)setupFailure("enrollment","The controller did not confirm enrollment within ten minutes.");
   else renderSetupTimeline(setupTimeline("enrollment"),"Waiting for Host Service enrollment…");
   return;
  }
  if(!action&&!host.githubRunnerName){
   setupFailure("registration","Host enrolled, but runner registration was not queued. Review the GitHub connection and retry registration.");return;
  }
  if(!host.githubRunnerName){
   if(timedOut){
    setupFailure(action?.status==="claimed"?"installation":"registration",
     "Setup did not complete within ten minutes. Check the latest host action and GitHub settings before retrying.");return;
   }
   const stage="installation";
   renderSetupTimeline(setupTimeline(stage),action?.status==="claimed"?
    "Installing and registering runner on "+host.name+"…":"Runner setup queued · waiting for builder to claim the action…");
   return;
  }
  let runners;
  try{
   const inventory=await api("/api/local/builders/github-runners");
   runners=inventory.runners||[];
  }catch(e){
   renderSetupTimeline(setupTimeline("online"),"GitHub verification unavailable · retrying: "+e.message);
   return;
  }
  if(serial!==setupPollSerial||!dialog.open)return;
  const github=runners.find(r=>r.name===host.githubRunnerName);
  if(!github){
   if(timedOut){setupFailure("registration","The runner did not appear in GitHub within ten minutes.");return;}
   renderSetupTimeline(setupTimeline("registration"),"Waiting for GitHub runner inventory to confirm registration…");
  }else if(github.status!=="online"||!live){
   if(timedOut){setupFailure("online","The runner was registered but did not become online with a fresh heartbeat.");return;}
   renderSetupTimeline(setupTimeline("online"),"Runner registered · waiting for online status and Host Service heartbeat…");
  }else{
   renderSetupTimeline(["connection","enrollment","installation","registration","online"].map(id=>({id,status:"completed"})),
    host.name+" is online and ready.");
   stopSetupPoll();
   await load();
   // Leave success visible briefly? The setup is complete; return to inventory.
   dialog.close();status(host.name+" · Builder setup completed and GitHub runner is online.");
   return;
  }
  if(timedOut){
   const active=github?"online":host.githubRunnerName?"registration":"installation";
   setupFailure(active,"Setup verification timed out. Inspect the host and GitHub status, then retry the failed step.");
  }
 }catch(e){
  if(serial===setupPollSerial&&dialog.open)
   $("addBuilderProgressHeadline").textContent="Unable to read builder status · "+e.message+" · retrying…";
 }finally{setupPollBusy=false;}
}
function watchSetup(host){
 stopSetupPoll();
 setupHostId=host.id;setupName=host.name;setupStartedAt=Date.now();setupFailed=null;
 setupProgressMode(true);
 const serial=setupPollSerial;
 pollSetupProgress(serial);
 setupPollTimer=setInterval(()=>pollSetupProgress(serial),4000);
}
function openSetupProgress(host){
 if(dialog.open)return;
 platform="linux-arm64";method="manual";step=3;pairing=false;
 setupHostId=host.id;setupName=host.name;setupStartedAt=Date.now();
 setupProgressMode(true);
 dialog.showModal();
 watchSetup(host);
}

function chosenHost(){return method==="manual"?$("hostAddress").value.trim():selectedDiscoveryHost;}
function clearIdentity(){
 identitySerial++;fingerprint=null;verifiedHost=null;
 $("confirmFingerprint").checked=false;$("hostFingerprint").textContent="";
 $("pairHost").disabled=true;
}
function hideDiscovery(){
 scanActive=false;scanSerial++;
 clearTimeout(scanTimer);clearInterval(scanClock);scanTimer=null;scanClock=null;
 if(scanRequest){scanRequest.abort();scanRequest=null;}
}
function scanStatusText(){
 if(!scanActive)return;
 const remaining=Math.max(0,Math.ceil((scanDeadline-Date.now())/1000));
 if(!remaining){hideDiscovery();$("discoveryStatus").textContent="Five-minute discovery window ended. Select Scan again or use Manual.";return;}
 const count=scanLastHosts.size;
 $("discoveryStatus").textContent="Scanning · "+count+" host"+(count===1?"":"s")+" seen · "+Math.floor(remaining/60)+":"+String(remaining%60).padStart(2,"0")+" left";
}
function renderDiscovered(){
 const box=$("discoveredHosts");box.replaceChildren();
 const hosts=[...scanLastHosts.values()].sort((a,b)=>String(a.name).localeCompare(String(b.name))).slice(0,50);
 if(!hosts.length){
  const tr=el("tr"),cell=el("td","Searching this network. If your Pi is on a different VLAN, use Manual.");
  cell.colSpan=3;tr.append(cell);box.append(tr);return;
 }
 for(const host of hosts){
  const tr=el("tr"),addr=host.address||host.hostname;
  const choose=el("button",selectedDiscoveryHost===addr?"Selected":"Select","plain-button");
  choose.type="button";choose.setAttribute("aria-pressed",String(selectedDiscoveryHost===addr));
  choose.addEventListener("click",()=>{
   selectedDiscoveryHost=addr;clearIdentity();renderDiscovered();
   $("selectedHost").textContent="Selected: "+host.name+" · "+addr;
   pairStatus("Enter the host login and continue to fingerprint verification.");
  });
  tr.append(el("td",host.name),el("td",addr));
  const cell=el("td");cell.append(choose);tr.append(cell);box.append(tr);
 }
}
async function scanOnce(serial){
 if(!scanActive||serial!==scanSerial||!dialog.open||step!==2||method!=="discovery")return;
 if(Date.now()>=scanDeadline){scanStatusText();return;}
 const abort=new AbortController();scanRequest=abort;
 try{
  const result=await api("/api/local/builders/discover",undefined,abort.signal);
  if(!scanActive||serial!==scanSerial||step!==2||method!=="discovery")return;
  for(const host of result.hosts||[]){
   if(typeof host.hostname!=="string"||!host.hostname||Number(host.port)!==22)continue;
   const addr=host.address||host.hostname;
   scanLastHosts.set(addr,{name:host.name||host.hostname,hostname:host.hostname,address:host.address||null});
  }
  renderDiscovered();
  if(result.warning)pairStatus(result.warning);
 }catch(e){
  if(scanActive&&serial===scanSerial&&e.name!=="AbortError")pairStatus("Discovery is unavailable from this controller network. Manual pairing still works.");
 }finally{
  if(scanRequest===abort)scanRequest=null;
  if(scanActive&&serial===scanSerial){
   scanStatusText();
   if(scanActive)scanTimer=setTimeout(()=>scanOnce(serial),SCAN_INTERVAL_MS);
  }
 }
}
function startDiscovery(){
 hideDiscovery();
 scanActive=true;scanDeadline=Date.now()+SCAN_MAX_MS;
 const serial=scanSerial;scanLastHosts=new Map();
 $("discoveryStatus").textContent="Starting network discovery…";
 renderDiscovered();scanClock=setInterval(scanStatusText,1000);
 scanOnce(serial);
}
function activateTabs(buttons,active,attribute){
 for(const button of buttons){
  const on=button.dataset[attribute]===active;
  button.setAttribute("aria-selected",String(on));button.tabIndex=on?0:-1;
 }
}
function activatePlatform(value,focus=false){
 platform=value;
 const tabs=[...document.querySelectorAll(".maincreate-os-tabs [role=tab]")];
 activateTabs(tabs,value,"platform");
 for(const tab of tabs)$(tab.getAttribute("aria-controls")).hidden=tab.dataset.platform!==value;
 if(focus)tabs.find(t=>t.dataset.platform===value)?.focus();
 $("nextBuilder").disabled=!isSupportedLinuxPlatform(value);
 if(!isSupportedLinuxPlatform(value))pairStatus("Coming soon: this platform cannot yet be enrolled through the native installer.");
 else pairStatus("");
}
function activateMethod(value,focus=false){
 if(value===method&&scanActive)return;
 method=value;clearIdentity();
 const tabs=[...document.querySelectorAll(".maincreate-connect-tabs [role=tab]")];
 activateTabs(tabs,value,"method");
 $("connectManual").hidden=value!=="manual";
 $("connectDiscovery").hidden=value!=="discovery";
 if(focus)tabs.find(t=>t.dataset.method===value)?.focus();
 pairStatus("");
 if(value==="discovery")startDiscovery();else hideDiscovery();
}
function showStep(number){
 if(number!==2||method!=="discovery")hideDiscovery();
 step=number;
 for(let i=1;i<=3;i++)$("builderStep"+i).hidden=i!==number;
 for(const label of dialog.querySelectorAll("[data-step-indicator]")){
  if(Number(label.dataset.stepIndicator)===number)label.setAttribute("aria-current","step");
  else label.removeAttribute("aria-current");
 }
 $("backBuilder").hidden=number===1;
 $("nextBuilder").hidden=number===3;
 $("pairHost").hidden=number!==3;
 $("nextBuilder").disabled=number===1&&!isSupportedLinuxPlatform(platform);
 $("nextBuilder").textContent=number===1?"Next: Connect":"Verify identity";
 $("cancelBuilder").textContent="Cancel";
 pairStatus("");
}
function openDialog(){
 if(dialog.open)return;
 stopSetupPoll();setupHostId=null;setupFailed=null;setupProgressMode(false);
 platform="linux-arm64";method="manual";step=1;selectedDiscoveryHost=null;pairing=false;
 clearIdentity();hideDiscovery();scanLastHosts=new Map();
 $("hostAddress").value="";$("hostUsername").value="";$("hostPassword").value="";
 $("selectedHost").textContent="No host selected.";
 $("installCommand").textContent=installCommandFor("linux-arm64");
 $("installCommandX64").textContent=installCommandFor("linux-x64");
 $("upgradeBuilderCommand").textContent=$("installCommand").textContent;
 activatePlatform(platform);activateMethod("manual");showStep(1);
 dialog.showModal();
 $("platform-linux-arm64").focus();
}
function closeDialog(){if(!pairing&&dialog.open)dialog.close();}
dialog.addEventListener("close",()=>{
 stopSetupPoll();setupProgressMode(false);setupHostId=null;
 hideDiscovery();clearIdentity();$("hostPassword").value="";pairing=false;
});
dialog.addEventListener("cancel",event=>{
 if(pairing)event.preventDefault();
});
dialog.addEventListener("click",event=>{
 if(pairing||event.target!==dialog)return;
 const rect=dialog.getBoundingClientRect();
 if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)closeDialog();
});
$("addBuilder").addEventListener("click",openDialog);
$("closeBuilder").addEventListener("click",closeDialog);
$("cancelBuilder").addEventListener("click",closeDialog);
$("refreshToolkitLabels").addEventListener("click",()=>refreshToolkitLabels());
$("refresh").addEventListener("click",()=>load().catch(e=>status(e.message)));
$("builderSearch").addEventListener("input",renderBuilders);
$("builderStatus").addEventListener("change",renderBuilders);
function tabKeyboard(event,tabs,choose){
 const keys=["ArrowRight","ArrowLeft","Home","End"];if(!keys.includes(event.key))return;
 event.preventDefault();const index=tabs.indexOf(event.currentTarget);
 const next=event.key==="Home"?0:event.key==="End"?tabs.length-1:
   (index+(event.key==="ArrowRight"?1:-1)+tabs.length)%tabs.length;
 choose(tabs[next].dataset[tabs[next].dataset.platform?"platform":"method"],true);
}
for(const tab of dialog.querySelectorAll(".maincreate-os-tabs [role=tab]")){
 tab.addEventListener("click",()=>activatePlatform(tab.dataset.platform));
 tab.addEventListener("keydown",event=>tabKeyboard(event,[...document.querySelectorAll(".maincreate-os-tabs [role=tab]")],activatePlatform));
}
for(const tab of dialog.querySelectorAll(".maincreate-connect-tabs [role=tab]")){
 tab.addEventListener("click",()=>activateMethod(tab.dataset.method));
 tab.addEventListener("keydown",event=>tabKeyboard(event,[...document.querySelectorAll(".maincreate-connect-tabs [role=tab]")],activateMethod));
}
for(const id of ["hostAddress","hostUsername","hostPassword"])$(id).addEventListener("input",clearIdentity);
for(const buttonId of ["copyInstallCommand","copyInstallCommandX64"]){
 $(buttonId).addEventListener("click",async()=>{
  const command=buttonId==="copyInstallCommandX64"?"installCommandX64":"installCommand";
  try{await navigator.clipboard.writeText($(command).textContent.trim());pairStatus("Installation command copied.")}
  catch{pairStatus("Clipboard unavailable; select and copy the command.")}
 });
}
$("restartDiscovery").addEventListener("click",()=>{
 if(method==="discovery"&&step===2){startDiscovery();pairStatus("");}
});
$("backBuilder").addEventListener("click",()=>{
 if(pairing)return;
 if(step===3){clearIdentity();showStep(2);if(method==="discovery")startDiscovery();}
 else if(step===2)showStep(1);
});
$("nextBuilder").addEventListener("click",async()=>{
 if(step===1){if(!isSupportedLinuxPlatform(platform))return;showStep(2);if(method==="discovery")startDiscovery();return;}
 if(step!==2||pairing)return;
 const host=chosenHost(),username=$("hostUsername").value.trim(),password=$("hostPassword").value;
 if(!host){pairStatus(method==="manual"?"Enter a hostname or IP address.":"Select a discovered machine, or switch to Manual.");return;}
 if(!username||!password){pairStatus("Enter the local Linux username and password.");return;}
 const serial=++identitySerial,button=$("nextBuilder");button.disabled=true;
 pairStatus("Reading SSH host fingerprint for "+host+" (credentials have not been sent)…");
 try{
  const result=await api("/api/local/builders/fingerprint?host="+encodeURIComponent(host));
  if(serial!==identitySerial||!dialog.open||step!==2||host!==chosenHost())return;
  fingerprint=result.fingerprint;verifiedHost=host;
  $("verifyHostAddress").textContent=host;
  $("hostFingerprint").textContent=fingerprint;
  $("confirmFingerprint").checked=false;$("pairHost").disabled=true;
  showStep(3);
 }catch(e){if(serial===identitySerial)pairStatus(e.message)}
 finally{button.disabled=false;}
});
$("confirmFingerprint").addEventListener("change",()=>{$("pairHost").disabled=!$("confirmFingerprint").checked;});
$("pairHost").addEventListener("click",async()=>{
 const host=chosenHost(),username=$("hostUsername").value.trim(),password=$("hostPassword").value;
 if(pairing||step!==3||!fingerprint||verifiedHost!==host||!$("confirmFingerprint").checked)return;
 if(!username||!password){pairStatus("Your local Linux credentials are required.");return;}
 pairing=true;const button=$("pairHost");button.disabled=true;
 setupHostId=null;setupName=host;setupStartedAt=Date.now();
 setupProgressMode(true);
 renderSetupTimeline(setupTimeline("connection"),"Connecting to "+host+" and verifying SSH identity…");
 $("backBuilder").disabled=true;$("cancelBuilder").disabled=true;$("closeBuilder").disabled=true;
 pairStatus("Pairing "+host+" over SSH and requesting runner registration…");
 try{
  const result=await api("/api/local/builders/pair",{host,username,password,fingerprint,confirmFingerprint:true});
  $("hostPassword").value="";
  setupHostId=result.runner.id;
  setupProgressMode(true);
  renderSetupTimeline(setupTimeline("installation"),"Host enrolled · preparing GitHub runner setup…");
  if(!result.provisioning){setupFailure("registration",result.provisioningError||"GitHub registration could not be queued.");}
  else watchSetup(result.runner);
  await load();
  status(result.provisioning?result.runner.name+" Host Service paired; GitHub runner installation and registration queued. Not ready until Online.":
   result.runner.name+" Host Service paired; GitHub runner setup needs attention: "+(result.provisioningError||"retry from Builders when online."));
 }catch(e){
  pairStatus(e.message);
  setupProgressMode(true);
  setupFailure("connection",e.message);
 }
 finally{pairing=false;button.disabled=!$("confirmFingerprint").checked;
  $("backBuilder").disabled=false;$("cancelBuilder").disabled=false;$("closeBuilder").disabled=false;
  $("hostPassword").value="";
 }
});
if(new URLSearchParams(location.search).get("add")==="1")openDialog();
load().catch(e=>status(e.message));
let polling=false;
setInterval(async()=>{if(document.hidden||dialog.open||polling)return;polling=true;try{await load();}catch{}finally{polling=false;}},10000);
