import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Keep transport mocks private to each subprocess; no live messaging or processes.
const root = new URL("../src/", import.meta.url).href;
const fixture = String.raw`
import { mock } from "bun:test";
import assert from "node:assert/strict";
const root=ROOT,dir=process.argv[3],scenario=process.argv[2];
let sends=0,controls=0,hooks=0,answers=0,controlFail=false,hookFail=false,unavailable=false,wrong=false;
const native=new Map(),failures=new Map(),requests=new Map();
mock.module(root+"pi/transport.ts",()=>({withPiServiceCalls:(_hook,effect)=>effect(),callPi:async(t,a,v)=>{
 if(unavailable&&t.key==="worker")throw Error("disconnected");
 if(a==="inspect")return {...t,instance:wrong?"wrong":t.instance,threadId:t.sessionId,state:failures.has(t.key)?"failed":"idle",held:false,inputReady:!failures.has(t.key)};
 if(a==="failures")return failures.get(t.key)||[];
 if(a==="claim-control")return {claimed:true};
 if(a==="take-control")return requests.get(t.key)||[];
 if(a==="finish-control"){requests.set(t.key,[]);return {};}
 if(a==="operation")return native.get(v.operationId)||{};
 if(a==="approvals")return answers?[]:[{id:"ask",request:{method:"confirm"}}];
 if(a==="approval"){answers++;return {};}
 throw Error("unexpected "+a);
},findPi:async()=>undefined,exitedPi:async()=>false,machineRun:async()=>{throw Error("no remote commands");},stopPi:async()=>{throw Error("no stop");},startPi:async()=>{throw Error("no start");},inspectPiTerminal:async()=>{throw Error("no terminal");}}));
mock.module(root+"pi/threads.ts",()=>({workThreads:()=>({tick:async()=>[],handoffFor:async()=>[]}),forwardThreadNotices:async()=>{},handleThread:async()=>{throw Error("no threads");},followThreadEvents:()=>()=>{},workIdFor:()=>undefined}));
mock.module(root+"pi/lanes.ts",()=>({handleLanes:async(_c,a,v)=>{controls++;if(controlFail)throw Error("lost control ack");return {code:0};}}));
const {Registry}=await import(root+"registry.ts"),{Mailbox}=await import(root+"mailbox.ts"),{defaultConfig}=await import(root+"config.ts");
const {PiService}=await import(root+"pi/service.ts"),{putPiMail,piFailures,hostSample}=await import(root+"pi/common.ts"),{acceptPiIngress}=await import(root+"pi/ingress.ts");
const cfg={...defaultConfig(dir),stateDir:dir,autoPostReports:true,postAfterMin:1,nudgeAfterMin:1,ingress:[{id:"owner-source",command:[],owners:["owner"],allowGuestConversations:true}],hooks:{threadReply:["fake-hook","{thread}","{text}"]}};
const target=k=>({key:k,address:"machine/"+k,instance:"host-"+k,sessionId:"session-"+k,sessionFile:"/native/"+k,cwd:dir,controlDir:"/private/"+k,node:"/node"});
const lane=k=>({key:k,title:k,thread:k==="lead"?"lead-thread":"worker-thread",brief:"",done:"",cwd:dir,role:k==="lead"?"lead":"lane",openedAt:new Date(0).toISOString(),status:"working",pi:target(k),runtime:{kind:"pi",backend:"hc-pi",hostInstanceId:"attachment-"+k,generation:1,threadId:"session-"+k,state:"idle",binaryVersion:"pi"},...(k==="lead"?{piLead:{borrowed:true,attachedAt:new Date().toISOString(),excludedInboxIds:[]}}:{})});
const registry=new Registry(dir);await registry.write(lane("lead"));await registry.write(lane("worker"));
const ctx={cfg:{common:cfg,local:{binary:"/pi",node:"/node",root:"/state"},machines:{}},registry,inbox:new Mailbox(dir,"inbox"),outbox:new Mailbox(dir,"outbox"),operations:new Mailbox(dir,"operations"),
 run:async argv=>{assert.equal(argv[0],"fake-hook");hooks++;if(hookFail)return {code:1,out:"",err:"lost ack"};return {code:0,out:"",err:""};},
 input:async(k,text,id)=>{const row=await ctx.inbox.deliver(id,async()=>{sends++;const turnId="pi-entry:session-"+k+":"+id;native.set(id,{turnId});return {turnId};});return {turnId:row.turnId};},
 flow:l=>({config:cfg,registry,clock:{now:()=>Date.now()},run:ctx.run,runtime:{inspect:async()=>({...target(l.key),state:"idle",goal:null}),hold:async()=>{throw Error("no automatic holds");},release:async()=>{throw Error("no automatic release");},stop:async()=>{throw Error("no automatic stop");},input:ctx.input}})};
let service=new PiService(ctx);
const event=(id,control,user="owner",thread="worker-thread")=>({id,user,thread,text:"owner instruction",...(user==="guest"?{authority:"guest"}:{}),...(control?{control}:{})});
if(scenario==="controls"){
 const control={action:"pause",args:{key:"worker"}};
 await service.ingress("owner-source",event("one",control));await service.ingress("owner-source",event("one",control));assert.equal(controls,1);assert.equal(sends,0);
 await assert.rejects(service.ingress("owner-source",event("guest",control,"guest")),/owner authority/);
 await assert.rejects(service.ingress("owner-source",event("wrong",control,"owner","other-thread")),/another lane or thread/);
 await assert.rejects(service.ingress("owner-source",event("one",{action:"resume",args:{key:"worker"}})),/different content/);
 await assert.rejects(service.ingress("owner-source",event("bad",{action:"launch",args:{key:"worker"}})),/Unsupported/);
 controlFail=true;await assert.rejects(service.ingress("owner-source",event("unknown",control)),/lost control ack/);controlFail=false;await assert.rejects(service.ingress("owner-source",event("unknown",control)),/unknown/);assert.equal(controls,2);
 await service.ingress("owner-source",event("approval",{action:"approval-respond",args:{id:"pi:worker:host-worker:ask",response:true}}));assert.equal(answers,1);await service.ingress("owner-source",event("approval",{action:"approval-respond",args:{id:"pi:worker:host-worker:ask",response:true}}));assert.equal(answers,1);
 await service.tick();assert.equal(controls,2);assert.equal(sends,1); // only supervision notice
}
if(scenario==="tick"){
 const lead=await registry.read("lead"),worker=await registry.read("worker");
 putPiMail(ctx,worker,{id:"old",target:"worker",text:"do not replay",state:"queued",at:new Date().toISOString()});
 await registry.update("worker",l=>({...l,runtime:{...l.runtime,generation:2},report:{id:"report",text:"verified progress",at:1}}));
 putPiMail(ctx,lead,{id:"once",target:"lead",text:"deliver once",state:"queued",at:new Date().toISOString()});
 await assert.rejects(service.tick(),/input:old/);assert.equal(ctx.inbox.get("old").state,"queued");assert.equal(ctx.inbox.get("once").state,"sent");assert.equal(hooks,0); // lane report text never reaches the owner thread
 assert.equal(ctx.inbox.list().filter(r=>r.id.startsWith("supervision:")).length,1);const prior=sends;
 await assert.rejects(service.tick(),/input:old/);assert.equal(sends,prior);assert.equal(hooks,0);
}
if(scenario==="failures"){
 failures.set("worker",[{turnId:"pi-entry:session-worker:native",error:{message:"401 unauthorized"}}]);
 await service.tick();assert.equal(piFailures(ctx).list().length,1);assert.equal(sends,2);assert.match(ctx.inbox.list()[0].text,/authentication/);
 service=new PiService(ctx);await service.tick();assert.equal(piFailures(ctx).list().length,1);assert.equal(sends,2);
 failures.set("lead",[{turnId:"pi-entry:session-lead:owner-turn",error:{message:"quota"}}]);await service.tick();assert.equal(hooks,0);
 const lead=await registry.read("lead");putPiMail(ctx,lead,{id:"owner-mail",target:"lead",text:"source",thread:"owner-thread",ownerUser:"owner",source:"owner-source",sourceMessageId:"source-id",turnId:"pi-entry:session-lead:owner-turn",state:"sent",at:new Date().toISOString()});
 await service.tick();assert.equal(hooks,1);await service.tick();assert.equal(hooks,1);assert.equal(sends,2);
 failures.set("lead",[{turnId:"pi-entry:another-session:bad"}]);await assert.rejects(service.tick(),/failures:lead/);assert.equal(piFailures(ctx).list().length,2);
}
if(scenario==="failure-ack"){
 failures.set("lead",[{turnId:"pi-entry:session-lead:failed",error:{message:"authentication secret-value"}}]);
 const lead=await registry.read("lead");
 putPiMail(ctx,lead,{id:"guest-mail",target:"lead",text:"guest source",thread:"guest-thread",source:"owner-source",sourceMessageId:"guest-id",turnId:"pi-entry:session-lead:failed",state:"sent",at:new Date().toISOString()});
 await service.tick();assert.equal(hooks,0);assert.equal(piFailures(ctx).list()[0].state,"queued");
 putPiMail(ctx,lead,{id:"owner-mail",target:"lead",text:"owner source",thread:"owner-thread",ownerUser:"owner",source:"owner-source",sourceMessageId:"owner-id",turnId:"pi-entry:session-lead:failed",state:"sent",at:new Date().toISOString()});
 hookFail=true;await assert.rejects(service.tick(),/failure-notices/);assert.equal(hooks,1);assert.equal(ctx.outbox.list()[0].state,"unknown");assert(!ctx.outbox.list()[0].text.includes("secret-value"));
 hookFail=false;service=new PiService(ctx);await assert.rejects(service.tick(),/failure-notices/);assert.equal(hooks,1);
}
if(scenario==="isolation"){
 unavailable=true;await assert.rejects(service.tick(),/controls:worker/);assert.equal(ctx.inbox.list().filter(r=>r.id.startsWith("supervision:")).length,1);assert.equal(sends,1);assert.equal(hooks,0);
 wrong=true;await assert.rejects(service.ingress("owner-source",event("wrong-target",{action:"pause",args:{key:"worker"}})));assert.equal(controls,0);
 assert.equal(typeof hostSample,"function");
}
console.log("OK "+scenario);
`;
for (const scenario of ["controls", "tick", "failures", "failure-ack", "isolation"]) {
  test(`Pi automatic service ${scenario}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-automation-"));
    try {
      const script = join(dir, "check.ts"); writeFileSync(script, fixture.replace("ROOT", JSON.stringify(root)));
      const child = Bun.spawn([process.execPath, script, scenario, dir], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ code, err: err.trim() }).toEqual({ code: 0, err: "" }); expect(out.trim()).toBe(`OK ${scenario}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 10000);
}
