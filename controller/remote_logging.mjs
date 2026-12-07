import net from "node:net";
import tls from "node:tls";
import dgram from "node:dgram";
import {hostname} from "node:os";
import {RELEASE} from "./release.mjs";
const levels={debug:7,info:6,warn:4,error:3};
const defaults={revision:0,enabled:false,protocol:"tls",host:"",port:6514,level:"info",distribute:true};
export function loggingConfig(state){return {...defaults,...state.remoteLogging};}
export function validateLogging(input,current){
 const keys=["enabled","protocol","host","port","level","distribute","revision"];
 if(Object.keys(input).some(k=>!keys.includes(k)))throw Error("Unknown logging setting");
 if(input.revision!==current.revision)throw Object.assign(Error("Logging configuration changed; refresh first"),{status:409});
 if(typeof input.enabled!=="boolean"||typeof input.distribute!=="boolean"||!["tls","tcp","udp","https"].includes(input.protocol)||!Object.hasOwn(levels,input.level))throw Error("Invalid logging configuration");
 const host=typeof input.host==="string"?input.host.trim():"";
 if(host.length>253||(!host&&input.enabled)||(host&&!net.isIP(host)&&! /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(host)))throw Error("Invalid logging hostname");
 if(!Number.isInteger(input.port)||input.port<1||input.port>65535)throw Error("Invalid logging port");
 return {revision:current.revision+1,enabled:input.enabled,protocol:input.protocol,host,port:input.port,level:input.level,distribute:input.distribute};
}
export function inheritedLogging(state){const c=loggingConfig(state);return {...c,enabled:c.enabled&&c.distribute};}
export function recordLoggingAck(runner,input,state){
 if(input===undefined)return;
 if(!input||!Number.isSafeInteger(input.revision)||input.revision<0||input.revision>loggingConfig(state).revision||!["applied","error","disabled"].includes(input.status))return;
 runner.remoteLogging={revision:input.revision,status:input.status,observed_at:new Date().toISOString(),delivery: ["healthy","error","unknown"].includes(input.delivery)?input.delivery:"unknown"};
}
export function loggingView(state){const c=loggingConfig(state);return {config:c,delivery:health(),builders:(state.runners||[]).map(r=>({id:r.id,name:r.name,ack:r.remoteLogging||null,current:r.remoteLogging?.revision===c.revision}))};}
let config={...defaults},queue=[],busy=false,delivery={last_success_at:null,last_error_at:null,dropped:0};
export function configureLogging(c){if(JSON.stringify(c)!==JSON.stringify(config)){config={...c};queue=[];delivery={last_success_at:null,last_error_at:null,dropped:0};}}
function health(){return {...delivery,queued:queue.length};}
function safeMessage(v){return String(v).replace(/\x1b\[[0-9;]*[A-Za-z]/g,"").replace(/[\x00-\x08\x0b-\x1f\x7f]/g," ").replace(/(?:Bearer\s+)[^\s]+/gi,"Bearer [REDACTED]").replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_]+)\b/g,"[REDACTED]").replace(/((?:password|token|secret|api[_-]?key)\s*[:=]\s*)[^\s,;]+/gi,"$1[REDACTED]").slice(0,4096);}
export function emitLog(level,component,message,fields={}){
 if(!config.enabled||!Object.hasOwn(levels,level)||levels[level]>levels[config.level])return;
 const entry={_time:new Date().toISOString(),_msg:safeMessage(message),severity:level,component,service:"maincreate-platform",host:hostname(),version:RELEASE.platform.version||String(RELEASE.platform),...Object.fromEntries(Object.entries(fields).filter(([k,v])=>["job_id","runner_id","capability","phase","status","method","route"].includes(k)&&["string","number"].includes(typeof v)).map(([k,v])=>[k,safeMessage(v)]))};
 if(queue.length>=256){queue.shift();delivery.dropped++;}
 queue.push(entry);void drain();
}
function wire(entry){const msg="<"+(16*8+levels[entry.severity])+">1 "+entry._time+" "+String(entry.host).replace(/\s/g,"_")+" maincreate - - - "+JSON.stringify(entry);return Buffer.from(msg);}
export async function sendLog(c,entry){
 if(c.protocol==="https"){
  const host=net.isIP(c.host)===6?"["+c.host+"]":c.host;
  const response=await fetch("https://"+host+":"+c.port+"/insert/jsonline",{method:"POST",headers:{"content-type":"application/stream+json"},body:JSON.stringify(entry)+"\n",redirect:"error",signal:AbortSignal.timeout(3000)});
  if(!response.ok)throw Error("Log destination rejected request");
  return;
 }
 const data=wire(entry);
 if(c.protocol==="udp")return new Promise((resolve,reject)=>{const sock=dgram.createSocket(net.isIP(c.host)===6?"udp6":"udp4");let done=false;const finish=e=>{if(done)return;done=true;clearTimeout(timer);sock.close();e?reject(e):resolve();};const timer=setTimeout(()=>finish(Error("Log delivery timeout")),3000);sock.once("error",finish);sock.send(data,c.port,c.host,finish);});
 return new Promise((resolve,reject)=>{
  let done=false;const opts={host:c.host,port:c.port};
  const socket=c.protocol==="tls"?tls.connect({...opts,servername:net.isIP(c.host)?undefined:c.host,rejectUnauthorized:true}):net.connect(opts);
  const finish=e=>{if(done)return;done=true;clearTimeout(timer);socket.destroy();e?reject(e):resolve();};
  const timer=setTimeout(()=>finish(Error("Log delivery timeout")),3000);
  socket.once("error",finish);
  socket.once(c.protocol==="tls"?"secureConnect":"connect",()=>socket.write(Buffer.concat([Buffer.from(data.length+" "),data]),finish));
 });
}
async function drain(){
 if(busy)return;busy=true;
 try{while(queue.length&&config.enabled){const c=config,entry=queue.shift();try{await sendLog(c,entry);if(c===config)delivery.last_success_at=new Date().toISOString();}catch{if(c===config){delivery.last_error_at=new Date().toISOString();delivery.dropped++;}}}}
 finally{busy=false;}
}
export function installConsoleForwarding(){for(const [method,level] of [["log","info"],["info","info"],["debug","debug"],["warn","warn"],["error","error"]]){const original=console[method].bind(console);console[method]=(...args)=>{original(...args);try{emitLog(level,"runtime",args.filter(a=>typeof a==="string").join(" "));}catch{}};}}
