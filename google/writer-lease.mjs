// One bounded Firestore lease for every writer sharing releases/. There is
// no delete permission or client-provided expiry. The server's updateTime
// is both the clock reference and the fencing token used at activation.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { id } from "./release.mjs";

const path="website/publisherLease";
export const leaseMs=600_000;
const drainMs=60_000;
const idle={owner:{stringValue:""},candidate:{stringValue:""}};
export class LeaseConflict extends Error {}
function conflict(){throw new LeaseConflict("Website writer busy or superseded");}

export function writerLease({doc,commit,database,clock=Date.now}) {
  const update=(fields,stamp)=>({
    update:{name:database+"/"+path,fields},
    currentDocument:stamp?{updateTime:stamp}:{exists:false},
  });
  return async function exclusive(candidate,run) {
    assert(candidate==="cleanup" || id.test(candidate));
    const previous=await doc(path);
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
    const acquired=await commit([update({owner:{stringValue:owner},candidate:{stringValue:candidate}},previous?.updateTime)]);
    if(!acquired)conflict();
    const stamp=acquired.writeResults[0].updateTime;
    const start=Date.parse(stamp);
    assert(Number.isFinite(start));
    const writeUntil=start+leaseMs-drainMs;
    const release=update(idle,stamp);
    let complete=false;
    function check(){
      const now=clock();
      if(complete || now<start-30_000 || now>=writeUntil)conflict();
    }
    async function verify(){
      check();
      const current=await doc(path);
      if(current?.updateTime!==stamp || current.fields.owner.stringValue!==owner)conflict();
      check();
    }
    try{
      await verify();
      return await run({candidate,verify,check,writeUntil,release,done(){complete=true;}});
    }finally{
      // A lost activation response or expired lease may already have a
      // successor. Never unlock anything other than our exact acquisition.
      if(!complete)await commit([release]);
    }
  };
}
