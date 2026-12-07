import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";

const dir=mkdtempSync(join(tmpdir(),"maincreate-attachment-regression-"));
process.env.MAIN_DATA_DIR=dir;
const {observedFlashIdentity,findDeploymentEvidence}=await import("./fabric.mjs");
test.after(()=>rmSync(dir,{recursive:true,force:true}));

test("24-character enrolled runner IDs reach evidence validation rather than failing ID parsing",()=>{
 const runnerId="1234567890abcdef12345678";
 assert.throws(()=>observedFlashIdentity({runnerId,port:"/dev/ttyACM0"}),{status:409,message:/recent authenticated ESP32 identity\/security preflight/});
 assert.throws(()=>findDeploymentEvidence({runnerId,port:"/dev/ttyACM0",mac:"02:00:00:00:00:01",sourceJobId:"a".repeat(32)}),/Verified GitHub firmware build must be imported/);
});
test("invalid runner IDs and ports are still rejected",()=>{
 assert.throws(()=>observedFlashIdentity({runnerId:"runner-123",port:"/dev/ttyACM0"}),/Exact enrolled device attachment required/);
 assert.throws(()=>observedFlashIdentity({runnerId:"1234567890abcdef12345678",port:"/dev/ttyACM0;bad"}),/Exact enrolled device attachment required/);
});
