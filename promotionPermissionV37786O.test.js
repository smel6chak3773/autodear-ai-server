'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const src=fs.readFileSync(require('node:path').join(__dirname,'server.js'),'utf8');
const a=src.indexOf("app.post(\n  '/api/listings/:listingId/promotion/purchase',");
const b=src.indexOf('\n// Проверка результата операции БЕЗ списания.',a);
assert.ok(a>=0&&b>a);
function fixture(opts={}){
  let handler; const calls=[],logs=[];
  vm.runInNewContext(src.slice(a,b),{
    app:{post(p,h){assert.equal(p,'/api/listings/:listingId/promotion/purchase');handler=h}},
    resolveReferralAuthenticatedUser:async()=>({user:opts.noAuth?null:{id:'actor-test'}}),
    supabaseServiceRole:opts.noService?null:{rpc:async(name,params)=>{calls.push({name,params});if(opts.throwRpc)throw Error('offline');return opts.error?{error:{message:opts.error,code:'P0001'},data:null}:{data:opts.data??{ok:true,listingId:'listing-test',duplicate:false},error:null}}},
    console:{error(...args){logs.push(args)}}
  });
  async function call(body={operationKey:'listing-promotion:test-1234',walletType:'business',services:['raise24h']}){
    const res={statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}};
    await handler({body,params:{listingId:'listing-test'}},res);return res;
  }
  return {call,calls,logs};
}
test('SQL permission denial maps to existing mobile code and HTTP 403',async()=>{const f=fixture({error:'PROMOTION_WALLET_PERMISSION_REQUIRED'});const r=await f.call();assert.equal(r.statusCode,403);assert.equal(r.body.error,'PROMOTION_BUSINESS_PAYMENT_FORBIDDEN');assert.equal(r.body.ok,false);assert.equal(f.calls.length,1);assert.equal(f.logs[0][1].tag,'PROMOTION_WALLET_PERMISSION_REQUIRED');});
test('existing forbidden link and business payment errors preserved',async()=>{for(const tag of ['PROMOTION_LINK_FORBIDDEN','PROMOTION_BUSINESS_PAYMENT_FORBIDDEN']){const f=fixture({error:tag});const r=await f.call();assert.equal(r.statusCode,403);assert.equal(r.body.error,tag);}});
test('existing conflict and active codes preserved',async()=>{for(const tag of ['PROMOTION_ALREADY_ACTIVE: raise24h','PROMOTION_OPERATION_CONFLICT']){const f=fixture({error:tag});const r=await f.call();assert.equal(r.statusCode,409);assert.equal(r.body.error,tag.split(':')[0]);}});
test('invalid wallet error preserved',async()=>{const r=await fixture({error:'PROMOTION_WALLET_INVALID'}).call();assert.equal(r.statusCode,400);assert.equal(r.body.error,'PROMOTION_WALLET_INVALID');});
test('insufficient funds status and tag preserved',async()=>{const r=await fixture({error:'PROMOTION_CHARGE_REJECTED: INSUFFICIENT_FUNDS'}).call();assert.equal(r.statusCode,409);assert.equal(r.body.error,'PROMOTION_CHARGE_REJECTED');});
test('unknown and transport errors are not mistaken for permission denial',async()=>{for(const [opts,tag] of [[{error:'offline'},'PROMOTION_PURCHASE_FAILED'],[{throwRpc:true},'PROMOTION_PURCHASE_UNAVAILABLE']]){const r=await fixture(opts).call();assert.equal(r.statusCode,503);assert.equal(r.body.error,tag);}});
test('successful purchase and duplicate response preserved',async()=>{for(const duplicate of [false,true]){const f=fixture({data:{ok:true,listingId:'listing-test',duplicate}});const r=await f.call();assert.equal(r.statusCode,200);assert.equal(r.body.duplicate,duplicate);assert.equal(f.calls.length,1);assert.equal(f.calls[0].name,'autodear_buy_listing_promotion_v3550');assert.equal(f.calls[0].params.p_actor_auth_id,'actor-test');}});
test('no auth, no service, and invalid input never call RPC',async()=>{for(const [opts,body,status] of [[{noAuth:true},undefined,401],[{noService:true},undefined,503],[{}, {},400]]){const f=fixture(opts);assert.equal((await f.call(body)).statusCode,status);assert.equal(f.calls.length,0);}});
