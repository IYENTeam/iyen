import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Transport-only simulation using the real service, context and durable mailboxes.
const root = new URL("../src/", import.meta.url).href;
const fixture = String.raw`
import { mock } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const root=ROOT,dir=process.argv[3],scenario=process.argv[2];
let sends=0,lookups=0,inspects=0,busy=true,held=false,approval=false,steerReady=true;
let lose=false,uncertain=false,changeEpoch=false,block=false,release,request,finished;
const receipts=new Map();
mock.module(root+"pi/transport.ts",()=>({withPiServiceCalls:(_authorize,fn)=>fn(),callPi:async(t,a,v)=>{
 if(a==="inspect"){inspects++;return {...t,threadId:t.sessionId,native:true,state:approval?"waiting_approval":busy?"running":"idle",held,inputReady:!busy&&!held&&!approval,steerReady:busy&&!held&&!approval&&steerReady};}
 if(a==="operation"){lookups++;return receipts.get(v.operationId)||{};}
 if(a==="input"){
  sends++;assert.equal(v.steer,true);assert.match(v.text,/INTERNAL WORKER REPORTS/);
  if(block)await new Promise(r=>{release=r;});
  if(changeEpoch)await ctx.registry.update("lead",l=>({...l,runtime:{...l.runtime,generation:2}}));
  const receipt={turnId:"pi-entry:session-lead:batch-"+sends};
  if(!uncertain)receipts.set(v.operationId,receipt);
  if(lose||uncertain)throw Error("lost native ACK");return receipt;
 }
 if(a==="take-control")return t.key==="lead"&&request?[request]:[];
 if(a==="claim-control")return {claimed:true};
 if(a==="finish-control"){finished=v;request=undefined;return {};}
 if(a==="failures")return [];
 throw Error("unexpected "+a);
},machineRun:async()=>{throw Error("unexpected remote command");},stopPi:async()=>{throw Error("no stop");},startPi:async()=>{throw Error("no start");},findPi:async()=>undefined,exitedPi:async()=>false,inspectPiTerminal:async()=>{throw Error("no terminal");}}));
mock.module(root+"freshness.ts",()=>({freshnessTick:async()=>[]}));
mock.module(root+"supervision.ts",()=>({supervisionTick:async()=>[]}));
mock.module(root+"done-flow.ts",()=>({watchTick:async()=>[],closeLane:async()=>{throw Error("no close");},claimDone:async()=>{throw Error("no claim");},objectDone:async()=>{throw Error("no object");}}));
const {defaultConfig}=await import(root+"config.ts"),{createPiContext}=await import(root+"pi/context.ts"),{PiService}=await import(root+"pi/service.ts");
const {putPiMail}=await import(root+"pi/common.ts");
const cfg={common:{...defaultConfig(dir),stateDir:dir,ingress:[]},local:{node:"/node",root:"/state",binary:"/pi"},machines:{}};
let ctx=createPiContext(cfg),service=new PiService(ctx);
const lane=key=>({key,title:key,thread:"thread",brief:"",done:"",cwd:dir,role:key==="lead"?"lead":"lane",openedAt:new Date().toISOString(),status:"working",
 pi:{key,address:key==="lead"?"t30":"t31",instance:"native-"+key,sessionId:"session-"+key,sessionFile:"/session/"+key,cwd:dir,controlDir:"/control/"+key,node:"/node"},
 runtime:{kind:"pi",backend:"hc-pi",hostInstanceId:"native-"+key,generation:1,threadId:"session-"+key,state:"running",binaryVersion:"1.8.0"}});
await ctx.registry.write(lane("lead"));await ctx.registry.write(lane("worker"));
const caller={role:"lane",key:"worker",instance:"native-worker"};
const report=i=>service.handle("report",{key:"worker",kind:"milestone",text:"result "+i,eventId:String(i)},caller);
const add=async n=>{for(let i=0;i<n;i++)await report(i);};
const restart=()=>{ctx=createPiContext(cfg);service=new PiService(ctx);};
const sent=n=>{const rows=ctx.inbox.list();assert.equal(rows.length,n);assert(rows.every(r=>r.state==="sent"));assert.equal(new Set(rows.map(r=>r.turnId)).size,1);for(const row of rows){assert.equal(row.metadata.piReceipt.memberId,row.id);assert.equal(row.metadata.piReceipt.operationId,row.metadata.piReportBatch);assert.equal(row.metadata.piGeneration,1);}};
if(scenario==="busy-34"){
 await add(34);await report(0);await service.tick();sent(34);assert.equal(sends,1);assert.equal(lookups,0);assert(inspects<12,"per-row inspection storm");
 await service.tick();assert.equal(sends,1);const row=ctx.inbox.list()[0];assert.equal((await service.handle("input-status",{key:"lead",operationId:row.id})).turnId,row.turnId);
}
if(scenario==="responsive"){
 await add(34);block=true;const tick=service.tick();while(!release)await Bun.sleep(1);
 const status=await Promise.race([service.handle("status",{key:"lead"}),Bun.sleep(150).then(()=>{throw Error("state queue blocked by input");})]);assert.equal(status.key,"lead");
 const saved=JSON.parse(readFileSync(dir+"/pi-service-bindings.json","utf8"));
 request={id:"status-during-steer",action:"status",args:{key:"lead"},binding:{serviceId:saved.serviceId,attachment:"lead-epoch",token:"token"}};
 await service.controls();assert.equal(finished.result.key,"lead");release();await tick;sent(34);
}
if(scenario==="lost-ack"){
 await add(34);lose=true;await assert.rejects(service.tick(),/reports/);assert(ctx.inbox.list().every(r=>r.state==="unknown"));
 restart();lose=false;await service.tick();sent(34);assert.equal(sends,1);assert.equal(lookups,1);
}
if(scenario==="before-assignment"||scenario==="before-fanout"){
 await add(34);const original=ctx.inbox.markMany.bind(ctx.inbox);let calls=0;
 ctx.inbox.markMany=changes=>{calls++;if(calls===(scenario==="before-assignment"?1:2))throw Error("injected disk failure");return original(changes);};
 await assert.rejects(service.tick(),/reports/);restart();await service.tick();sent(34);assert.equal(sends,1);assert.equal(lookups,0);
}
if(scenario==="unknown"){
 await add(34);uncertain=true;await assert.rejects(service.tick(),/reports/);restart();uncertain=false;await report(99);await service.tick();await service.tick();assert.equal(sends,1);assert.equal(lookups,2);assert.equal(ctx.inbox.list().filter(r=>r.state==="unknown").length,34);assert.equal(ctx.inbox.list().filter(r=>r.state==="queued").length,1);
}
if(scenario==="epoch-race"){
 await add(34);changeEpoch=true;await assert.rejects(service.tick(),/reports/);assert(ctx.inbox.list().every(r=>r.state==="unknown"&&!r.turnId));restart();changeEpoch=false;await service.tick();assert.equal(sends,1);
}
if(scenario==="fences"){
 await add(34);held=true;await service.tick();assert.equal(sends,0);assert(inspects<12);held=false;approval=true;await service.tick();assert.equal(sends,0);approval=false;steerReady=false;await service.tick();assert.equal(sends,0);steerReady=true;
 await ctx.registry.update("lead",l=>({...l,dispatchBlocked:true}));await service.tick();assert.equal(sends,0);await ctx.registry.update("lead",l=>({...l,dispatchBlocked:false}));await service.tick();sent(34);
}
if(scenario==="bounds"){
 await add(70);await service.tick();assert.equal(sends,1);assert.equal(ctx.inbox.list().filter(r=>r.state==="sent").length,64);await service.tick();assert.equal(sends,2);assert(ctx.inbox.list().every(r=>r.state==="sent"));
}
if(scenario==="scope"){
 await add(2);const lead=await ctx.registry.read("lead");
 putPiMail(ctx,lead,{id:"owner",target:"lead",text:"owner input",ownerUser:"owner",source:"slack",state:"queued",at:new Date().toISOString()});
 await ctx.registry.update("lead",l=>({...l,piLead:{excludedInboxIds:["report:worker:0"]}}));await assert.rejects(service.tick(),/input:report:worker:0/);
 assert.equal(sends,1);assert.equal(ctx.inbox.get("report:worker:0").state,"queued");assert.equal(ctx.inbox.get("report:worker:1").state,"sent");assert.equal(ctx.inbox.get("owner").state,"queued");
}
if(scenario==="bytes"){
 await service.handle("report",{key:"worker",kind:"milestone",text:"large".repeat(14000),eventId:"huge"},caller);await report(0);await service.tick();assert.equal(sends,1);assert.equal(ctx.inbox.list()[0].state,"queued");assert.equal(ctx.inbox.list()[1].state,"sent");assert(inspects<12);
}
console.log("OK "+scenario);
`;
for (const scenario of ["busy-34", "responsive", "lost-ack", "before-assignment", "before-fanout", "unknown", "epoch-race", "fences", "bounds", "scope", "bytes"]) {
  test(`native report service ${scenario}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-report-"));
    try {
      const path = join(dir, "check.ts"); writeFileSync(path, fixture.replace("ROOT", JSON.stringify(root)));
      const child = Bun.spawn([process.execPath, path, scenario, dir], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ code, err: err.trim() }).toEqual({ code: 0, err: "" }); expect(out.trim()).toBe(`OK ${scenario}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 10000);
}
