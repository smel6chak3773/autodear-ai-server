'use strict';
const assert=require('node:assert/strict');
const {createWorker}=require('./autoreplyWorkerV3925');
const {createGenerator}=require('./autoreplyV3924');
const env={AUTODEAR_AUTOREPLY_AI_V3924_ENABLED:'true',AUTODEAR_AUTOREPLY_WORKER_V3925_ENABLED:'true',AUTODEAR_AUTOREPLY_SEND_V3925_ENABLED:'true'};
const claim={ok:true,state:'CLAIMED',jobId:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',claimToken:'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb',contextHash:'a'.repeat(32),context:{accountType:'personal',tone:'natural',allowedTopics:['price'],facts:{subject:'Стартер',listingPrice:6500},history:[],customerMessage:'Почём?'}};
(async()=>{
  let calls=[], paid=0, allowBudget=false, current=claim;
  const db={rpc:async(name,args)=>{calls.push([name,args]);return {data:name.includes('_claim_')?current:name.includes('reserve_ai')?{ok:true,state:allowBudget?'RESERVED':'LIMIT'}:{ok:true,state:'SENT'}};}};
  const client={responses:{create:async()=>{paid++;return {status:'completed',output_text:JSON.stringify({action:'answer',keys:['listingPrice'],greet:false,tone:'natural',handoff:false})};}}};
  const tick=createWorker({db,client,env});
  await tick();assert.equal(paid,0);assert.deepEqual(calls.map(x=>x[0]),['autodear_autoreply_claim_v3923','autodear_autoreply_send_v3925']);assert.equal(calls[1][1].p_source,'local');assert.match(calls[1][1].p_reply,/6.500/u);
  current={...claim,context:{...claim.context,customerMessage:'Какова окончательная стоимость этого стартера в моём случае?'}};calls=[];await tick();assert.equal(paid,0);assert.deepEqual(calls.map(x=>x[0]),['autodear_autoreply_claim_v3923','autodear_autoreply_reserve_ai_v3925','autodear_autoreply_release_v3923']);assert.equal(calls[2][1].p_result,'NEEDS_OWNER');
  allowBudget=true;calls=[];await tick();assert.equal(paid,1);assert.equal(calls[2][0],'autodear_autoreply_send_v3925');assert.equal(calls[2][1].p_source,'ai');
  current={ok:true,state:'DISABLED'};calls=[];await tick();assert.equal(calls.length,1);
  calls=[];await createWorker({db,client,env:{}})();assert.equal(calls.length,0);
  console.log('AUTOREPLY WORKER: PASS | LOCAL ZERO AI / GLOBAL BUDGET / AI SEND / DISABLED');
})().catch(e=>{console.error(e);process.exitCode=1;});
