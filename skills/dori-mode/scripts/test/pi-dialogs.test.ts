import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Subprocess isolation keeps the fake transport out of other Pi suites.
const root = new URL("../src/", import.meta.url).href;
const fixture = String.raw`
import { mock } from "bun:test";
import assert from "node:assert/strict";
const root=ROOT, scenario=process.argv[2], dir=process.argv[3];
let dialogs=[], activeTurnId="turn-origin", answers=0, notices=0, failReply=false, loseAck=false, offline=false, onList, onProof, ctx;
const received=[], emitted=[];
mock.module(root+"pi/transport.ts",()=>({callPi:async(target,action,args)=>{
 if(offline)throw Error("disconnected");
 if(action==="inspect")return {...target,state:"waiting_approval",held:false,activeTurnId};
 if(action==="approvals"){if(onList)await onList();return structuredClone(dialogs);}
 if(action==="operation"){if(onProof)await onProof();return args.operationId==="origin"&&args.text==="original owner task"?{turnId:"turn-origin"}:{};}
 if(action==="approval"){
  const found=dialogs.find(r=>r.id===args.id);if(!found)throw Error("stale");
  assert.equal(args.id,found.request.id);answers++;received.push(args.response);dialogs=[];
  if(loseAck)throw Error("lost acknowledgement");return {applied:true};
 }
 throw Error("unexpected native action "+action);
},machineRun:async()=>{throw Error("no real machine operations");}}));
const {Registry}=await import(root+"registry.ts"),{Mailbox}=await import(root+"mailbox.ts"),{defaultConfig}=await import(root+"config.ts");
// Exercise the required parent common-handler hook separately from the unmodified real handler above.
if(scenario.startsWith("contract-"))mock.module(root+"pi/common.ts",()=>({
 piTarget:l=>l.pi,
 inspectPiTarget:async(_ctx,l)=>({...l.pi,state:"waiting_approval",held:false,activeTurnId}),
 handleCommon:async(_ctx,action,args,caller)=>{
  assert.equal(action,"approval-respond");assert.equal(caller.role,"admin");assert.deepEqual(args.expectedRequest,dialogs[0].request);assert.deepEqual(args.expectedTarget,target);assert.deepEqual(args.expectedEpoch,{instance:"attachment",generation:1});
  if(scenario==="contract-source")ctx.inbox.mark("origin",{text:"changed by concurrent common observation"});
  if(scenario==="contract-turn")activeTurnId="replacement-turn";
  await args.beforeWrite();answers++;received.push(args.response);return {responded:true};
 }
}));
const {pollPiDialogs,acceptPiDialog}=await import(root+"pi/dialogs.ts");
const cfg={...defaultConfig(dir),stateDir:dir,ingress:[{id:"slack",command:[],owners:["owner"]},{id:"other",command:[],owners:["owner"]}],hooks:{threadReply:["fake-notice","{thread}","{text}"]}};
const target={key:"lead",address:"oracle/t1",machine:"oracle",instance:"pi-host",sessionId:"session",sessionFile:"/native/session",cwd:dir,controlDir:"/private/control",node:"/node"};
const lane={key:"lead",title:"lead",thread:"owner-thread",brief:"",done:"",cwd:dir,role:"lead",openedAt:new Date().toISOString(),status:"working",pi:target,
 runtime:{kind:"pi",backend:"hc-pi",hostInstanceId:"attachment",generation:1,threadId:"session",state:"running",binaryVersion:"pi"},piLead:{borrowed:true,attachedAt:new Date().toISOString(),excludedInboxIds:[]}};
const registry=new Registry(dir);await registry.write(lane);
ctx={cfg:{common:cfg,local:{binary:"/pi",node:"/node",root:"/state"},machines:{}},registry,inbox:new Mailbox(dir,"inbox"),outbox:new Mailbox(dir,"outbox"),operations:new Mailbox(dir,"operations"),
 run:async argv=>{assert.equal(argv[0],"fake-notice");notices++;emitted.push(argv);return {code:failReply?1:0,out:"",err:""};},input:async()=>{throw Error("answers must not become prompts");},flow:()=>{throw Error("unused");}};
const source={id:"origin",target:"lead",text:"original owner task",thread:"owner-thread",source:"slack",sourceMessageId:"task-1",ownerUser:"owner",state:"sent",turnId:"turn-origin",attachmentInstance:"attachment",at:new Date().toISOString(),
 metadata:{piTarget:target,piGeneration:1,ingressAuthorization:{source:"slack",user:"owner",authority:"owner",sourceMessageId:"task-1",thread:"owner-thread"}}};
ctx.inbox.put(source);
const ask=(method="select",patch={})=>({id:"native-ask",request:{type:"extension_ui_request",id:"native-ask",method,title:"Choose an approach",...(method==="select"?{options:["simple","custom"]}:method==="confirm"?{message:"Apply the change?"}:method==="editor"?{prefill:"original\ntext"}:{placeholder:"Enter a value"}),...patch}});
const publish=async(method="select",patch={})=>{dialogs=[ask(method,patch)];return (await pollPiDialogs(ctx))[0];};
const event=(row,response={value:"simple"},patch={})=>({id:"answer-1",thread:"owner-thread",user:"owner",interaction:{token:row.token,response},metadata:{ts:"answer-1"},...patch});
const accept=(row,response,patch={},producer="slack")=>acceptPiDialog(ctx,producer,event(row,response,patch));
const restart=()=>{ctx={...ctx,inbox:new Mailbox(dir,"inbox"),outbox:new Mailbox(dir,"outbox"),operations:new Mailbox(dir,"operations")};};
if(scenario==="roundtrip"){
 const row=await publish();assert.ok(row.token.startsWith("iyen-pi-"));assert.equal(notices,1);assert.equal(emitted[0][1],"owner-thread");assert.ok(emitted[0][2].includes("simple"));
 assert.equal((await accept(row)).status,"applied");assert.deepEqual(received,[{value:"simple"}]);assert.equal(answers,1);
 assert.equal((await accept(row)).status,"applied");restart();assert.equal((await accept(row)).status,"applied");assert.equal(answers,1);
 const operation=ctx.operations.list()[0];assert.equal(operation.state,"sent");assert.equal(JSON.parse(operation.text).authorization.caller.role,"admin");
 await assert.rejects(accept(row,{value:"custom"}),/another answer/);
}
if(scenario==="methods"){
 for(const [index,method,response] of [[0,"confirm",{confirmed:false}],[1,"input",{value:"  exact\nvalue  "}],[2,"editor",{value:""}],[3,"select",{cancelled:true}]]){
  const request=ask(method);request.id=request.request.id="ask-"+index;dialogs=[request];const row=(await pollPiDialogs(ctx))[0];
  assert.equal((await accept(row,response,{id:"answer-"+index})).status,"applied");assert.deepEqual(received.at(-1),response);
 }
 assert.equal(answers,4);
}
if(scenario==="validation"){
 const row=await publish();
 for(const response of [{value:"unknown"},{confirmed:true},{cancelled:false},{value:"simple",cancelled:true},true,"simple",{value:"simple",id:"other"},{value:"simple",type:"extension_ui_response"}])await assert.rejects(accept(row,response));
 assert.equal(answers,0);assert.equal(ctx.operations.list().length,0);
 assert.equal(await acceptPiDialog(ctx,"slack",{id:"text",thread:"owner-thread",user:"owner",text:"> "+row.token+" simple"}),null);
 await assert.rejects(acceptPiDialog(ctx,"slack",{...event(row),interaction:{id:row.token,response:{value:"simple"}}}),/Malformed/);
 const legacy={id:"control",thread:"owner-thread",user:"owner",control:{action:"approval-respond",args:{id:row.token,response:{value:"simple"}}}};
 assert.equal((await acceptPiDialog(ctx,"slack",legacy)).status,"applied");
}
if(scenario==="text-command"){
 const row=await publish();
 const answer={id:"ans",thread:"owner-thread",user:"owner",text:"iyen answer "+row.token+" value simple"};
 assert.equal((await acceptPiDialog(ctx,"slack",answer)).status,"applied");assert.equal(answers,1);
}
if(scenario==="authorization"){
 const row=await publish();
 for(const patch of [{user:"guest"},{authority:"guest"},{thread:"other-thread"}])await assert.rejects(accept(row,undefined,patch));
 await assert.rejects(accept(row,undefined,{},"other"),/another owner/);
 await assert.rejects(acceptPiDialog(ctx,{id:"slack",owners:["intruder"]},event(row,undefined,{user:"intruder"})),/configured owner/);
 assert.equal(answers,0);cfg.ingress[0].owners=["different"];await assert.rejects(accept(row),/configured owner/);assert.equal(answers,0);
}
if(scenario==="dedup-notice"){
 const row=await publish();await pollPiDialogs(ctx);restart();await pollPiDialogs(ctx);assert.equal(notices,1);assert.equal((await pollPiDialogs(ctx))[0].token,row.token);
 const second=ask();second.id=second.request.id="second";dialogs=[ask(),second];const rows=await pollPiDialogs(ctx);await accept(row);
 await assert.rejects(accept(rows.find(r=>r.request.id==="second")),/another answer/);assert.equal(answers,1);
}
if(scenario==="notice-unknown"){
 failReply=true;const row=await publish();assert.equal(notices,1);assert.equal(ctx.outbox.list()[0].state,"unknown");restart();await pollPiDialogs(ctx);assert.equal(notices,1);
 await assert.rejects(accept(row),/confirmed delivery/);assert.equal(answers,0);
}
if(scenario==="lost-ack"){
 const row=await publish();loseAck=true;assert.equal((await accept(row)).status,"unknown");assert.equal(answers,1);restart();await pollPiDialogs(ctx);
 assert.equal((await accept(row)).status,"unknown");await assert.rejects(accept(row,undefined,{id:"another-answer"}),/Stale/);assert.equal(answers,1);assert.equal(ctx.operations.list()[0].state,"unknown");
}
if(scenario==="stale"){
 const row=await publish();dialogs=[];await pollPiDialogs(ctx);await assert.rejects(accept(row),/Stale/);assert.equal(answers,0);
}
if(scenario==="changed"){
 const row=await publish();dialogs=[ask("select",{title:"Changed request"})];await assert.rejects(accept(row),/snapshot/);await pollPiDialogs(ctx);assert.equal((await pollPiDialogs(ctx)).length,0);assert.equal(answers,0);
}
if(scenario==="secret-expired"){
 assert.equal(await publish("input",{secret:true,title:"secret-marker",prefill:"secret-marker"}),undefined);assert.equal(notices,0);
 dialogs=[{...ask(),expiresAt:"2000-01-01T00:00:00.000Z"}];assert.equal((await pollPiDialogs(ctx)).length,0);
 dialogs=[{...ask(),expiresAt:"not a date"}];assert.equal((await pollPiDialogs(ctx)).length,0);
 assert.equal(JSON.stringify(ctx.outbox.list()).includes("secret-marker"),false);
 const row=await publish("select",{timeout:100});await Bun.sleep(120);await assert.rejects(accept(row),/expired/);assert.equal(answers,0);
}
if(scenario==="unmapped"){
 activeTurnId="unknown";assert.equal(await publish(),undefined);assert.equal(notices,0);
 activeTurnId="turn-origin";ctx.inbox.put({...source,id:"duplicate"});assert.equal(await publish(),undefined);assert.equal(notices,0);
}
if(scenario==="epoch"){
 const row=await publish();await registry.update("lead",l=>({...l,runtime:{...l.runtime,generation:2}}));await assert.rejects(accept(row),/binding/);await pollPiDialogs(ctx);assert.equal(answers,0);
}
if(scenario==="hold"){
 const row=await publish();await registry.update("lead",l=>({...l,status:"paused",dispatchBlocked:true,runtime:{...l.runtime,held:true}}));await assert.rejects(accept(row),/held/);assert.equal(answers,0);
 await registry.update("lead",l=>({...l,status:"working",dispatchBlocked:false,runtime:{...l.runtime,held:false}}));assert.equal((await accept(row,undefined,{id:"fresh"})).status,"applied");
}
if(scenario==="source-race"){
 const row=await publish();onList=()=>{ctx.inbox.mark("origin",{text:"changed during observation"});onList=undefined;};await assert.rejects(accept(row),/source changed/);assert.equal(answers,0);
}
if(scenario==="epoch-race"){
 const row=await publish();onList=async()=>{await registry.update("lead",l=>({...l,runtime:{...l.runtime,generation:2}}));onList=undefined;};await assert.rejects(accept(row),/binding/);assert.equal(answers,0);
}
if(scenario==="receipt"){
 const row=await publish();onProof=()=>{ctx.inbox.mark("origin",{turnId:"forged-turn"});onProof=undefined;};await assert.rejects(accept(row),/source changed/);assert.equal(answers,0);
}
if(scenario==="source-epoch"){
 ctx.inbox.mark("origin",{attachmentInstance:"old-attachment"});assert.equal(await publish(),undefined);assert.equal(notices,0);
}
if(scenario==="offline"){
 const row=await publish();offline=true;assert.equal((await pollPiDialogs(ctx)).length,1);await assert.rejects(accept(row),/disconnected/);assert.equal(answers,0);
}
if(scenario==="active-turn"){
 const row=await publish();activeTurnId="replacement-turn";await assert.rejects(accept(row),/active turn/);assert.equal(answers,0);
}
if(scenario.startsWith("contract-")){
 const row=await publish();const result=await accept(row);assert.equal(result.status,scenario==="contract-valid"?"applied":"unknown");assert.equal(answers,scenario==="contract-valid"?1:0);
}
if(scenario==="original-auth"){
 ctx.inbox.mark("origin",{metadata:{...source.metadata,ingressAuthorization:{...source.metadata.ingressAuthorization,user:"imposter"}}});assert.equal(await publish(),undefined);assert.equal(notices,0);
}
if(scenario==="source-reuse"){
 const row=await publish();ctx.inbox.put({...source,id:"inbound:slack:owner-thread:answer-1",sourceMessageId:"answer-1"});await assert.rejects(accept(row),/already used/);assert.equal(answers,0);
}
if(scenario==="mutated-retry"){
 const row=await publish();await accept(row);await assert.rejects(accept(row,undefined,{metadata:{ts:"forged"}}),/another answer/);assert.equal(answers,1);
}
console.log("OK "+scenario);
`;
for (const scenario of ["text-command","roundtrip", "methods", "validation", "authorization", "dedup-notice", "notice-unknown", "lost-ack", "stale", "changed", "secret-expired", "unmapped", "epoch", "hold", "source-race", "epoch-race", "receipt", "source-epoch", "offline", "active-turn", "original-auth", "source-reuse", "mutated-retry", "contract-valid", "contract-source", "contract-turn"]) {
  test(`Pi dialogs ${scenario}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-dialogs-"));
    try {
      const script = join(dir, "check.ts"); writeFileSync(script, fixture.replace("ROOT", JSON.stringify(root)));
      const child = Bun.spawn([process.execPath, script, scenario, dir], { stdout: "pipe", stderr: "pipe" });
      const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ code, err: err.trim() }).toEqual({ code: 0, err: "" }); expect(out.trim()).toBe(`OK ${scenario}`);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 10000);
}
