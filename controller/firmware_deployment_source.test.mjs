import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {archiveIdentity} from "./firmware_deployment_source.mjs";
const bytes=Buffer.from("bounded archive");
const run={id:1,run_attempt:2,workflow_id:3,path:".github/workflows/build.yml"};
const artifact={id:4,size_in_bytes:bytes.length,digest:"sha256:"+createHash("sha256").update(bytes).digest("hex")};
test("archive identity binds exact bytes, workflow, run attempt and artifact",()=>{
 assert.deepEqual(archiveIdentity(run,artifact,bytes),{artifactId:4,artifactDigest:artifact.digest,runAttempt:2,workflowId:3,workflow:run.path});
 assert.throws(()=>archiveIdentity(run,artifact,Buffer.from("changed archive")),/does not match/);
 assert.throws(()=>archiveIdentity(run,{...artifact,digest:null},bytes),/required/);
 assert.throws(()=>archiveIdentity({...run,run_attempt:undefined},artifact,bytes),/required/);
});
