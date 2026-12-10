const assert=require('node:assert/strict');
const {createGenerator}=require('./autoreplyV3924');
const env={AUTODEAR_AUTOREPLY_AI_V3924_ENABLED:'true'};
let calls=0;
const gen=createGenerator({env,client:{responses:{create:async()=>{calls++;throw Error('unexpected AI')}}}});
const base={accountType:'personal',tone:'natural',allowedTopics:['greeting','price'],facts:{subject:'Стартер',listingPrice:6500}};
const c=(msg,extra={},history=[])=>({...base,...extra,customerMessage:msg,history:[...history,{speaker:'customer',text:msg}]});
(async()=>{
 for(const phrase of ['Доброе утро','Добрый день','Добрый вечер','Здравствуйте']){
   let a=await gen(c(phrase+'!'));assert.equal(a.text,phrase+'!');assert.equal(a.generationSource,'local');
   a=await gen(c(phrase+', сколько стоит?'));assert(a.text.startsWith(phrase+'! Стоимость'));
 }
 assert.equal((await gen(c('Привет!',{tone:'friendly'}))).text,'Привет!');
 assert.equal((await gen(c('Привет!',{tone:'professional'}))).text,'Здравствуйте!');
 assert.match((await gen(c('Сколько стоит?',{},[{speaker:'customer',text:'Добрый вечер!'}]))).text,/^Добрый вечер! Стоимость/);
 assert.equal((await gen(c('Доброе утро!',{},[{speaker:'assistant',text:'Здравствуйте!'}]))).state,'NO_ANSWER');
 assert.equal((await gen(c('Доброе утро, сколько стоит?',{allowedTopics:['price']}))).text,'Стоимость — 6\u00a0500 ₽.');
 assert.equal(calls,0);
 console.log('GREETING TESTS: PASS | MORNING / DAY / EVENING / TONE / MULTI-MESSAGE / NO REPEAT / PERMISSIONS / ZERO AI');
})().catch(e=>{console.error(e);process.exitCode=1});
