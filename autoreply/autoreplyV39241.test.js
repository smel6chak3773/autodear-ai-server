'use strict';
const assert=require('node:assert/strict');
const {createGenerator}=require('./autoreplyV3924');
const base={accountType:'business',tone:'natural',allowedTopics:['greeting','price','address','phone','working_hours','payment','delivery','warranty','availability'],facts:{subject:'Стартер',listingPrice:6500,address:'ул. Промышленная, 15',phone:'+7 999 123 45 67',workingHours:'ежедневно с 9:00 до 19:00',payment:'картой или наличными',delivery:'СДЭК',warranty:'14 дней',sellerAvailabilityPolicy:'Все в наличии'}};
const ctx=(message,earlier=[],override={})=>({...base,customerMessage:message,history:[...earlier,{speaker:'customer',text:message}],...override});
const env={AUTODEAR_AUTOREPLY_AI_V3924_ENABLED:'true',AUTODEAR_AUTOREPLY_LOCAL_DAILY_LIMIT:'1'};
let calls=0;
const client={responses:{create:async()=>{calls++;return {status:'completed',output_text:JSON.stringify({action:'answer',keys:['listingPrice'],greet:false,tone:'natural',handoff:true})};}}};
(async()=>{
  const gen=createGenerator({client,env});
  for(const [message,pattern] of [['Почём?',/6\s500 ₽/],['Почём стартер?',/6\s500 ₽/],['Здравствуйте, сколько стоит?',/Здравствуйте! Стоимость/],['Где забрать?',/Промышленная, 15/],['До скольки работаете?',/Работаем ежедневно/],['Картой можно?',/картой или наличными/],['Есть доставка?',/СДЭК/],['Гарантия имеется?',/14 дней/],['Номер телефона?',/999 123/]]){
    const result=await gen(ctx(message));assert.equal(result.state,'DRAFT',message);assert.equal(result.generationSource,'local');assert.match(result.text,pattern);
  }
  assert.equal((await gen(ctx('В наличии?'))).state,'NEEDS_OWNER');
  assert.equal((await gen(ctx('Спасибо!'))).state,'NO_ANSWER');
  assert.equal((await gen(ctx('Где забрать?',[],{allowedTopics:['price']}))).state,'NEEDS_OWNER');
  assert.equal((await gen(ctx('Сколько стоит?',[],{facts:{subject:'Стартер',listingPrice:0}}))).state,'NEEDS_OWNER');
  assert.equal((await gen(ctx('Сколько стоит?',[],{facts:{...base.facts,listingPrice:7900}}))).text,'Стоимость — 7 900 ₽.');
  assert.equal((await gen(ctx('Почём?',[],{facts:{...base.facts,pricePerDay:900}}))).text,'Стоимость аренды за сутки — 900 ₽.');
  assert.equal((await gen(ctx('Здравствуйте, какой адрес?', [{speaker:'assistant',text:'Здравствуйте!'}]))).text.includes('Здравствуйте'),false);
  assert.equal(calls,0);
  const complex=await gen(ctx('Цена окончательная или уступите?'));assert.equal(complex.generationSource,'ai');assert.equal(calls,1);
  assert.equal((await gen(ctx('Цена без доставки?'))).state,'RATE_LIMITED');
  assert.equal((await gen(ctx('Почём?'))).generationSource,'local');assert.equal(calls,1);
  const fallback=createGenerator({client,env:{...env,AUTODEAR_AUTOREPLY_LOCAL_DAILY_LIMIT:'20'}});
  for(const message of ['Не надо адрес','Отправите СДЭКом?','Завтра в 11 можно забрать?','Сколько стоит и где забрать?','Забронируйте','Цена за 2 штуки?'])assert.equal((await fallback(ctx(message))).generationSource,'ai',message);
  assert.equal((await fallback(ctx('Где забрать?',[{speaker:'customer',text:'Скидку сделаете?'}]))).generationSource,'ai');
  assert.equal((await createGenerator({env})(ctx('Какая цена?'))).generationSource,'local');
  assert.equal((await createGenerator({env:{}})(ctx('Какая цена?'))).state,'DISABLED');
  assert.equal((await createGenerator({client,env:{...env,AUTODEAR_AUTOREPLY_LOCAL_V39241_ENABLED:'false'}})(ctx('Почём?'))).generationSource,'ai');
  console.log('LOCAL ROUTING: PASS | ZERO API SIMPLE / LIVE FACTS / MISSING FACTS / PERMISSIONS / CONTEXT FALLBACK / DAILY LIMIT / DISABLED');
})().catch(e=>{console.error(e);process.exitCode=1;});
