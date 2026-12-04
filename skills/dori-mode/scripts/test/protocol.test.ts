import { expect, test } from "bun:test";
import { RpcClient, type RpcMessage } from "../src/runtime/protocol.ts";

const harness = (handle: (msg: RpcMessage) => unknown, timeout = 200) => {
 const sent: RpcMessage[] = []; let closed = false;
 const rpc = new RpcClient({ send: line => { const msg = JSON.parse(line); sent.push(msg); if (msg.id !== undefined && msg.method) queueMicrotask(() => { const result = handle(msg); if (result !== undefined) rpc.feed(JSON.stringify({id:msg.id,result})+"\n"); }); }, close: () => {closed=true;} },timeout);
 return {rpc,sent,closed:()=>closed};
};
test("RPC correlates out-of-order responses, split frames and server requests independently", async () => {
 const h=harness(()=>undefined); const events: string[]=[];
 h.rpc.onNotification=m=>events.push(m.method!); h.rpc.onRequest=m=>events.push(String(m.id));
 const a=h.rpc.request("a",{}),b=h.rpc.request("b",{});
 h.rpc.feed('{"id":2,"res'); h.rpc.feed('ult":"second"}\n{"method":"event"}\n{"id":"s1","method":"approval"}\n{"id":1,"result":"first"}\n');
 expect(await a).toBe("first");expect(await b).toBe("second");expect(events).toEqual(["event","s1"]);h.rpc.disconnect();
});
test("ambiguous timeout never retries a mutation", async () => {
 const h=harness(()=>undefined,10);
 await expect(h.rpc.request("turn/start",{})).rejects.toThrow("unknown");expect(h.sent).toHaveLength(1);h.rpc.disconnect();
});
test("malformed transport rejects outstanding operations and closes transport", async () => {
 const h=harness(()=>undefined);const pending=h.rpc.request("thread/start",{});
 h.rpc.feed('not-json\n');await expect(pending).rejects.toThrow("Invalid JSON");expect(h.closed()).toBe(true);
});
