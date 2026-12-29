// One bounded Firestore lease for every writer sharing releases/. There is
// no delete permission or client-provided expiry. The server's updateTime
// is both the clock reference and the fencing token used at activation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { id } from "./release.mjs";

const path="website/publisherLease";
export const leaseMs=600_000;
export const writeBudgetMs=leaseMs-60_000; // Keep the final minute for draining.
const idle={owner:{stringValue:""},candidate:{stringValue:""}};
export class LeaseConflict extends Error {}
function conflict(){throw new LeaseConflict("Website writer busy or superseded");}

export function writerLease({doc,commit,database,clock=Date.now}) {
  const update=(fields,stamp)=>({
    update:{name:database+"/"+path,fields},
    currentDocument:stamp?{updateTime:stamp}:{exists:false},
  });
  return async function exclusive(candidate,run,deadline=Infinity) {
    assert(candidate==="cleanup" || id.test(candidate));
    function beforeAcquire(){
      const left=deadline-clock();
      if(left<=0)conflict();
      return left;
    }
    beforeAcquire();
    const previous=await doc(path,beforeAcquire);
    if(previous){
      const owner=previous.fields.owner?.stringValue;
      assert(typeof owner==="string");
      if(owner){
        const updated=Date.parse(previous.updateTime);
        assert(Number.isFinite(updated));
        if(clock()<updated+leaseMs)conflict();
      }else assert.deepEqual(previous.fields,idle);
    }
    const owner=randomUUID();
    beforeAcquire();
    const acquired=await commit([update({owner:{stringValue:owner},candidate:{stringValue:candidate}},
      previous?.updateTime)],beforeAcquire);
    if(!acquired)conflict();
    const stamp=acquired.writeResults[0].updateTime;
    const start=Date.parse(stamp);
    assert(Number.isFinite(start));
    const writeUntil=Math.min(start+writeBudgetMs,deadline);
    const release=update(idle,stamp);
    let complete=false;
    function remaining(){
      const now=clock();
      return complete || now<start-30_000 ? 0 : Math.max(0,writeUntil-now);
    }
    function check(){
      const left=remaining();
      if(!left)conflict();
      return left;
    }
    async function verify(){
      check();
      const current=await doc(path,check);
      if(current?.updateTime!==stamp || current.fields.owner.stringValue!==owner)conflict();
      check();
    }
    try{
      await verify();
      return await run({candidate,verify,check,remaining,writeUntil,release,done(){complete=true;}});
    }finally{
      // A lost activation response or expired lease may already have a
      // successor. Never unlock anything other than our exact acquisition.
      if(!complete)await commit([release]);
    }
  };
}
