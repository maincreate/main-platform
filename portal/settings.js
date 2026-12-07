"use strict";
const $=id=>document.getElementById(id);
let csrf=null;
let loggingRevision=0;
const appearance = maincreateAppearance;
const appearanceMode = $("appearanceMode");
const lightTemplate = $("lightTemplate");
const darkTemplate = $("darkTemplate");
const customTemplate = $("customTemplate");
const appearanceStatus = $("appearanceStatus");

function renderAppearance(editorId = customTemplate.value) {
 const {mode, light, dark, templates} = appearance.read();
 const options = [...Object.entries(appearance.presets), ...templates.map(({id, name}) => [id, name])];
 appearanceMode.value = mode;
 lightTemplate.replaceChildren(...options.map(([id, name]) => new Option(name, id)));
 darkTemplate.replaceChildren(...options.map(([id, name]) => new Option(name, id)));
 lightTemplate.value = light;
 darkTemplate.value = dark;
 customTemplate.replaceChildren(new Option("New template", ""), ...templates.map(({id, name}) => new Option(name, id)));
 customTemplate.value = templates.some(template => template.id === editorId) ? editorId : "";
}

function editTemplate() {
 const selected = appearance.read().templates.find(template => template.id === customTemplate.value);
 $("templateName").value = selected?.name ?? "";
 for (const color of appearance.colors) {
  const input = $("theme-" + color);
  input.value = selected?.[color] ?? input.defaultValue;
 }
 $("deleteTemplate").hidden = !selected;
}

function saveAppearance(next, message, editorId) {
 try {
  appearance.save(next);
 } catch {
  renderAppearance();
  appearanceStatus.textContent = "This browser could not save the appearance settings.";
  return false;
 }
 renderAppearance(editorId);
 appearanceStatus.textContent = message;
 return true;
}

for (const [input, field] of [[appearanceMode, "mode"], [lightTemplate, "light"], [darkTemplate, "dark"]]) {
 input.addEventListener("change", () => saveAppearance({...appearance.read(), [field]: input.value}, "Appearance saved."));
}
customTemplate.addEventListener("change", editTemplate);
$("appearanceForm").addEventListener("submit", event => {
 event.preventDefault();
 const name = $("templateName").value.trim();
 if (!name) {
  appearanceStatus.textContent = "Enter a template name.";
  $("templateName").focus();
  return;
 }
 const palette = Object.fromEntries(appearance.colors.map(color => [color, $("theme-" + color).value]));
 if (["text", "accent"].some(color => ["bg", "surface"].some(surface => appearance.contrast(palette[color], palette[surface]) < 4.5))) {
  appearanceStatus.textContent = "Use text and accent colors with at least 4.5:1 contrast against the canvas and surface.";
  return;
 }
 const id = customTemplate.value || "custom-" + crypto.randomUUID();
 const current = appearance.read();
 const template = {id, name, ...palette};
 const templates = customTemplate.value
  ? current.templates.map(item => item.id === id ? template : item)
  : [...current.templates, template];
 if (saveAppearance({...current, templates}, "Template saved. Assign it to light or dark mode above.", id)) editTemplate();
});
$("deleteTemplate").addEventListener("click", () => {
 const id = customTemplate.value;
 const current = appearance.read();
 const next = {
  ...current,
  light: current.light === id ? appearance.defaults.light : current.light,
  dark: current.dark === id ? appearance.defaults.dark : current.dark,
  templates: current.templates.filter(template => template.id !== id),
 };
 if (saveAppearance(next, "Template deleted. Any slot using it returned to its default.", "")) editTemplate();
});
window.addEventListener("storage", () => { renderAppearance(); editTemplate(); });
renderAppearance();
editTemplate();
async function api(path,payload){
 const opts={credentials:"same-origin",cache:"no-store"};
 if(payload!==undefined){
  opts.method="POST";
  opts.headers={"content-type":"application/json","x-maincreate-csrf":csrf};
  opts.body=JSON.stringify(payload);
 }
 const response=await fetch(path,opts);
 if(response.status===401){location.replace("/setup");throw Error("Sign in required");}
 const result=await response.json().catch(()=>({}));
 if(!response.ok)throw Error(result.error||"Unable to complete request");
 return result;
}
async function load(){
 try{
  const d=await api("/api/local/overview");
  csrf=d.csrf;$("username").textContent=d.username||"administrator";
  $("githubState").textContent=d.github?.identityConnected&&d.github?.organization?
   "Connected to "+d.github.organization+" as @"+(d.github.login||"GitHub user"):
   d.github?.authorizationExpired?"Authorization expired — reconnect required":
   d.github?.identityConnected?"Account linked, no organization selected":"Not connected";
  await loadRemoteLogging();
  await loadStorage();
  await loadRepositoryPreferences();
  await loadApprovalPreferences();
  await loadDeploymentDelegation();
  await refreshAiConnection(true);
  $("executionStatus").textContent=(d.jobs?.pending||0)+
   " job(s) awaiting review. Each job requires explicit approval; track progress in Builders & Jobs.";
 }catch(e){$("notice").textContent=e.message;}
}
$("passwordForm").addEventListener("submit",async event=>{
 event.preventDefault();
 const password=$("nextPassword").value;
 if(password!==$("confirmNextPassword").value){$("notice").textContent="New passwords do not match.";return;}
 try{
  await api("/api/local/account/password",{currentPassword:$("currentPassword").value,newPassword:password});
  location.replace("/setup");
 }catch(e){$("notice").textContent=e.message;}
});
load();

async function loadRepositoryPreferences(){
 const preferences=await api("/api/local/github/repository/preferences");
 $("defaultVisibility").value=preferences.defaultVisibility||"private";
 const list=$("repoRequests");list.replaceChildren();
 if(!preferences.requests?.length){const p=document.createElement("p");p.textContent="No repository requests.";list.append(p);return;}
 for(const request of preferences.requests){
  const row=document.createElement("div");row.className="maincreate-approval-row";
  const detail=document.createElement("div"),label=document.createElement("strong"),meta=document.createElement("small");
  label.textContent=request.organization+"/"+request.name+" · "+request.visibility;
  meta.textContent=request.status+" · "+request.source+" · "+new Date(request.requestedAt).toLocaleString();
  detail.append(label,meta);row.append(detail);
  if(request.status==="pending"){
    const actions=document.createElement("div");actions.className="maincreate-approval-actions";
    for(const [decision,title] of [["approve","Approve"],["reject","Reject"]]){
      const button=document.createElement("button");button.type="button";button.className="plain-button";button.textContent=title;
      button.addEventListener("click",async()=>{
        const summary=request.organization+"/"+request.name+" ("+request.visibility+")";
        if(!confirm((decision==="approve"?"Create ":"Reject ")+summary+"?"))return;
        button.disabled=true;
        try{
          await api("/api/local/github/repository/requests/decision",{
           requestId:request.id,decision,organization:request.organization,
           name:request.name,visibility:request.visibility});
          $("visibilityNotice").textContent="Request "+decision+"d: "+summary;
          await loadStorage();
  await loadRepositoryPreferences();
        }catch(e){$("visibilityNotice").textContent=e.message;button.disabled=false;}
      });
      actions.append(button);
    }
    row.append(actions);
  }
  if(request.status==="created"&&request.result?.url){
    const a=document.createElement("a");a.href=request.result.url;a.target="_blank";a.rel="noopener noreferrer";
    a.className="quiet-link";a.textContent="Open repository";row.append(a);
  }
  list.append(row);
 }
}
$("visibilityForm").addEventListener("submit",async event=>{
 event.preventDefault();
 const button=event.currentTarget.querySelector("button");button.disabled=true;
 try{
  const result=await api("/api/local/github/repository/preferences",{defaultVisibility:$("defaultVisibility").value});
  $("visibilityNotice").textContent="Default visibility saved: "+result.defaultVisibility+".";
 }catch(e){$("visibilityNotice").textContent=e.message;}
 finally{button.disabled=false;}
});
$("refreshRepoRequests").addEventListener("click",()=>loadRepositoryPreferences().catch(e=>$("visibilityNotice").textContent=e.message));

async function loadApprovalPreferences(){
 const config=await api("/api/local/approval-settings");
 $("buildApproval").value=config.buildApproval==="automatic"?"1":"0";
 renderApprovalPreference();
}
function renderApprovalPreference(){
 const auto=$("buildApproval").value==="1";
 $("buildApprovalLabel").textContent=auto?"Build without asking":"Ask before starting";
 $("buildApprovalExplanation").textContent=auto?
  "Approved ESP-IDF build profiles may start automatically when requested through Main{Create}. Flashing still requires approval.":
  "Main{Create} waits for your approval before starting its managed build jobs.";
}
$("buildApproval").addEventListener("input",renderApprovalPreference);
$("approvalForm").addEventListener("submit",async event=>{
 event.preventDefault();
 const button=event.currentTarget.querySelector("button");button.disabled=true;
 try{
  const buildApproval=$("buildApproval").value==="1"?"automatic":"review";
  await api("/api/local/approval-settings",{buildApproval,flashApproval:"always"});
  $("approvalNotice").textContent="Saved. Firmware flashing will continue to require separate approval.";
 }catch(e){$("approvalNotice").textContent=e.message;}
 finally{button.disabled=false;}
});
async function loadDeploymentDelegation(){
 const data=await api("/api/local/deployment-delegation");
 const select=$("delegationDevice"),previous=select.value;
 select.replaceChildren();
 const placeholder=document.createElement("option");
 placeholder.value="";placeholder.textContent="Select connected ESP32-S3";select.append(placeholder);
 for(const d of data.available_devices||[]){
  const o=document.createElement("option");o.value=d.mac;
  o.textContent=d.name+" · "+d.mac+" · "+d.runner;
  select.append(o);
 }
 if((data.available_devices||[]).some(d=>d.mac===(data.mac||previous))){
  select.value=data.mac||previous;
 }else if((data.available_devices||[]).length===1){
  select.value=data.available_devices[0].mac;
 }
 $("delegationState").textContent=data.active?
   "Authorized for "+data.repository+" on "+data.mac+
   " until "+new Date(data.expires_at).toLocaleString()+". Commands from the connected ChatGPT MCP app can queue an approved flash.":
   "Remote device writes are disabled. Normal portal approval is still required.";
 $("revokeDelegation").disabled=!data.enabled;
}
$("delegationForm").addEventListener("submit",async event=>{
 event.preventDefault();
 const button=$("enableDelegation");
 if(!window.confirm("Allow the connected ChatGPT MCP client to flash the selected ESP32-S3 without another portal approval until this permission expires? Every flash will still verify the source, backup, target and security state."))return;
 button.disabled=true;
 try{
  await api("/api/local/deployment-delegation",{
   enabled:true,repository:"BuilderBench/esp32-expression",
   mac:$("delegationDevice").value,
   expires_days:Number($("delegationDuration").value),
   password:$("delegationPassword").value
  });
  $("delegationPassword").value="";
  $("delegationNotice").textContent="Device-scoped authorization enabled.";
  await loadDeploymentDelegation();
 }catch(e){$("delegationNotice").textContent=e.message;}
 finally{button.disabled=false;}
});
$("revokeDelegation").addEventListener("click",async()=>{
 const password=window.prompt("Administrator password required to revoke remote flash access");
 if(!password)return;
 try{
  await api("/api/local/deployment-delegation",{enabled:false,password});
  $("delegationNotice").textContent="Remote device-write permission revoked.";
  await loadDeploymentDelegation();
 }catch(e){$("delegationNotice").textContent=e.message;}
});
$("resetForm").addEventListener("submit",async event=>{
 event.preventDefault();
 const password=$("resetPassword").value,confirmText=$("resetConfirm").value,button=$("resetSubmit");
 if(confirmText!=="RESET MAINCREATE"){$("resetNotice").textContent="Enter the exact confirmation phrase.";return;}
 if(!window.confirm("Reset the local Main{Create} installation and sign out all users? A private snapshot will be kept on this host. External GitHub resources will remain."))return;
 button.disabled=true;
 try{
  const result=await api("/api/local/installation/reset",{password,confirm:confirmText});
  if(!result.reset)throw Error("Reset not confirmed");
  window.location.replace("/setup");
 }catch(e){$("resetNotice").textContent=e.message;button.disabled=false;}
});


/* Private ChatGPT / OpenAI Secure MCP Tunnel onboarding. All mutations require
   a signed-in admin and the standard Main{Create} CSRF token. */
let aiConnection=null,aiPending=false,aiRefreshing=false;
function setAiRefreshFailure(error){
 const badge=$("openaiTunnelStatus");
 badge.textContent="Refresh failed";badge.dataset.state="error";
 $("openaiMcpReadiness").textContent="Current connection status could not be verified.";
 $("openaiConnectionNotice").textContent=error?.message||"Status unavailable. Please retry.";
 $("openaiLastChecked").textContent="Last check failed at "+new Date().toLocaleTimeString();
}
async function loadAiConnection(initial=false){
 if(aiRefreshing)return aiConnection;
 aiRefreshing=true;
 try{
  const data=await api("/api/local/ai/openai");
  aiConnection=data;
  if(initial||!$("openaiTunnelId").value)$("openaiTunnelId").value=data.tunnelId||"";
  $("openaiKeySaved").textContent=data.keySaved?"(saved securely — leave blank to reuse)":"(required)";
  $("openaiRuntimeKey").placeholder=data.keySaved?"Leave blank to keep existing key":"sk-…";
  const runtime=data.runtime||{},state=!data.configured?"not-configured":
   !data.enabled?"disabled":runtime.state||"connecting";
  const labels={"not-configured":"Not configured","disabled":"Disconnected",
   connecting:"Connecting…",ready:"Tunnel ready",error:"Needs attention",stopped:"Stopped"};
  const badge=$("openaiTunnelStatus");badge.textContent=labels[state]||"Unknown";badge.dataset.state=state;
  $("openaiMcpReadiness").textContent=data.enabled?
   (runtime.mcpReady?"Local MCP ready":"Local MCP not yet ready")+" · "+
   (runtime.ready?"OpenAI tunnel ready":"OpenAI tunnel not yet ready")+
   " · ChatGPT installation not verified":
   "Local MCP and tunnel are stopped. No connection is active.";
  $("openaiDisconnect").disabled=aiPending||!data.enabled;
  $("openaiForget").disabled=aiPending||!data.configured;
  $("openaiConnect").textContent=data.keySaved?"Save & reconnect":"Save & connect";
  // This replaces transient "starting" text on every successful poll.
  const guidance={
   "not-configured":"Enter your tunnel ID and a scoped runtime key to connect.",
   disabled:"Disconnected. Your encrypted credentials are saved for reconnection.",
   connecting:"Connecting to OpenAI. Main{Create} checks automatically every 8 seconds.",
   ready:"The tunnel is ready. Add or test your Main{Create} MCP connection in ChatGPT; that step is not verified here.",
   error:runtime.error||"Tunnel failed. Verify your tunnel ID, runtime key, permissions and network.",
   stopped:"The tunnel is stopped. Select Save & reconnect to start it again."
  };
  $("openaiConnectionNotice").textContent=guidance[state]||"Checking connection…";
  $("openaiLastChecked").textContent="Last checked "+new Date().toLocaleTimeString()+" · Updates every 8 seconds while this page is visible";
  return data;
 }finally{aiRefreshing=false;}
}
async function refreshAiConnection(initial=false){
 try{return await loadAiConnection(initial);}
 catch(e){setAiRefreshFailure(e);return null;}
}
$("openaiConnectionForm").addEventListener("submit",async event=>{
 event.preventDefault();if(aiPending)return;
 aiPending=true;
 const button=$("openaiConnect");button.disabled=true;
 $("openaiConnectionNotice").textContent="Saving credentials and starting your private tunnel…";
 try{
  const payload={tunnelId:$("openaiTunnelId").value.trim()};
  const key=$("openaiRuntimeKey").value.trim();
  if(key)payload.apiKey=key;
  await api("/api/local/ai/openai/configure",payload);
  $("openaiRuntimeKey").value="";
 }catch(e){$("openaiConnectionNotice").textContent=e.message;return;}
 finally{aiPending=false;button.disabled=false;}
 await refreshAiConnection();
});
$("openaiDisconnect").addEventListener("click",async()=>{
 if(aiPending)return;
 aiPending=true;$("openaiDisconnect").disabled=true;
 try{await api("/api/local/ai/openai/disable",{});}
 catch(e){$("openaiConnectionNotice").textContent=e.message;return;}
 finally{aiPending=false;}
 await refreshAiConnection();
});
$("openaiForget").addEventListener("click",async()=>{
 if(aiPending||!confirm("Disconnect and remove the saved OpenAI tunnel credentials from this Main{Create} installation?"))return;
 aiPending=true;$("openaiForget").disabled=true;
 try{
  await api("/api/local/ai/openai/remove",{});
  $("openaiTunnelId").value="";$("openaiRuntimeKey").value="";
 }catch(e){$("openaiConnectionNotice").textContent=e.message;return;}
 finally{aiPending=false;}
 await refreshAiConnection();
});
$("openaiRefresh").addEventListener("click",()=>refreshAiConnection());
// Catch up immediately after the user returns from ChatGPT or another browser tab.
document.addEventListener("visibilitychange",()=>{
 if(document.visibilityState==="visible"&&csrf&&!aiPending)void refreshAiConnection();
});
window.addEventListener("focus",()=>{
 if(csrf&&!aiPending)void refreshAiConnection();
});
setInterval(()=>{
 if(csrf&&!aiPending&&document.visibilityState==="visible")void refreshAiConnection();
},8000);

function updateDeviceBackupSelection(){
 const enabled=$('storageDevice').checked;
 $('storageBuilderSelection').disabled=!enabled;
 $('storageGroupSelection').disabled=!enabled;
}
$('storageDevice').addEventListener('change',updateDeviceBackupSelection);
updateDeviceBackupSelection();
async function loadStorage(){
 const data=await api('/api/local/storage');
 const selected=new Set([...document.querySelectorAll('#storageBuilders input:checked')].map(e=>e.value));
 const selectedGroups=new Set([...document.querySelectorAll('#storageGroups input:checked')].map(e=>e.value));
 $('storageBuilders').replaceChildren(...data.builders.map(b=>{
  const label=document.createElement('label'),input=document.createElement('input');
  input.type='checkbox';input.value=b.id;input.checked=selected.has(b.id);
  label.append(input,document.createTextNode(b.name));return label;
 }));
 if(!data.builders.length)$('storageBuilders').textContent='No managed Linux builders available.';
 $('storageGroups').replaceChildren(...data.groups.map(g=>{
  const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.value=g.id;input.checked=selectedGroups.has(g.id);
  label.append(input,document.createTextNode(g.name+' ('+g.builderIds.length+' builders)'));return label;
 }));
 $('storageGroupList').replaceChildren(...data.groups.map(g=>{
  const box=document.createElement('p'),button=document.createElement('button');
  box.append(document.createTextNode(g.name+': '+g.builderIds.map(id=>data.builders.find(b=>b.id===id)?.name||id).join(', ')+' '));
  button.type='button';button.className='plain-button';button.textContent='Add selected builders';
  button.onclick=async()=>{button.disabled=true;try{
   await api('/api/local/storage/groups/members',{groupId:g.id,builderIds:[...document.querySelectorAll('#storageBuilders input:checked')].map(e=>e.value)});
   $('storageNotice').textContent='Members added. Group storage assignments apply on their next management poll.';await loadStorage();
  }catch(e){$('storageNotice').textContent=e.message;button.disabled=false;}};
  box.append(button);return box;
 }));
 $('storageList').replaceChildren(...data.datastores.map(d=>{
  const box=document.createElement('section'),title=document.createElement('h3'),info=document.createElement('p');
  title.textContent=d.name;info.textContent=d.server+':'+d.exportPath;
  box.append(title,info);
  if(d.platformBackups){const p=document.createElement('p');p.textContent='Platform: host mount required; backup execution not yet available.';box.append(p);}
  for(const host of d.hosts){
   const p=document.createElement('p');p.textContent=host.name+': '+host.status+(host.message?' — '+host.message:'');box.append(p);
   if(!['queued','claimed'].includes(host.status)){
    const button=document.createElement('button');button.type='button';button.className='plain-button';button.textContent='Validate mount again';
    button.onclick=async()=>{button.disabled=true;try{await api('/api/local/storage/retry',{datastoreId:d.id,builderId:host.id});await loadStorage();}catch(e){$('storageNotice').textContent=e.message;button.disabled=false;}};
    box.append(button);
   }
  }
  return box;
 }));
 if(!data.datastores.length)$('storageList').textContent='No backup storage configured.';
}
$('storageForm').addEventListener('submit',async event=>{
 event.preventDefault();const button=event.submitter;button.disabled=true;
 try{
  const deviceBackups=$('storageDevice').checked;
  const builderIds=deviceBackups?[...document.querySelectorAll('#storageBuilders input:checked')].map(e=>e.value):[];
  const groupIds=deviceBackups?[...document.querySelectorAll('#storageGroups input:checked')].map(e=>e.value):[];
  await api('/api/local/storage',{name:$('storageName').value,server:$('storageServer').value,exportPath:$('storageExport').value,
   platformBackups:$('storagePlatform').checked,deviceBackups,groupIds,builderIds});
  $('storageNotice').textContent=deviceBackups?
   'Storage saved. Selected builders will mount and validate the NFS export. Device backup execution and flashing are not yet enabled.':
   'Storage saved. Platform backup selection is configuration only until controller backup/restore is implemented.';
  await loadStorage();
 }catch(e){$('storageNotice').textContent=e.message;}finally{button.disabled=false;}
});
$('storageRefresh').onclick=()=>loadStorage().catch(e=>{$('storageNotice').textContent=e.message;});

$('storageGroupForm').addEventListener('submit',async event=>{
 event.preventDefault();const button=event.submitter;button.disabled=true;
 try{await api('/api/local/storage/groups',{name:$('storageGroupName').value,builderIds:[...document.querySelectorAll('#storageBuilders input:checked')].map(e=>e.value)});
 $('storageNotice').textContent='Builder group created. Select it above when adding storage.';await loadStorage();
 }catch(e){$('storageNotice').textContent=e.message;}finally{button.disabled=false;}
});

async function loadRemoteLogging(){
 const data=await api("/api/local/logging"),c=data.config;loggingRevision=c.revision;
 $("loggingEnabled").checked=c.enabled;$("loggingHost").value=c.host;$("loggingProtocol").value=c.protocol;$("loggingPort").value=c.port;$("loggingLevel").value=c.level;$("loggingDistribute").checked=c.distribute;
 const list=$("loggingBuilders");list.replaceChildren();
 const status=document.createElement("p");status.textContent="Platform delivery: "+(data.delivery.last_success_at||"No successful delivery yet")+" · Dropped: "+data.delivery.dropped;list.append(status);
 for(const b of data.builders){const row=document.createElement("p");row.textContent=b.name+" — "+(b.current?b.ack.status:"Awaiting configuration acknowledgement");list.append(row);}
}
$("loggingProtocol").addEventListener("change",()=>{$("loggingPort").value=({tls:6514,tcp:514,udp:514,https:443})[$("loggingProtocol").value];});
$("loggingForm").addEventListener("submit",async e=>{e.preventDefault();try{await api("/api/local/logging",{revision:loggingRevision,enabled:$("loggingEnabled").checked,host:$("loggingHost").value,protocol:$("loggingProtocol").value,port:Number($("loggingPort").value),level:$("loggingLevel").value,distribute:$("loggingDistribute").checked});await loadRemoteLogging();$("loggingNotice").textContent="Saved. Builders receive the configuration on heartbeat.";}catch(e){$("loggingNotice").textContent=e.message;}});
$("loggingTest").addEventListener("click",async()=>{try{const r=await api("/api/local/logging/test",{});$("loggingNotice").textContent=r.confirmation;}catch(e){$("loggingNotice").textContent=e.message;}});
$("loggingRefresh").addEventListener("click",()=>loadRemoteLogging().catch(e=>$("loggingNotice").textContent=e.message));
