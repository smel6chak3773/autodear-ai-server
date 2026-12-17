'use strict';
const assert=require('node:assert/strict');
const {createPreviewHandler}=require('./autoreplyPreviewV39438');
const actor='11111111-1111-4111-8111-111111111111';
const base={accountType:'personal',workspaceId:'',listingId:null,config:{enabled:true},form:{categoryId:'parts',subject:'Lamp',listingPrice:1500,listingActive:true},question:'Цена?',history:[]};
let auth=true,denied=false,limit=false,calls=0;const env={AUTODEAR_AUTOREPLY_PREVIEW_V39438_ENABLED:'true'};
const handler=createPreviewHandler({env,resolveUser:async()=>({user:auth?{id:actor}:null}),validate:async(req,a)=>denied?null:{ok:true,state:'PREVIEW_READY',previewOnly:true,accountType:a.p_account_type,workspaceId:a.p_workspace_id,listingId:a.p_listing_id,ownerAuthId:actor,config:{enabled:true,tone:'natural',enabled_topics:['price','listing_details','phone'],use_listing_price:true,allow_phone:false,contact_phone:'+79990000000'}},reserve:async()=>{calls++;return limit?{state:'PREVIEW_LIMIT_REACHED'}:{ok:true,state:'RESERVED',remaining:29}}});
async function run(body=base){let status=200,data;const res={set(){},status(n){status=n;return this},json(v){data=v;return this}};await handler({body},res);return {status,data};}
(async()=>{
 let r=await run();assert.equal(r.status,200);assert.match(r.data.text,/1\s500/);assert.equal(r.data.previewOnly,true);
 r=await run({...base,question:'Телефон?'});assert.equal(r.data.state,'NEEDS_OWNER');assert(!JSON.stringify(r).includes('79990000000'));
 auth=false;r=await run();assert.equal(r.status,401);auth=true;
 denied=true;r=await run({...base,listingId:'foreign'});assert.equal(r.status,403);denied=false;
 assert.equal(calls,2);
 r=await run({...base,form:{...base.form,phone:'x'}});assert.equal(r.status,400);
 r=await run({...base,history:Array(8).fill({speaker:'customer',text:'x'})});assert.equal(r.status,400);
 r=await run({...base,accountType:'business'});assert.equal(r.status,400);

 const finalForm={...base.form,finalPrice:1400};

 r=await run({...base,form:finalForm,question:'Цена?'});
 assert.equal(r.status,200);
 assert.match(r.data.text,/1\s500/);
 assert.doesNotMatch(r.data.text,/1\s400/);

 for(const question of [
   'Торг есть?',
   'Какая крайняя цена?',
   'Какая окончательная цена?',
   'За 1200 заберу'
 ]){
   r=await run({...base,form:finalForm,question});
   assert.equal(r.status,200,question);
   assert.equal(r.data.state,'DRAFT',question);
   assert.match(r.data.text,/1\s400/,question);
   assert.equal(r.data.handoff,false,question);
 }

 const beforeInvalid=calls;

 for(const finalPrice of [
   0,-1,1501,1.5,'1400',null,1000000000
 ]){
   r=await run({
     ...base,
     form:{...base.form,finalPrice}
   });
   assert.equal(r.status,400);
 }

 r=await run({
   ...base,
   form:{...finalForm,categoryId:'job'}
 });
 assert.equal(r.status,400);

 r=await run({
   ...base,
   form:{...finalForm,listingPrice:undefined}
 });
 assert.equal(r.status,400);

 assert.equal(calls,beforeInvalid);

 console.log('FINAL PRICE PREVIEW: 14/14 PASS');

 limit=true;r=await run();assert.equal(r.status,429);limit=false;
 env.AUTODEAR_AUTOREPLY_PREVIEW_V39438_ENABLED='false';r=await run();assert.equal(r.status,404);
 console.log('PREVIEW ROUTE: price / privacy / auth / scope / quota / input / gate PASS');
})().catch(e=>{console.error(e);process.exitCode=1});
