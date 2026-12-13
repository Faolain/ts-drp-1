export const spans: { phase: string; role: string; transition: number; begin: number; end: number; milliseconds: number }[] = [];
export const context = { role: "initialization", transition: -1, preparation:false, command:"initialization", ordinal:-1 };
export type StartToken=Readonly<{begin:number;role:string;transition:number;preparation:boolean}>;
export function begin(): StartToken { return Object.freeze({begin:performance.now(),role:context.role,transition:context.transition,preparation:context.preparation}); }
export function end(phase: string, start: StartToken): void {
  const stop = performance.now();
  spans.push({ phase:start.preparation?"test-preparation:"+phase:phase, role:start.role,transition:start.transition, begin: start.begin, end: stop, milliseconds: stop - start.begin });
}
Object.assign(globalThis, { __warmBegin: begin, __warmEnd: end });

export const proofEvents: unknown[] = [];
export let proofEventsTruncated = false;
export let proofObserverMilliseconds = 0;
export const proofOwnerSummaries = new Map<number, {owner:number;initialBytes:number;chargedBytes:number;unknownBytes:number;forecastMaximum?:number;forecasts:number}>();
let proofOwner = 0;
const proofOwnerIds = new WeakMap<object, number>();
function proofEvent(event: Readonly<Record<string, unknown>>): void {
  const start = performance.now();
  if (typeof event.owner === "number") {
    let summary=proofOwnerSummaries.get(event.owner);
    if(!summary){summary={owner:event.owner,initialBytes:typeof event.chargedBytes==="number"?event.chargedBytes:0,chargedBytes:0,unknownBytes:0,forecasts:0};proofOwnerSummaries.set(event.owner,summary);}
    if(typeof event.chargedBytes==="number")summary.chargedBytes=Math.max(summary.chargedBytes,event.chargedBytes);
    if(typeof event.unknownBytes==="number")summary.unknownBytes=Math.max(summary.unknownBytes,event.unknownBytes);
    if(event.kind==="complete-proof-forecast"&&Array.isArray(event.fullFutureProofEnvelopeByteLengths)){
      summary.forecasts++;summary.forecastMaximum=Math.max(summary.forecastMaximum??0,...event.fullFutureProofEnvelopeByteLengths as number[]);
    }
  }
  if (proofEvents.length < 50_000) proofEvents.push({ ...event, ...context, time: start });
  else proofEventsTruncated = true;
  proofObserverMilliseconds += performance.now() - start;
}
Object.assign(globalThis, {
  __warmProofOwner: () => ++proofOwner,
  __warmProofEvent: proofEvent,
  __warmBindProofOwner: (owner: object, id: number) => proofOwnerIds.set(owner, id),
  __warmProofIdentity: (owner: object) => proofOwnerIds.get(owner),
});
