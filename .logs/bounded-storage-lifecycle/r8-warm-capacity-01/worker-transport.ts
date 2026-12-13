import assert from "node:assert/strict";
import { parentPort } from "node:worker_threads";
import { Message,MessageType } from "@ts-drp/types";
import type { DRPNetworkNode } from "@ts-drp/types";
import type { SnapshotChunkProtocolPort, SnapshotChunkProtocolStream } from "@ts-drp/network/snapshot-transfer";
import { begin, context, end } from "./observer.js";

// Connected IPC byte transport only. Original native/protocol authorities stay
// within their once-created role realm; the parent routes, never grants trust.
export function workerPeer(id:string, connected:string[]) {
  assert(parentPort);
  const port = parentPort;
  let sequence = 0, closed = false, routingFailure:Error|undefined;
  let ingress:((message:Message)=>void)|undefined;
  let retainedIngress:((message:Message)=>void)|undefined,retainedPublisher:((targetPeerId?:string)=>Promise<void>)|undefined;
  const retainedDeliveries=new WeakSet<Message>(),historyEvents:unknown[]=[],retainedEvents:unknown[]=[];
  const topics = new Set<string>();
  const handlers = new Map<string,(stream:SnapshotChunkProtocolStream)=>Promise<void>>();
  const waiting = new Map<string,{peer:string;resolve:(value:unknown)=>void;reject:(error:unknown)=>void}>();
  const streams = new Map<string,{peer:string;queue:Uint8Array[];wake?:()=>void;failure?:Error}>();
  const serveJobs = new Set<Promise<unknown>>(), inboundJobs = new Set<Promise<unknown>>(), outgoingJobs = new Set<Promise<unknown>>();
  const historyJobs=new Set<Promise<unknown>>();
  const failures:{owner:string;error:unknown}[] = [];
  const readyPeers=new Set<string>();let readyWake:(()=>void)|undefined,joinStarted=false;
  const own = <T>(owner:string,jobs:Set<Promise<unknown>>,job:Promise<T>):Promise<T> => {
    jobs.add(job);
    // Both observers settle normally; no rejected catch/finally derivative floats.
    void job.then(()=>{jobs.delete(job);},error=>{jobs.delete(job);failures.push({owner,error});});
    return job;
  };
  const publications:unknown[] = [], streamBytes:unknown[] = [];
  const route = (peer:string, packet:unknown) => port.postMessage({kind:"route",target:peer,packet});
  const failRouting = (error:Error) => {
    if(routingFailure===undefined){routingFailure=error;failures.push({owner:"routing-channel",error});}
    readyWake?.();readyWake=undefined;
    closed=true;
    for(const pending of waiting.values())pending.reject(error);
    waiting.clear();
    for(const state of streams.values()){state.failure=error;state.wake?.();state.wake=undefined;}
  };
  const request = (peer:string, action:string, fields:Record<string,unknown>={}) => {
    assert(connected.includes(peer),"fixed connected simulation peer");
    const token = `${id}:${++sequence}`;
    return own("outgoing-request",outgoingJobs,new Promise<unknown>((resolve,reject)=>{
      if(routingFailure){reject(routingFailure);return;}
      waiting.set(token,{peer,resolve,reject});
      try{route(peer,{type:"request",token,action,...fields});}catch(error){waiting.delete(token);reject(error);}
    }));
  };
  const invokeRetainedPublisher=(target:string)=>{
    assert(!closed&&retainedPublisher,"original active room retained publisher required");
    const originalPublisher=retainedPublisher;
    return own("original-retained-publisher",historyJobs,Promise.resolve().then(()=>originalPublisher(target)));
  };
  const requestHistory=(strict:boolean)=>{
    const origin=begin();
    return own("retained-history-request",historyJobs,Promise.resolve().then(async()=>{
    assert(!closed,"no history work after original producer close");
    const responses=await Promise.all(connected.map(async peer=>{const available=await request(peer,"retained-history");historyEvents.push({peer,available,role:origin.role,transition:origin.transition});if(strict)assert.equal(available,true,"actual peer publisher callback must complete");return {peer,available};}));
    return {responses,qualification:"Actual original publisher callback completion, NOT native/live admission grant; stronger digest+projection checks still required."};
    }));
  };
  const stream = (peer:string, streamId:string, protocol:string):SnapshotChunkProtocolStream => {
    assert(!streams.has(streamId));
    const state:{peer:string;queue:Uint8Array[];wake?:()=>void;failure?:Error}={peer,queue:[]};
    streams.set(streamId,state);
    return {
      peerId:peer,connection:{id:streamId,multiaddr:"simulation:worker-ipc-no-socket",limited:false,protocol},
      read:async (maximum,options)=>{
        for (;;) {
          options.signal.throwIfAborted();
          if(state.failure)throw state.failure;
          const bytes=state.queue.shift();
          if(bytes){assert(bytes.byteLength<=maximum,"original protocol read ceiling");return bytes;}
          await new Promise<void>((resolve,reject)=>{
            const abort=()=>{state.wake=undefined;reject(options.signal.reason);};
            state.wake=()=>{options.signal.removeEventListener("abort",abort);resolve();};
            options.signal.addEventListener("abort",abort,{once:true});
          });
        }
      },
      write:async (bytes,options)=>{
        options.signal.throwIfAborted();
        streamBytes.push({protocol,bytes:bytes.byteLength,...context});
        await request(peer,"chunk",{streamId,bytes:Uint8Array.from(bytes)});
      },
      close:async ()=>{await request(peer,"close",{streamId});},
      abort:(reason)=>{
        state.failure=reason??new Error("simulation stream aborted");state.wake?.();state.wake=undefined;
        route(peer,{type:"abort",streamId,message:state.failure.message});
      },
    };
  };
  port.on("message",(message:any)=>{
    if(message.kind==="routing-failure"){failRouting(new Error(message.message));return;}
    if(message.kind!=="routed")return;
    const peer=message.source, packet=message.packet;
    assert(connected.includes(peer),"parent-bound routing identity");
    if(packet.type==="response") {
      const pending=waiting.get(packet.token);assert(pending && pending.peer===peer);
      waiting.delete(packet.token);
      if(packet.ok)pending.resolve(packet.value);else pending.reject(new Error(packet.error));
      return;
    }
    if(packet.type==="abort") {
      const state=streams.get(packet.streamId);assert(state && state.peer===peer);
      state.failure=new Error(packet.message);state.wake?.();state.wake=undefined;return;
    }
    assert.equal(packet.type,"request");
    const inbound = Promise.resolve().then(async ()=>{
      switch(packet.action) {
        case "retained-history": {
          // Startup can reach a connected worker before its room opens. This
          // is genuine callback unavailability, not a successful publication.
          if(closed||retainedPublisher===undefined)return false;
          await invokeRetainedPublisher(peer);return true;
        }
        case "retained-envelope": {
          assert(!closed&&retainedIngress,"original retained ingress handler required");
          const decoded=Message.decode(packet.bytes);assert.equal(decoded.sender,peer,"bound connected sender");
          retainedDeliveries.add(decoded);retainedEvents.push({sender:peer,bytes:packet.bytes.length,...context});
          retainedIngress(decoded);return true;
        }
        // Peer readiness is sent only after its own local jobs have drained.
        // Immediate ACK avoids waiting on this handler/counterpart marker.
        case "join-ready": {
          assert(!readyPeers.has(peer),"one cleanup readiness marker per peer");
          readyPeers.add(peer);readyWake?.();readyWake=undefined;return true;
        }
        case "gossip": ingress?.(Message.decode(packet.bytes));return true;
        case "open": {
          assert(!closed);const handler=handlers.get(packet.protocol);assert(handler,"original native material server required");
          const served=stream(peer,packet.streamId,packet.protocol);
          own("serve",serveJobs,Promise.resolve().then(()=>handler(served)).catch(primary=>{
            try{served.abort(primary instanceof Error?primary:new Error(String(primary)));}
            catch(secondary){throw new AggregateError([primary,secondary],"original serve failure plus abort routing failure",{cause:primary});}
            throw primary;
          }));
          return true;
        }
        case "chunk": {
          const state=streams.get(packet.streamId);assert(state && state.peer===peer);
          if(state.failure)throw state.failure;
          state.queue.push(Uint8Array.from(packet.bytes));state.wake?.();state.wake=undefined;return true;
        }
        case "close": {const state=streams.get(packet.streamId);assert(state && state.peer===peer);return true;}
        default:throw new Error("unknown simulation transport action");
      }
    }).then(value=>route(peer,{type:"response",token:packet.token,ok:true,value}),primary=>{
      try{route(peer,{type:"response",token:packet.token,ok:false,error:primary instanceof Error?primary.message:String(primary)});}
      catch(secondary){throw new AggregateError([primary,secondary],"original inbound failure plus response routing failure",{cause:primary});}
      throw primary;
    });
    own("inbound-request-and-response",inboundJobs,inbound);
  });
  const publish=async (_topic:string,message:Message):Promise<boolean>=>{
    const start=begin();assert(!closed);
    const bytes=Message.encode(message).finish();
    await Promise.all(connected.map(peer=>request(peer,"gossip",{bytes})));
    publications.push({peer:id,role:start.role,transition:start.transition,success:true,bytes:bytes.length});end("simulated-ipc-transport-publication",start);return true;
  };
  const send=async(peer:string,message:Message):Promise<void>=>{
    const start=begin();assert(!closed);assert.equal(message.sender,id,"original room publisher sender identity");
    const bytes=Message.encode(message).finish();await request(peer,"retained-envelope",{bytes});
    publications.push({peer:id,target:peer,retained:true,success:true,bytes:bytes.length,role:start.role,transition:start.transition});end("simulated-ipc-targeted-retained-publication",start);
  };
  const host=(protocol="/ts-drp/v3/snapshot-chunk/1.0.0"):SnapshotChunkProtocolPort=>{
    let portClosed=false;
    return {localPeerId:id,connectedPeers:()=>[...connected],close:async()=>{portClosed=true;},
      serve:handler=>{assert(!handlers.has(protocol));handlers.set(protocol,handler);return()=>{if(handlers.get(protocol)===handler)handlers.delete(protocol);};},
      open:async (peer,options)=>{
        options.signal.throwIfAborted();assert(!closed && !portClosed);
        const streamId=`${id}:stream:${++sequence}`;
        const opened=stream(peer,streamId,protocol);
        await request(peer,"open",{streamId,protocol});return opened;
      }};
  };
  const network={peerId:id,membershipVerifier:undefined,createSnapshotChunkProtocolHost:host,publishMessage:publish,
    gossipTopicFor:(message:Message)=>message.type===MessageType.MESSAGE_TYPE_V3_ENVELOPE&&!retainedDeliveries.has(message)&&topics.has(message.objectId)?message.objectId:undefined,broadcastMessage:async(message:Message)=>{await publish("",message);},sendMessage:send,
    start:async()=>{},stop:async()=>{},restart:async()=>{},subscribe:(topic:string)=>topics.add(topic),unsubscribe:(topic:string)=>topics.delete(topic),getSubscribedTopics:()=>[...topics],
    getAllPeers:()=>[...connected],getGroupPeers:()=>[],getMultiaddrs:()=>[],getBootstrapNodes:()=>[],getPeerMultiaddrs:async()=>[],connectToBootstraps:async()=>{},connect:async()=>{},disconnect:async()=>{},isDialable:async()=>true,
    changeTopicScoreParams:()=>{},removeTopicScoreParams:()=>{},subscribeToMessageQueue:()=>{},
  } as unknown as DRPNetworkNode;
  return {network,publications,streamBytes,historyEvents,retainedEvents,synchronizeRetainedHistory:()=>requestHistory(true),
    open:()=>({networkNode:network,close:()=>{closed=true;ingress=undefined;retainedIngress=undefined;retainedPublisher=undefined;},setIngressHandler:(_topic:string,handler:(message:Message)=>void,retainedHandler:(message:Message)=>void)=>{assert(!closed);ingress=handler;retainedIngress=retainedHandler;},setRetainedPublisher:(publisher:(targetPeerId?:string)=>Promise<void>)=>{assert(!closed);retainedPublisher=publisher;},requestRetainedHistory:()=>{void requestHistory(false);},openEphemeral:()=>{throw new Error("warm benchmark has no ephemeral transport");}}),
    join:async()=>{
      assert(!joinStarted,"one original transport cleanup join");joinStarted=true;
      // Native session close stops producers. Each peer independently sends
      // readiness only AFTER its own started jobs settle. A request ACK alone
      // does not establish the counterpart's readiness; await reciprocal facts.
      await Promise.allSettled([...serveJobs,...inboundJobs,...outgoingJobs,...historyJobs]);
      await Promise.allSettled(connected.map(peer=>request(peer,"join-ready")));
      while(readyPeers.size<connected.length&&!routingFailure)await new Promise<void>(resolve=>{readyWake=resolve;});
      for(;;){
        await Promise.allSettled([...serveJobs,...inboundJobs,...outgoingJobs,...historyJobs]);
        await new Promise<void>(resolve=>setImmediate(resolve));
        if(serveJobs.size===0 && inboundJobs.size===0 && outgoingJobs.size===0 && historyJobs.size===0 && waiting.size===0)break;
      }
      if(failures.length)throw new AggregateError(failures.map(row=>row.error),"original transport operations failed");
    },
    status:()=>({pendingRequests:waiting.size,serveJobs:serveJobs.size,inboundJobs:inboundJobs.size,outgoingJobs:outgoingJobs.size,historyJobs:historyJobs.size,historyRequests:historyEvents.length,retainedDeliveries:retainedEvents.length,operationFailures:failures.length,readyPeers:[...readyPeers],joinStarted,streams:streams.size,bufferedChunks:[...streams.values()].reduce((n,row)=>n+row.queue.length,0)}),
  };
}
