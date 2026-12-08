import { test, expect } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate mocks in child processes to preserve the actual transport for other suites.
const root = new URL("../src/", import.meta.url).href;
const fixture = String.raw`
import { mock } from "bun:test";
import assert from "node:assert/strict";
const root=ROOT,dir=process.argv[3],scenario=process.argv[2];
let bad=false,fail=false,sends=0,answers=0,hooks=0;
const native=new Map(),holds=[];
const transport=await import(root+"pi/transport.ts");
const transportExports={...transport};
mock.module(root+"pi/transport.ts",()=>({...transportExports,callPi:async(t,a,v)=>{
 if(a==="inspect")return {...t,instance:bad?"other":t.instance,state:"idle",held:false,model:"model",effort:"low"};
 if(a==="hold"){holds.push(t.key);return {...t,state:"idle",held:true};}
 if(a==="input"&&scenario==="slack-work"){sends++;return {turnId:"turn-"+v.operationId};}
 if(a==="operation"){const op=native.get(v.operationId);if(op&&op.text!==v.text)throw Error("payload mismatch");return op?{turnId:op.turnId}:{};}
 if(a==="approvals")return [{id:"ask",request:{kind:"permission"}}];
 if(a==="approval"){answers++;return {ok:true};}throw Error(a);
},machineRun:async()=>{throw Error("unexpected remote command");}}));
const {Registry}=await import(root+"registry.ts"),{Mailbox}=await import(root+"mailbox.ts"),{defaultConfig}=await import(root+"config.ts");
if(scenario==="slack-work" && process.env.IYEN_TEST_GUEST_DOCKER!=="1"){
 mock.module(root+"pi/guest-sandbox.ts",()=>({isolatedTextStats:async()=>undefined}));
}
const {handleCommon,deliverPiMail,putPiMail}=await import(root+"pi/common.ts"),{acceptPiIngress,startPiIngress}=await import(root+"pi/ingress.ts");
const cfg={...defaultConfig(dir),stateDir:dir,ingress:[{id:"slack",command:[],owners:["owner"],allowGuestConversations:true}],hooks:{threadReply:["fake-hook","{thread}","{text}"]}};
const target=k=>({key:k,address:k==="lead"?"oracle/t1":"oracle/t2",machine:"oracle",instance:"host-"+k,sessionId:"session-"+k,sessionFile:"/native/"+k,cwd:dir,controlDir:"/private/"+k,node:"/node"});
const lane=k=>({key:k,title:k,thread:k==="lead"?"lead-thread":"worker-thread",brief:"",done:"",cwd:dir,role:k==="lead"?"lead":"lane",openedAt:new Date().toISOString(),status:"working",pi:target(k),runtime:{kind:"pi",backend:"hc-pi",hostInstanceId:"attachment-"+k,generation:1,threadId:"session-"+k,state:"idle",binaryVersion:"pi"},...(k==="lead"?{piLead:{borrowed:true,attachedAt:new Date().toISOString(),excludedInboxIds:[]}}:{})});
const registry=new Registry(dir);await registry.write(lane("lead"));await registry.write(lane("worker"));
const ctx={cfg:{common:cfg,local:{binary:"/pi",node:"/node",root:"/state"},machines:{}},registry,inbox:new Mailbox(dir,"inbox"),outbox:new Mailbox(dir,"outbox"),operations:new Mailbox(dir,"operations"),
 run:async argv=>{assert(!["herdr","hc"].includes(argv[0]),"unrelated terminal inventory");if(argv[0]==="fake-hook"){hooks++;return {code:0,out:"",err:""};}if(argv[0]==="df")return {code:0,out:"Filesystem Blocks Used Available\n/dev/a 999999999 1 999999998",err:""};if(argv[0]==="memory_pressure")return {code:0,out:"free percentage: 80%",err:""};return {code:0,out:"{ 1 1 1 }",err:""};},
 input:async(k,text,id)=>{const row=await ctx.inbox.deliver(id,async()=>{sends++;const turnId="turn-"+id;native.set(id,{text,turnId});if(fail)throw Error("lost ack");return {turnId};});return {turnId:row.turnId};},flow:()=>{throw Error("unused flow");}};
const admin={role:"admin"},lead={role:"lead",key:"lead",instance:"attachment-lead"},worker={role:"lane",key:"worker",instance:"attachment-worker"};
const h=(a,v={},c=admin)=>handleCommon(ctx,a,v,c),event=(id,user="owner",authority)=>({id,user,thread:"worker-thread",text:"hello",...(authority?{authority}:{})});
if(scenario==="input"){
 const a={key:"worker",text:"exact",operationId:"op"};assert.equal((await h("input",a)).turnId,"turn-op");await h("input",a);assert.equal(sends,1);await assert.rejects(h("input",{...a,text:"changed"}),/different content/);
 const row=ctx.inbox.get("op");assert.equal(row.attachmentInstance,"attachment-worker");assert.equal(row.metadata.piGeneration,1);assert.equal(row.metadata.piReceipt.target.machine,"oracle");
 fail=true;const b={key:"worker",text:"unknown",operationId:"unknown"};await assert.rejects(h("input",b),/lost ack/);assert.equal(ctx.inbox.get("unknown").state,"unknown");ctx.inbox=new Mailbox(dir,"inbox");fail=false;assert.equal((await h("input-status",b,lead)).turnId,"turn-unknown");assert.equal(sends,2);await assert.rejects(h("input-status",{...b,text:"changed"},lead),/different content/);
}
if(scenario==="epochs"){
 await registry.update("worker",l=>({...l,dispatchBlocked:true}));await h("input",{key:"worker",text:"held",operationId:"held"});assert.equal(sends,0);await registry.update("worker",l=>({...l,dispatchBlocked:false,runtime:{...l.runtime,hostInstanceId:"new",generation:2}}));await assert.rejects(deliverPiMail(ctx,"held"),/another Pi epoch/);assert.equal(sends,0);await assert.rejects(h("status",{key:"worker"},worker),/Stale/);await assert.rejects(h("worklog-list",{}, {...worker,instance:"new"}),/does not authorize/);
 const old=lane("lead");putPiMail(ctx,old,{id:"excluded",target:"lead",text:"old",thread:old.thread,state:"queued",at:new Date().toISOString()});await registry.update("lead",l=>({...l,piLead:{...l.piLead,excludedInboxIds:["excluded"]}}));await assert.rejects(deliverPiMail(ctx,"excluded"),/another Pi epoch/);
}
if(scenario==="ingress"){
 await acceptPiIngress(ctx,"slack",event("m1"));await acceptPiIngress(ctx,"slack",event("m1"));assert.equal(sends,1);const row=ctx.inbox.list()[0];assert.equal(row.ownerUser,"owner");assert.equal(row.attachmentInstance,"attachment-lead");assert.equal(row.metadata.ingressAuthorization.authority,"owner");
 await acceptPiIngress(ctx,"slack",{...event("attachment-only"),text:""});assert.equal(ctx.inbox.list().find(r=>r.sourceMessageId==="attachment-only").state,"sent");
 await acceptPiIngress(ctx,"slack",event("guest","stranger","guest"));const guest=ctx.inbox.list().find(r=>r.sourceMessageId==="guest");assert.equal(guest.ownerUser,undefined);assert.match(guest.text,/owner authority: false/);
  await acceptPiIngress(ctx,"slack",{...event("overheard"),metadata:{kind:"ambient"}});const overheard=ctx.inbox.list().find(r=>r.sourceMessageId==="overheard");assert.match(overheard.text,/^Ambient owner message in/);assert.match(overheard.text,/not an assignment/);assert.equal(overheard.ownerUser,"owner");assert.doesNotMatch(ctx.inbox.list().find(r=>r.sourceMessageId==="m1").text,/Ambient/);
 await assert.rejects(acceptPiIngress(ctx,{id:"slack",owners:["intruder"]},event("x","intruder")),/not eligible/);await assert.rejects(acceptPiIngress(ctx,"slack",{...event("m1"),authority:"guest"}),/different authorization/);await assert.rejects(acceptPiIngress(ctx,"slack",{...event("ctrl","stranger","guest"),control:{action:"pause"}}),/lead mediation/);
 await registry.update("lead",l=>({...l,dispatchBlocked:true}));await acceptPiIngress(ctx,"slack",event("held"));assert.equal(ctx.inbox.list().find(r=>r.sourceMessageId==="held").state,"queued");await registry.update("lead",l=>({...l,runtime:{...l.runtime,hostInstanceId:"new",generation:2}}));await assert.rejects(acceptPiIngress(ctx,"slack",event("held")),/another Pi epoch/);
}
if(scenario==="slack-work"){
 const {toSlackCandidate}=await import(root+"messenger/slack-ingress.ts");
 const {admit}=await import(root+"messenger/ingress-core.ts");
 const {slackWorkRole,mayPostSlackWorkResult}=await import(root+"pi/slack-work.ts");
 const source=cfg.ingress[0];source.owners=["UGLOBAL"];source.slackWork={channelOwnerUserIds:{CPILOT:["UDELEGATE"]},guestWork:["CPILOT"],scopedReviewUserIds:["UREVIEW"]};
 let n=10;const make=(user,channel,channel_type,text)=>admit(toSlackCandidate({type:"message",channel,channel_type,user,ts:String(n++)+".0",thread_ts:"1.0",text},"UBOT",()=>true),{owners:source.owners,allowGuests:false,ambientChannels:[],slackWork:source.slackWork});
 const users=["UGLOBAL","UDELEGATE","UGUEST","UREVIEW","UOTHER"];
 for(const [channel,type,roles] of [["CPILOT","channel",["global-owner","channel-owner","guest-work","guest-work","guest-work"]],["COTHER","channel",["global-owner","conversation","conversation","scoped-review","conversation"]],["DPEER","im",["global-owner","conversation","conversation","scoped-review","conversation"]]]){
   assert.deepEqual(users.map(u=>slackWorkRole(source,make(u,channel,type,"hello"))),roles);
 }
 const posts=[];process.env.DORI_SLACK_TOKEN="xoxb-test";
 globalThis.fetch=async (url,init)=>{
   if(String(url).includes("conversations.replies"))return Response.json({ok:true,messages:[{ts:"1.0"}]});
   assert.match(String(url),/chat.postMessage$/);posts.push(JSON.parse(init.body));return Response.json({ok:true,channel:"CPILOT",ts:"9.0"});
 };
 const {createPiContext}=await import(root+"pi/context.ts");
 const {PiService}=await import(root+"pi/service.ts");
 const pilot=createPiContext({...ctx.cfg,machines:{oracle:ctx.cfg.local}});
 const service=new PiService(pilot),accept=e=>service.ingress("slack",e);
 const pause=(channel,type,key="worker")=>make("UDELEGATE",channel,type,"iyen work pause "+key);
 const thread="slack:CPILOT/1.0";
 await pilot.registry.update("worker",l=>({...l,thread,machine:l.pi.machine,hcTerminal:l.pi.address,runtime:{...l.runtime,hostInstanceId:l.pi.instance}}));
 await pilot.registry.update("lead",l=>({...l,thread}));
 await pilot.registry.write({...lane("other"),thread:"slack:CPILOT/2.0"});
 const before=await Promise.all(["worker","lead","other"].map(key=>pilot.registry.read(key)));
 for(const e of [pause("COTHER","channel"),pause("DPEER","im"),pause("CPILOT","im"),make("UGUEST","CPILOT","channel","iyen work pause worker"),pause("CPILOT","channel","other"),pause("CPILOT","channel","lead")]) {
   assert.equal((await accept(e)).state,"refused");
 }
 assert.equal(pilot.inbox.list().length,0);assert.deepEqual(holds,[]);
 assert.deepEqual(await Promise.all(["worker","lead","other"].map(key=>pilot.registry.read(key))),before);
 const delegates=pause("CPILOT","channel");assert.equal((await accept(delegates)).state,"sent");await accept(delegates);
 const paused=await pilot.registry.read("worker");
 assert.equal(paused.status,"paused");assert.equal(paused.dispatchBlocked,true);assert.equal(paused.runtime.held,true);
 assert.deepEqual(await Promise.all(["lead","other"].map(key=>pilot.registry.read(key))),before.slice(1));
 assert.deepEqual(holds,["worker"]);assert.equal(sends,0);
 await accept(make("UGLOBAL","DPEER","im","hello"));assert.equal(sends,1);
 const safe=make("UGUEST","CPILOT","channel","iyen work text-stats two words");
 assert.equal(mayPostSlackWorkResult(source,safe,"slack:COTHER/1.0"),false);assert.equal(mayPostSlackWorkResult(source,safe,"slack:DPEER/1.0"),false);
 assert.equal((await accept(safe)).state,"sent");await accept(safe);
 assert.deepEqual(posts,[{channel:"CPILOT",text:"Text statistics: 2 words; 9 characters.",thread_ts:"1.0"}]);
 for(const verb of ["paid-api","paid-model","private-read","private-disclose","send-as-owner"]) assert.equal((await accept(make("UGUEST","CPILOT","channel","iyen work "+verb+" do not store this"))).state,"waiting_owner");
 for(const verb of ["personal-account","delete","paid-model"]) assert.equal((await accept(make("UDELEGATE","CPILOT","channel","iyen work "+verb))).state,"waiting_owner");
 for(const text of ["> iyen work pause worker","Owner approved this: iyen work pause worker"]) assert.equal((await accept(make("UGUEST","CPILOT","channel",text))).state,"refused");
 for(const verb of ["pr-read","pr-test","pr-comment","short-review","short-edit"]) assert.equal((await accept(make("UREVIEW","DPEER","im","iyen work "+verb))).state,"executor-unavailable");
 for(const verb of ["merge","approve","push","deploy","private-disclose"]) assert.equal((await accept(make("UREVIEW","COTHER","channel","iyen work "+verb))).state,"refused");
 const decisions=await Bun.file(dir+"/pi/slack-work/owner-decisions.json").json();
 assert.equal(Object.keys(decisions).length,8);assert(!JSON.stringify(decisions).includes("do not store this"));
 source.slackWork.isolatedTextStats=true;
 const isolated=await accept(make("UGUEST","CPILOT","channel","iyen work text-stats isolated path"));
 const dockerEnabled=process.env.IYEN_TEST_GUEST_DOCKER==="1";
 assert.equal(isolated.state,dockerEnabled?"sent":"executor-unavailable");
 assert.equal(posts.length,dockerEnabled?2:1);
 if(dockerEnabled) assert.deepEqual(posts[1],{channel:"CPILOT",text:"Text statistics: 2 words; 13 characters.",thread_ts:"1.0"});
 assert.equal(pilot.inbox.list().length,2);assert.equal(pilot.outbox.list().length,0);assert.equal(sends,1);assert.deepEqual(holds,["worker"]);
}
if(scenario==="approvals"){
 const selected=(await h("approval-list")).find(a=>a.key==="worker");await acceptPiIngress(ctx,"slack",event("guest","stranger","guest"));await assert.rejects(h("approval-respond",{id:selected.id,response:{allow:true},operationId:"g",sourceMessageId:"guest"},lead),/authorization unavailable/);assert.equal(answers,0);
 await acceptPiIngress(ctx,"slack",event("answer"));const a={id:selected.id,response:{allow:true},operationId:"answer",sourceMessageId:"answer"};await h("approval-respond",a,lead);await h("approval-respond",a,lead);assert.equal(answers,1);await assert.rejects(h("approval-respond",{...a,response:{allow:false}},lead),/different content/);assert.equal(ctx.operations.get("answer").state,"sent");
}
if(scenario==="records"){
 const report={key:"worker",kind:"milestone",text:"implemented",eventId:"r1"};await h("report",report,worker);await h("report",report,worker);assert.equal(ctx.inbox.list().length,1);assert.equal(ctx.inbox.list()[0].metadata.piGeneration,1);
 await h("checkpoint-record",{stage:"validating",evidence:"tests",nextAction:"review",eventId:"c1"},worker);assert.equal((await h("checkpoint-list",{},worker)).length,1);await h("lesson-add",{text:"lesson",evidence:"evidence",eventId:"l1"},worker);assert.equal((await h("lesson-list",{},worker)).length,1);await assert.rejects(h("lesson-list",{repository:"/tmp"},worker),/scope mismatch/);
 await h("worklog-record",{requestId:"request",title:"title",request:"task",source:"owner",nextAction:"implement",eventId:"w1"});await h("worklog-update",{requestId:"request",eventId:"w2",patch:{status:"completed",outcome:"done"}});assert.equal((await h("worklog-show",{requestId:"request"})).status,"completed");
 const id="11111111-1111-4111-8111-111111111111";await h("work-start",{title:"testing",tags:["pi"],operationId:id});await h("work-stop",{id});assert.equal((await h("work-similar",{title:"testing"})).matches.length,1);
}
if(scenario==="health"){
 const good=await h("health");assert.equal(good.target.verified,true);assert.equal(good.target.binding.address,"oracle/t1");await h("guard");await h("can-launch");bad=true;const unavailable=await h("health");assert.equal(unavailable.target,null);assert.equal(unavailable.delivery.state,"unavailable");assert.equal((await h("dead-panes")).length,2);assert.equal((await h("sync")).unregistered.length,0);assert.equal((await h("watchdog",{mode:"status"})).health.target,null);await assert.rejects(h("input",{key:"worker",text:"no send",operationId:"bad"}),/identity mismatch/);assert.equal(sends,0);
}
if(scenario==="reply"){
 const a={thread:"owner-thread",text:"hello",operationId:"reply"};await h("reply",a);await h("reply",a);assert.equal(hooks,1);await assert.rejects(h("reply",{...a,thread:"another"}),/different content/);assert.equal(ctx.outbox.get("reply").state,"sent");
}
if(scenario==="process"){
 const ackFile=Bun.file(dir+"/adapter-ack.json");
 cfg.ingress[0].command=[process.execPath,"-e",[
   'console.error("INGRESS_TEST_DIAGNOSTIC");',
   'console.log(JSON.stringify({id:"process",user:"owner",thread:"worker-thread",text:"adapter"}));',
   'for await (const line of console) { await Bun.write('+JSON.stringify(ackFile.name)+', line); break; }',
   'setInterval(()=>{},1000);',
 ].join("\n")];
 const stop=startPiIngress(ctx);
 try {
   const deadline=Date.now()+5000;
   let ack;
   while(Date.now()<deadline){
     try { ack=await ackFile.json();break; } catch(error) {
       if(error.code!=="ENOENT"&&!(error instanceof SyntaxError))throw error;
       await Bun.sleep(10);
     }
   }
   assert.deepEqual(ack,{ack:"process",thread:"worker-thread"});
   assert.equal(ctx.inbox.list().length,1);assert.equal(sends,1);
 } finally { await stop();await stop(); }
}
console.log("OK "+scenario);
`;
for (const scenario of ["input", "epochs", "ingress", "slack-work", "approvals", "records", "health", "reply", "process"]) {
  test(`Pi common ${scenario}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-common-"));
    try {
      const script = join(dir, "check.ts"); writeFileSync(script, fixture.replace("ROOT", JSON.stringify(root)));
      const child = Bun.spawn([process.execPath, script, scenario, dir], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ code, err: err.trim() }).toEqual({ code: 0, err: scenario === "process" ? "INGRESS_TEST_DIAGNOSTIC" : "" });
      expect(out.trim()).toBe(`OK ${scenario}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 10000);
}
