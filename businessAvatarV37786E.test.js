'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(require('node:path').join(__dirname,'server.js'),'utf8');
const a=source.indexOf('app.patch("/api/account/business-avatar", async (req, res) => {');
const b=source.indexOf('app.get("/api/account/workspaces", async (req, res) => {',a);
assert.ok(a>=0&&b>a);
const actor='11111111-1111-4111-8111-111111111111', business='22222222-2222-4222-8222-222222222222';
const host='https://test.supabase.co', path=actor+'/business/'+business+'/avatar-1790000000000.jpg';
const url=host+'/storage/v1/object/public/avatars/'+path;
function fixture(opts={}){
  let handler; const calls=[],clients=[];
  vm.runInNewContext(source.slice(a,b),{
    app:{patch(p,h){assert.equal(p,'/api/account/business-avatar');handler=h}},
    URL, console:{error(){}},
    resolveAuthenticatedUser:async()=>({user:opts.unauth?null:{id:actor}}),
    supabaseUrl:opts.host??host,supabaseAnonKey:opts.noKey?'':'anon-test',
    createClient(base,key,config){clients.push({base,key,config});return {rpc:async(name,params)=>{calls.push({name,params});if(opts.throwRpc)throw Error('private');return opts.error?{error:opts.error,data:null}:{data:opts.data??url,error:null}}}},
  });
  async function call(body={businessId:business,avatarUrl:url},authorization='Bearer user-jwt'){
    const res={statusCode:200,status(n){this.statusCode=n;return this},json(body){this.body=body;return this}};
    await handler({body,headers:{authorization}},res);return res;
  }
  return {call,calls,clients};
}
test('valid avatar uses exact RPC and caller JWT, not service key',async()=>{const f=fixture();const r=await f.call();assert.equal(r.statusCode,200);assert.equal(r.body.avatarUrl,url);assert.equal(f.clients[0].key,'anon-test');assert.equal(f.clients[0].config.global.headers.Authorization,'Bearer user-jwt');assert.equal(f.clients[0].config.auth.persistSession,false);assert.equal(f.calls[0].name,'set_business_account_avatar_v311');assert.equal(f.calls[0].params.p_business_id,business);assert.equal(f.calls[0].params.p_storage_path,path);});
test('each request uses its own JWT and client',async()=>{const f=fixture();await f.call(undefined,'Bearer first');await f.call(undefined,'Bearer second');assert.equal(f.clients.length,2);assert.equal(f.clients[0].config.global.headers.Authorization,'Bearer first');assert.equal(f.clients[1].config.global.headers.Authorization,'Bearer second');});
test('unauthenticated or missing bearer makes no RPC',async()=>{for(const [f,h] of [[fixture({unauth:true}),'Bearer x'],[fixture(),'']]){assert.equal((await f.call(undefined,h)).statusCode,401);assert.equal(f.calls.length,0);}});
test('external origin and lookalike origin rejected',async()=>{for(const origin of ['https://evil.invalid','https://test.supabase.co.evil.invalid','https://test.supabase.co@evil.invalid']){const f=fixture();assert.equal((await f.call({businessId:business,avatarUrl:url.replace(host,origin)})).statusCode,400);assert.equal(f.calls.length,0);}});
test('foreign actor or business path rejected',async()=>{for(const p of [path.replace(actor,business),path.replace('/business/'+business,'/business/'+actor)]){const f=fixture();assert.equal((await f.call({businessId:business,avatarUrl:host+'/storage/v1/object/public/avatars/'+p})).statusCode,400);assert.equal(f.calls.length,0);}});
test('query, traversal, encoded path and invalid filename rejected',async()=>{for(const u of [url+'?x=1',url+'#x',url.replace('avatar-','../avatar-'),url.replace('avatar-','%61vatar-'),url.replace('.jpg','.svg'),url.replace('.jpg','.jpeg')]){const f=fixture();assert.equal((await f.call({businessId:business,avatarUrl:u})).statusCode,400);assert.equal(f.calls.length,0);}});
test('invalid identifiers and nonstring input rejected',async()=>{const f=fixture();for(const body of [{businessId:'bad',avatarUrl:url},{businessId:business,avatarUrl:{}},null])assert.equal((await f.call(body)).statusCode,400);assert.equal(f.calls.length,0);});
test('missing config fails closed',async()=>{const f=fixture({noKey:true});assert.equal((await f.call()).statusCode,503);assert.equal(f.calls.length,0);});
test('RPC denies unverified or unrelated business',async()=>{const f=fixture({error:{message:'BUSINESS_ACCESS_DENIED'}});assert.equal((await f.call()).statusCode,403);assert.equal(f.calls.length,1);});
test('missing Storage object is not accepted',async()=>{const f=fixture({error:{message:'AVATAR_UPLOAD_NOT_FOUND'}});const r=await f.call();assert.equal(r.statusCode,400);assert.equal(r.body.error,'AVATAR_UPLOAD_NOT_FOUND');});
test('RPC canonical issuer alias returned unchanged',async()=>{const alt=url.replace(host,'https://alias.supabase.co');const f=fixture({data:alt});assert.equal((await f.call()).body.avatarUrl,alt);});
test('RPC failure and malformed response do not report success',async()=>{for(const f of [fixture({error:{message:'internal secret'}}),fixture({data:'wrong'}),fixture({throwRpc:true})]){const r=await f.call();assert.equal(r.statusCode,500);assert.equal(r.body.ok,false);assert.ok(!JSON.stringify(r.body).includes('secret'));}});
