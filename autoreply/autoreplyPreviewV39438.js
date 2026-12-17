'use strict';
const {createGenerator}=require('./autoreplyV3924');
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const str=(v,n)=>typeof v==='string'&&v.length<=n;
function formFacts(form,c){
 const f={categoryId:form.categoryId,subject:form.subject};
 if(c.use_listing_price===true){if(Number.isSafeInteger(form.listingPrice))f.listingPrice=form.listingPrice;}
 // Explicitly hypothetical publication status. No inventory or rental assumptions.
 if(c.use_listing_price===true &&
     c.enabled_topics.includes('price') &&
     Number.isSafeInteger(form.finalPrice) &&
     Number.isSafeInteger(form.listingPrice) &&
     form.finalPrice>0 &&
     form.finalPrice<=form.listingPrice){
    f.finalPrice=form.finalPrice;
  }
  if(form.listingActive===true)f.listingActive=true;
 for(const k of ['brand','model','year','mileage'])if(form[k]!==undefined)f[k]=form[k];
 for(const [k,v,permission] of [['address','pickup_address','allow_address'],['phone','contact_phone','allow_phone'],['workingHours','working_hours','allow_working_hours'],['delivery','delivery_details'],['payment','payment_details'],['warranty','warranty_details'],['services','service_details'],['customInstructions','custom_instructions'],['handoffReply','handoff_reply'],['customQuestions','custom_questions']])if(!permission||c[permission]===true)f[k]=c[v];
 return f;
}
function createPreviewHandler({resolveUser,validate,reserve,env=process.env}={}){
 const generate=createGenerator({env:{AUTODEAR_AUTOREPLY_LOCAL_V39241_ENABLED:'true',AUTODEAR_AUTOREPLY_AI_V3924_ENABLED:'false'}});
 const active=new Set();let running=0;
 return async(req,res)=>{
 const fail=(status,error)=>res.status(status).json({ok:false,error});
 res.set('Cache-Control','no-store');
 if(env.AUTODEAR_AUTOREPLY_PREVIEW_V39438_ENABLED!=='true')return fail(404,'PREVIEW_DISABLED');
 const b=req.body;
 if(!object(b)||Buffer.byteLength(JSON.stringify(b),'utf8')>65536||!['personal','business'].includes(b.accountType)||!str(b.workspaceId,36)||(b.accountType==='personal'?b.workspaceId!=='':!UUID.test(b.workspaceId))||!(b.listingId===null||(str(b.listingId,500)&&b.listingId.trim().length>0))||!object(b.config)||!object(b.form)||!str(b.question,2000)||!b.question.trim()||!Array.isArray(b.history)||b.history.length>7||b.history.some(h=>!object(h)||!['customer','assistant'].includes(h.speaker)||!str(h.text,2000)||!h.text.trim()))return fail(400,'PREVIEW_INVALID');
 const f=b.form;
 if(!str(f.categoryId,100)||!f.categoryId.trim()||!str(f.subject,500)||Object.keys(f).some(k=>!['categoryId','subject','listingActive','listingPrice','finalPrice','brand','model','year','mileage'].includes(k))||['brand','model'].some(k=>f[k]!==undefined&&!str(f[k],100))||['listingPrice','year','mileage'].some(k=>f[k]!==undefined&&(!Number.isSafeInteger(f[k])||f[k]<0||f[k]>999999999))||(f.listingActive!==undefined&&typeof f.listingActive!=='boolean'))return fail(400,'PREVIEW_FORM_INVALID');
 if(f.finalPrice!==undefined&&(
    !Number.isSafeInteger(f.finalPrice)||
    !Number.isSafeInteger(f.listingPrice)||
    f.finalPrice<1||
    f.finalPrice>999999999||
    f.finalPrice>f.listingPrice||
    !['transport','water_transport','parts',
      'tires_wheels','business_sale'].includes(f.categoryId)
  ))return fail(400,'PREVIEW_FORM_INVALID');
  if(running>=8)return fail(429,'PREVIEW_BUSY');
 running++;let actor,locked=false;
 try{
 const auth=await resolveUser(req);actor=auth?.user?.id;
 if(typeof actor!=='string'||!UUID.test(actor))return fail(401,'AUTH_REQUIRED');
 if(active.has(actor))return fail(429,'PREVIEW_BUSY');
 active.add(actor);locked=true;
 const v=await validate(req,{p_expected_auth_id:actor,p_account_type:b.accountType,p_workspace_id:b.workspaceId,p_listing_id:b.listingId,p_config:b.config});
 if(v?.ok!==true||v.state!=='PREVIEW_READY'||v.previewOnly!==true||v.accountType!==b.accountType||v.workspaceId!==b.workspaceId||v.listingId!==b.listingId||!UUID.test(v.ownerAuthId||'')||!object(v.config)||v.config.enabled!==true||!Array.isArray(v.config.enabled_topics))return fail(403,'PREVIEW_SCOPE_OR_CONFIG');
 const q=await reserve(actor);
 if(q?.state==='PREVIEW_LIMIT_REACHED')return fail(429,'PREVIEW_LIMIT_REACHED');
 if(q?.ok!==true||q.state!=='RESERVED'||!Number.isInteger(q.remaining)||q.remaining<0||q.remaining>29)return fail(503,'PREVIEW_QUOTA_UNAVAILABLE');
 const result=await generate({accountType:b.accountType,tone:v.config.tone,allowedTopics:v.config.enabled_topics,facts:formFacts(f,v.config),history:[...b.history,{speaker:'customer',text:b.question}],customerMessage:b.question});
 return res.json({ok:true,previewOnly:true,source:'local',remaining:q.remaining,state:result.state,...(result.state==='DRAFT'?{text:result.text,handoff:result.handoff}:{})});
 }catch(_){return fail(503,'PREVIEW_UNAVAILABLE');}finally{if(locked)active.delete(actor);running--;}
 };
}
module.exports={createPreviewHandler};
