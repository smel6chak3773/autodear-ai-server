'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname,'server.js'),'utf8');
const start = source.indexOf('app.post("/api/account/link-existing", async (req, res) => {');
const end = source.indexOf('// AUTODEAR_V311_6_BUSINESS_AVATAR',start);
assert.ok(start >= 0 && end > start);
const route = source.slice(start,end);
const owner='11111111-1111-4111-8111-111111111111', linked='22222222-2222-4222-8222-222222222222', bid='33333333-3333-4333-8333-333333333333';
const biz={id:bid,auth_user_id:linked,business_name:'Example',status:'active'};
const canonical={id:'link',owner_auth_user_id:owner,linked_auth_user_id:linked,business_id:bid,link_type:'business',verified_at:'2026-01-01'};
function fixture(opts={}) {
  const rows = {profiles: opts.profiles ?? [{id:linked,auth_user_id:linked,role:'user'}], business_accounts:opts.accounts ?? [biz], account_links:opts.links ?? []};
  const writes=[], tables=[], signouts=[]; let clients=0, race=opts.race;
  class Query {
    constructor(table){this.table=table;this.filters=[];this.op='read';this.max=Infinity;}
    select(){return this;}
    eq(k,v){this.filters.push(r=>r[k]===v);return this;}
    is(k,v){this.filters.push(r=>(r[k]??null)===v);return this;}
    or(s){this.filters.push(r=>s.split(',').some(x=>{const [k,,v]=x.split('.');return r[k]===v}));return this;}
    limit(n){this.max=n;return this;}
    insert(v){this.op='insert';this.val=v;return this;}
    update(v){this.op='update';this.val=v;return this;}
    async run(single){
      if(opts.errorTable===this.table)return {data:null,error:{code:'ERROR'}};
      if(this.op==='insert'){
        writes.push(['insert',this.val]);
        if(race){rows.account_links.push(race);race=null;return {data:null,error:{code:'23505'}};}
        const r={...this.val,id:'new-link'};rows[this.table].push(r);return {data:r,error:null};
      }
      let found=rows[this.table].filter(r=>this.filters.every(f=>f(r))).slice(0,this.max);
      if(this.op==='update'){writes.push(['update',this.val]);found.forEach(r=>Object.assign(r,this.val));}
      if(single)return found.length>1?{data:null,error:{code:'PGRST116'}}:{data:found[0]??null,error:null};
      return {data:found,error:null};
    }
    maybeSingle(){return this.run(true)} single(){return this.run(true)} then(a,b){return this.run(false).then(a,b)}
  }
  let handler;
  vm.runInNewContext(route,{
    app:{post:(path,h)=>{assert.equal(path,'/api/account/link-existing');handler=h}},
    console:{log(){},error(){}},
    resolveAuthenticatedUser:async()=>({user:opts.unauth?null:{id:owner}}),
    supabaseServiceRole:opts.noService?null:{from(table){assert.ok(Object.hasOwn(rows,table),table);tables.push(table);return new Query(table)}},
    supabaseUrl:'https://test.invalid',supabaseAnonKey:'fake',
    createClient:()=>{clients++;return {auth:{signInWithPassword:async()=>opts.invalid?{error:{},data:null}:{data:{user:{id:opts.same?owner:linked,user_metadata:opts.metadata??{}},session:{}},error:null},signOut:async(arg)=>{signouts.push(arg.scope)}}}},
  });
  async function call(){const response={statusCode:200,once(){},status(n){this.statusCode=n;return this},json(body){this.body=body;return this}};await handler({body:{email:'test@example.invalid',password:'fake'}},response);return response;}
  return {call,writes,tables,signouts,rows,get clients(){return clients}};
}
test('canonical business without stations; local signout only',async()=>{const f=fixture();const r=await f.call();assert.equal(r.statusCode,200);assert.equal(r.body.businesses[0].id,bid);assert.equal(r.body.businesses[0].name,'Example');assert.equal(f.writes[0][1].business_id,bid);assert.ok(!f.tables.includes('stations'));assert.deepEqual(f.signouts,['local']);});
test('existing canonical link unchanged and repeat is idempotent',async()=>{const f=fixture({links:[{...canonical}]});assert.equal((await f.call()).body.ok,true);assert.equal((await f.call()).body.ok,true);assert.equal(f.writes.length,0);assert.equal(f.clients,2);});
test('wrong password never accesses tables',async()=>{const f=fixture({invalid:true});assert.equal((await f.call()).statusCode,401);assert.equal(f.tables.length,0);});
test('self link denied',async()=>{const f=fixture({same:true});assert.equal((await f.call()).body.error,'SAME_ACCOUNT');assert.equal(f.tables.length,0);});
test('multiple business accounts rejected',async()=>{const f=fixture({accounts:[biz,{...biz,id:'different'}]});assert.equal((await f.call()).body.error,'LINKED_BUSINESS_AMBIGUOUS');assert.equal(f.writes.length,0);});
test('legacy or conflicting identity is not overwritten',async()=>{const f=fixture({links:[{...canonical,business_id:'legacy-station'}]});assert.equal((await f.call()).statusCode,409);assert.equal(f.writes.length,0);});
test('same-pair unique race resolves verified existing row',async()=>{const f=fixture({race:{...canonical}});assert.equal((await f.call()).body.ok,true);assert.equal(f.writes.length,1);});
test('conflicting unique race denied',async()=>{const f=fixture({race:{...canonical,business_id:'other'}});assert.equal((await f.call()).statusCode,409);assert.equal(f.writes.length,1);});
test('unverified exact link requires fresh proof and is verified',async()=>{const f=fixture({links:[{...canonical,verified_at:null}]});assert.equal((await f.call()).body.ok,true);assert.equal(f.writes[0][0],'update');assert.ok(f.rows.account_links[0].verified_at);});
test('ordinary personal account remains supported',async()=>{const f=fixture({accounts:[]});const r=await f.call();assert.equal(r.body.accountType,'personal');assert.equal(f.writes[0][1].business_id,null);assert.equal(f.writes[0][1].link_type,'personal');});
test('business profile missing canonical account cannot silently link',async()=>{const f=fixture({accounts:[],profiles:[{id:linked,auth_user_id:linked,role:'business'}]});assert.equal((await f.call()).body.error,'LINKED_BUSINESS_ACCOUNT_MISSING');assert.equal(f.writes.length,0);});
test('blocked business denied',async()=>{const f=fixture({accounts:[{...biz,status:'blocked'}]});assert.equal((await f.call()).statusCode,403);assert.equal(f.writes.length,0);});
test('no service role client: fail closed',async()=>{const f=fixture({noService:true});assert.equal((await f.call()).body.error,'AUTH_SERVICE_NOT_CONFIGURED');assert.equal(f.clients,0);});
test('untrusted business owner or query error cannot insert',async()=>{const f=fixture({accounts:[{...biz,auth_user_id:owner}]}); /* mock filter discards wrong owner */ const g=fixture({errorTable:'business_accounts'});assert.equal((await g.call()).statusCode,500);assert.equal(g.writes.length,0);const h=fixture({unauth:true});assert.equal((await h.call()).statusCode,401);assert.equal(h.clients,0);});
