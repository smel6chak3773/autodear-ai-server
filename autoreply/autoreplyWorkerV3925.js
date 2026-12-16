'use strict';
const {createGenerator,generationEnabled}=require('./autoreplyV3924');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const canSend = (db, env) => Boolean(db) && env.AUTODEAR_AUTOREPLY_WORKER_V3925_ENABLED === 'true' &&
  env.AUTODEAR_AUTOREPLY_SEND_V3925_ENABLED === 'true' && generationEnabled(env);
function createWorker({db,client,env=process.env,generate,log=()=>{}}={}){
  let running=false;
  const rpc=async(name,args={})=>{
    const request=db.rpc(name,args);
    const r=await (typeof request.abortSignal==='function'
      ? request.abortSignal(AbortSignal.timeout(10000)) : request);
    if(r?.error||!r?.data||typeof r.data!=='object')throw Error('RPC_FAILED');
    return r.data;
  };
  const runGenerator=generate||createGenerator({client,env,reserveAi:async claim=>{
    if(!canSend(db,env)||env.AUTODEAR_AUTOREPLY_AI_V3924_ENABLED!=='true'||
       !claim||!UUID.test(claim.jobId)||!UUID.test(claim.claimToken))return false;
    const r=await rpc('autodear_autoreply_reserve_ai_v3925',{p_job_id:claim.jobId,p_claim_token:claim.claimToken});
    return r.ok===true&&r.state==='RESERVED'&&canSend(db,env)&&
      env.AUTODEAR_AUTOREPLY_AI_V3924_ENABLED==='true';
  }});
  return async function tick(){
    if(running||!canSend(db,env))return;
    running=true;
    try{
      // One job per tick; no polling or paid calls when off.
      const j=await rpc('autodear_autoreply_claim_v3923');
      if(j.state!=='CLAIMED')return;
      if(j.ok!==true||!UUID.test(j.jobId)||!UUID.test(j.claimToken)||!(/^[0-9a-f]{32}$/i.test(j.contextHash))||!j.context)throw Error('INVALID_CLAIM');
      const args={p_job_id:j.jobId,p_claim_token:j.claimToken};
      if(!canSend(db,env)){
        await rpc('autodear_autoreply_release_v3923',{...args,p_result:'RETRY'});
        return;
      }
      const result=await runGenerator(j.context,j);
      if(!canSend(db,env)||(result?.generationSource==='ai'&&env.AUTODEAR_AUTOREPLY_AI_V3924_ENABLED!=='true')){
        await rpc('autodear_autoreply_release_v3923',{...args,p_result:'RETRY'});
        return;
      }
      if(result?.state==='DRAFT'&&typeof result.text==='string'&&result.text.trim()&&result.text.length<=2000&&['local','ai'].includes(result.generationSource)&&typeof result.handoff==='boolean'){
        const r=await rpc('autodear_autoreply_send_v3925',{...args,p_context_hash:j.contextHash,p_reply:result.text,p_handoff:result.handoff,p_source:result.generationSource});
        if(r.ok!==true&&r.state!=='CLAIM_NOT_ACTIVE')throw Error('SEND_FAILED');
      }else{
        const state=result?.state;
        const reason=state==='RETRY'||state==='UNAVAILABLE'?'RETRY':state==='NO_ANSWER'?'NO_ANSWER':state==='DISABLED'?'INVALID_CONTEXT':'NEEDS_OWNER';
        await rpc('autodear_autoreply_release_v3923',{...args,p_result:reason});
      }
    }catch{log('AUTOREPLY_WORKER_ERROR');}finally{running=false;}
  };
}
function start({db,client,env=process.env}={}){
  if(!canSend(db,env))return;
  const tick=createWorker({db,client,env,log:code=>console.warn('[AUTODEAR]',code)});
  setInterval(()=>{void tick();},5000);
  console.log('[AUTODEAR] AUTOREPLY_WORKER_V3925_ENABLED');
}
module.exports={createWorker,start};
