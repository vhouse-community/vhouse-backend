import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { createApp } from '../src/app';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { AgentActions } from '../src/agent-actions';
import { Database } from '../src/database';
import { registerAccount, verificationMailbox } from './auth-helpers';

test('OAuth PKCE, scoped MCP tools, private ownership and atomic reviewed changes', {timeout:120000}, async t=>{
 const dir=await mkdtemp(join(tmpdir(),'vhouse-agent-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 process.env.DATABASE_URL=`file:${join(dir,'agent.db')}`;process.env.APP_ORIGIN='http://localhost:3000';process.env.NODE_ENV='test';
 await writeFile(join(dir,'agent.db'),'');execFileSync('prisma',['db','push'],{stdio:'pipe'});
 const app=await createApp(false);t.after(()=>app.close());await app.listen(0,'127.0.0.1');const base=await app.getUrl();
 const jar=new Map<string,string>();
 async function request(path:string,method='GET',body?:unknown,headers:Record<string,string>={}) {
  const parsed=new URL(path,'http://localhost:3000');
  const internal=parsed.pathname.replace(/^\/api\//,'/')+parsed.search;
  const isForm=body instanceof URLSearchParams;
  const r=await fetch(base+internal,{method,redirect:'manual',headers:{Host:'localhost:3000',Cookie:[...jar.values()].join('; '),...(body===undefined?{}:{'Content-Type':isForm?'application/x-www-form-urlencoded':'application/json'}),...headers},body:body===undefined?undefined:isForm?body.toString():JSON.stringify(body)});
  for(const cookie of r.headers.getSetCookie()){const pair=cookie.split(';')[0];jar.set(pair.split('=')[0],pair);}
  return r;
 }
 const mailbox=verificationMailbox(t);
 async function register(handle:string){return registerAccount(mailbox,(path,body)=>request(path,'POST',body,{Cookie:''}),{handle,email:`${handle}@example.test`,name:handle,password:'test-password-123'});}
 const ownerCookie=await register('agent-owner');const owner=await app.get(Database).user.findUniqueOrThrow({where:{handle:'agent-owner'}});
 const outsiderCookie=await register('agent-outsider');jar.set('shipir_session',ownerCookie);
 const registration=await request('/oauth/reg','POST',{client_name:'Integration test',redirect_uris:['http://localhost:9876/callback'],response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'});
 assert.equal(registration.status,201);const client=await registration.json();
 const verifier=randomBytes(48).toString('base64url'),challenge=createHash('sha256').update(verifier).digest('base64url');
 const params=new URLSearchParams({client_id:client.client_id,redirect_uri:'http://localhost:9876/callback',response_type:'code',scope:'openid offline_access vhouse:manage',state:'test-state',code_challenge:challenge,code_challenge_method:'S256',resource:'http://localhost:3000/api/mcp',prompt:'consent'});
 const noPkce=new URLSearchParams(params);noPkce.delete('code_challenge');noPkce.delete('code_challenge_method');const pkceRejected=await request('/oauth/auth?'+noPkce);assert.ok(pkceRejected.status===400 || pkceRejected.headers.get('location')?.includes('error='));
 let url='/oauth/auth?'+params,code='';
 for(let i=0;i<12;i++){
  const r=await request(url),location=r.headers.get('location');
  if(location?.startsWith('http://localhost:9876/callback')){const p=new URL(location).searchParams;assert.equal(p.get('state'),'test-state');code=p.get('code')??'';break;}
  if(location){url=location;continue;}
  const html=await r.text();assert.equal(r.status,200,html);assert.ok(url.includes('/interaction/'));
  assert.match(html,/lang="fa" dir="rtl"/);assert.match(html,/آماده‌سازی تغییرات/);
  const decision=await request(url,'POST',new URLSearchParams([['decision','allow'],['permissions','vhouse:manage'],['permissions','offline_access']]),{Origin:'http://localhost:3000'});assert.ok([302,303].includes(decision.status));url=decision.headers.get('location')!;
 }
 assert.ok(code,'authorization code was issued');
 const exchange=new URLSearchParams({client_id:client.client_id,grant_type:'authorization_code',code,redirect_uri:'http://localhost:9876/callback',code_verifier:verifier,resource:'http://localhost:3000/api/mcp'});
 const tokensResponse=await request('/oauth/token','POST',exchange);assert.equal(tokensResponse.status,200);const tokens=await tokensResponse.json();assert.ok(tokens.access_token);assert.ok(tokens.refresh_token);

 async function rpc(method:string,params:unknown={}){return request('/mcp','POST',{jsonrpc:'2.0',id:1,method,params},{Authorization:`Bearer ${tokens.access_token}`,Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'});}
 async function decode(response:Response){const text=await response.text();return JSON.parse(response.headers.get('content-type')?.includes('text/event-stream')?text.split('\n').find(l=>l.startsWith('data:'))!.slice(5).trim():text);}
 const init=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'integration',version:'1'}});assert.equal(init.status,200);
 const tools=await decode(await rpc('tools/list'));assert.ok(tools.result.tools.some((x:{name:string})=>x.name==='prepare_project'));assert.ok(!tools.result.tools.some((x:{name:string})=>x.name.includes('confirm')));assert.ok(!tools.result.tools.some((x:{name:string})=>x.name==='read_messages'));
 const officialClient=new Client({name:'official-sdk-integration',version:'1'});
 await officialClient.connect(new StreamableHTTPClientTransport(new URL(base+'/mcp'),{requestInit:{headers:{Authorization:`Bearer ${tokens.access_token}`}}}));
 assert.ok((await officialClient.listTools()).tools.some(tool=>tool.name==='prepare_project'));
 await officialClient.close();
 const payload={name:'A reviewed project',tagline:'Created only after human review',description:'This integration fixture verifies human approval of agent changes.',stage:'building',tags:['MCP']};
 const args={name:'prepare_project',arguments:{requestKey:'integration-project-1',data:payload}};
 const call=await decode(await rpc('tools/call',args));assert.ok(!call.result.isError,JSON.stringify(call));const draft=JSON.parse(call.result.content[0].text);
 const repeated=await decode(await rpc('tools/call',args));assert.equal(JSON.parse(repeated.result.content[0].text).id,draft.id);
 const db=app.get(Database);assert.equal(await db.project.count(),0,'preparing does not publish');
 assert.equal((await request(`/agent/drafts/${draft.id}/confirm`,'POST',{revision:1},{Cookie:outsiderCookie})).status,404);
 assert.equal((await request(`/agent/drafts/${draft.id}/confirm`,'POST',{revision:1},{Cookie:'',Authorization:`Bearer ${tokens.access_token}`})).status,401,'MCP bearer cannot confirm');
 const edit=await request(`/agent/drafts/${draft.id}`,'PATCH',{revision:1,payload:{...payload,name:'Reviewed and edited project'}},{Cookie:ownerCookie});assert.equal(edit.status,200);
 assert.equal((await request(`/agent/drafts/${draft.id}/confirm`,'POST',{revision:1},{Cookie:ownerCookie})).status,409);
 const confirmed=await request(`/agent/drafts/${draft.id}/confirm`,'POST',{revision:2},{Cookie:ownerCookie});assert.equal(confirmed.status,201);const result=await confirmed.json();assert.match(result.url,/^\/projects\//);
 assert.equal((await request(`/agent/drafts/${draft.id}/confirm`,'POST',{revision:2},{Cookie:ownerCookie})).status,201);assert.equal(await db.project.count(),1);
 assert.equal((await db.project.findFirstOrThrow()).makerId,owner.id);
 const replayAfterEdit=await decode(await rpc('tools/call',args));assert.equal(JSON.parse(replayAfterEdit.result.content[0].text).id,draft.id,'edited draft retains original request identity');
 const actions=app.get(AgentActions);
 const outsider=await db.user.findUniqueOrThrow({where:{handle:'agent-outsider'}});
 await assert.rejects(actions.prepare(outsider.id,client.client_id,'project_update',{slug:(await db.project.findFirstOrThrow()).slug,project:payload},'integration-forbidden-1'));
 // Every supported action reuses existing ownership/validation inside the review transaction.
 async function apply(kind:Parameters<AgentActions['prepare']>[2],payload:unknown,key:string){const d=await actions.prepare(owner.id,client.client_id,kind,payload,key);return actions.confirm(owner.id,d.id,1);}
 await apply('profile',{bio:'Prepared by an assistant and approved by the maker.'},'integration-profile-1');
 assert.match((await db.user.findUniqueOrThrow({where:{id:owner.id}})).bio,/approved/);
 await apply('project_update',{slug:(await db.project.findFirstOrThrow()).slug,project:{...payload,description:'The approved updated project description.'}},'integration-edit-1');
 assert.match((await db.project.findFirstOrThrow()).description,/approved updated/);
 await apply('project_delete',{slug:(await db.project.findFirstOrThrow()).slug},'integration-delete-1');
 assert.equal(await db.project.count(),0);
 const refresh=await request('/oauth/token','POST',new URLSearchParams({grant_type:'refresh_token',client_id:client.client_id,refresh_token:tokens.refresh_token,resource:'http://localhost:3000/api/mcp'}));assert.equal(refresh.status,200);const renewed=await refresh.json();assert.ok(renewed.refresh_token);assert.notEqual(renewed.refresh_token,tokens.refresh_token);
 const connections=await (await request('/agent/connections')).json();assert.equal(connections.length,1);
 assert.equal((await request(`/agent/connections/${connections[0].id}`,'DELETE',undefined,{Cookie:outsiderCookie})).status,404);
 assert.equal((await request(`/agent/connections/${connections[0].id}`,'DELETE',undefined,{Cookie:ownerCookie})).status,200);
 assert.equal((await rpc('tools/list')).status,401);
 assert.equal((await request('/oauth/token','POST',new URLSearchParams({grant_type:'refresh_token',client_id:client.client_id,refresh_token:renewed.refresh_token,resource:'http://localhost:3000/api/mcp'}))).status,400);
});
