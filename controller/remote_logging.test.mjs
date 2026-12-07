import {test} from "node:test";
import assert from "node:assert/strict";
import {loggingConfig,validateLogging,inheritedLogging,recordLoggingAck,loggingView} from "./remote_logging.mjs";
test("configuration is disabled by default and revision checked",()=>{
 const s={runners:[]};const c=loggingConfig(s);assert.equal(c.enabled,false);
 s.remoteLogging=validateLogging({...c,enabled:true,host:"logs.home.example"},c);
 assert.equal(s.remoteLogging.revision,1);assert.equal(inheritedLogging(s).enabled,true);
 assert.throws(()=>validateLogging({...c,host:"https://bad/path"},c),/hostname/);
 assert.throws(()=>validateLogging(c,s.remoteLogging),/changed/);
 s.remoteLogging=validateLogging({...s.remoteLogging,distribute:false},s.remoteLogging);assert.equal(inheritedLogging(s).enabled,false);
});
test("builder acknowledgement cannot edit distributed configuration",()=>{
 const s={runners:[],remoteLogging:{...loggingConfig({}),revision:2}};
 const r={id:"r",name:"builder"};s.runners.push(r);
 recordLoggingAck(r,{revision:3,status:"applied"},s);assert.equal(r.remoteLogging,undefined);
 recordLoggingAck(r,{revision:2,status:"applied",host:"other",delivery:"healthy"},s);
 assert.equal(r.remoteLogging.host,undefined);assert.equal(loggingView(s).builders[0].current,true);
});
