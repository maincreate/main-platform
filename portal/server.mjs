import { createServer } from "node:http";
import {Readable} from "node:stream";
import {pipeline} from "node:stream/promises";
import {installConsoleForwarding,emitLog} from "../controller/remote_logging.mjs";
import {initializeRemoteLogging} from "../controller/routes.mjs";
import { localRoute, hasLocalAdminSession, initializeFirstRun, refreshProjectMonitoring, resumeSavedAiConnection } from "../controller/routes.mjs";
import {shutdownOpenAiRuntime,startStandaloneMcp} from "../controller/openai_tunnel_runtime.mjs";

const port = Number(process.env.PORT ?? "3000");
const host = process.env.HOST ?? "127.0.0.1";
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");

// Adapt the existing Fetch API portal without Cloudflare, npm packages or network dependencies.
let onFetch;
globalThis.addEventListener = (type, fn) => {
  if (type !== "fetch" || onFetch) throw new Error("Unexpected worker event");
  onFetch = fn;
};
await import("./worker.js");
delete globalThis.addEventListener;
if (typeof onFetch !== "function") throw new Error("Portal fetch handler missing");

function reject(res, status, message) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  res.end(JSON.stringify({error: message}));
}
// A private admin deployment must not expose the unauthenticated dashboard by default.
const requireLogin = process.env.MAIN_REQUIRE_LOGIN !== "0";
if (requireLogin) initializeFirstRun();
initializeRemoteLogging();installConsoleForwarding();
// Incremental, authenticated project compatibility checks continue without a browser open.
// Work is bounded and coalesced in project_monitor.mjs.
const monitorTimer=setInterval(refreshProjectMonitoring,60_000);
monitorTimer.unref();
setTimeout(refreshProjectMonitoring,10_000).unref();
const server = createServer(async (req, res) => {
  try {
    const method = req.method || "GET";
    if (!["GET", "HEAD", "POST"].includes(method)) {
      res.setHeader("allow", "GET, HEAD, POST");
      return reject(res, 405, "Method not allowed");
    }
    if (!req.url?.startsWith("/")) return reject(res, 400, "Invalid request path");
    const chunks = [];
    let total = 0;
    const requestPath=new URL(req.url,"http://localhost").pathname;
    const bodyLimit=requestPath==="/api/agent/assets"?750000:85000;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > bodyLimit) return reject(res, 413, "Request body too large");
      chunks.push(chunk);
    }
    const options = {method, headers:req.headers};
    if (method === "POST") options.body = Buffer.concat(chunks);
    const request = new Request(new URL(req.url, "http://127.0.0.1:" + port), options);
    const localResponse = await localRoute(request);
    if(localResponse && method==="POST" && !new URL(request.url).pathname.startsWith("/api/agent/"))emitLog(localResponse.status>=400?"warn":"info","api","API request",{method,status:localResponse.status,route:new URL(request.url).pathname});
    if (localResponse) {
      res.writeHead(localResponse.status, Object.fromEntries(localResponse.headers.entries()));
      if(method==="GET"&&requestPath.startsWith("/api/local/diagnostic-assets/")&&localResponse.ok&&localResponse.body){await pipeline(Readable.fromWeb(localResponse.body),res);return;}
      return method === "HEAD" ? res.end() : res.end(Buffer.from(await localResponse.arrayBuffer()));
    }
    // Login protects the application dashboard, not just the configuration API.
    if (requireLogin && new URL(req.url, "http://localhost").pathname === "/" && !hasLocalAdminSession(request)) {
      res.writeHead(302, {location:"/setup", "cache-control":"no-store"});
      return res.end();
    }
    let responsePromise;
    onFetch({request, respondWith(value){responsePromise = Promise.resolve(value);}});
    if (!responsePromise) throw new Error("Portal did not return a response");
    const response = await responsePromise;
    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    if (method === "HEAD") res.end();
    else res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error("Portal request error:", error instanceof Error ? error.message : "unknown");
    if (!res.headersSent) reject(res, 500, "Internal server error");
    else res.end();
  }
});
server.listen(port, host, () => {
 console.log("Main{Create} portal listening on " + host + ":" + port);
 // The local MCP listener is always available, even when the optional tunnel is disabled.
 void (async()=>{
  try{await startStandaloneMcp();}
  catch{console.error("Main{Create} local MCP gateway could not start.");}
  if(requireLogin)await resumeSavedAiConnection().catch(()=>{
   console.error("Saved OpenAI connection could not resume. Review Settings.");
  });
 })();
});
async function shutdown(){
 try{await shutdownOpenAiRuntime();}catch{}
 server.close(()=>process.exit(0));
}
process.on("SIGTERM",()=>{void shutdown();});
process.on("SIGINT",()=>{void shutdown();});
