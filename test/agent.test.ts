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
 async function register(handle:string){const r=await request('/auth/register','POST',{handle,email:`${handle}@example.test`,name:handle,password:'test-password-123'},{Cookie:''});assert.equal(r.status,201);return r.headers.getSetCookie()[0].split(';')[0];}
 const ownerCookie=await register('agent-owner');const owner=await app.get(Database).user.findUniqueOrThrow({where:{handle:'agent-owner'}});
 const outsiderCookie=await register('agent-outsider');jar.set('shipir_session',ownerCookie);
 const registration=await request('/oauth/reg','POST',{client_name:'Integration test',redirect_uris:['http://localhost:9876/callback'],response_types:['code'],grant_types:['authorization_code','refresh_token'],token_endpoint_auth_method:'none'});
 assert.equal(registration.status,201);const client=await registration.json();
 const verifier=randomBytes(48).toString('base64url'),challenge=createHash('sha256').update(verifier).digest('base64url');
 const params=new URLSearchParams({client_id:client.client_id,redirect_uri:'http://localhost:9876/callback',response_type:'code',scope:'openid offline_access vhouse:read vhouse:draft vhouse:private',state:'test-state',code_challenge:challenge,code_challenge_method:'S256',resource:'http://localhost:3000/api/mcp',prompt:'consent'});
 const noPkce=new URLSearchParams(params);noPkce.delete('code_challenge');noPkce.delete('code_challenge_method');const pkceRejected=await request('/oauth/auth?'+noPkce);assert.ok(pkceRejected.status===400 || pkceRejected.headers.get('location')?.includes('error='));
 let url='/oauth/auth?'+params,code='';
 for(let i=0;i<12;i++){
  const r=await request(url),location=r.headers.get('location');
  if(location?.startsWith('http://localhost:9876/callback')){const p=new URL(location).searchParams;assert.equal(p.get('state'),'test-state');code=p.get('code')??'';break;}
  if(location){url=location;continue;}
  const html=await r.text();assert.equal(r.status,200,html);assert.ok(url.includes('/interaction/'));
  assert.match(html,/lang="fa" dir="rtl"/);assert.match(html,/آماده‌سازی تغییرات/);
  const decision=await request(url,'POST',new URLSearchParams([['decision','allow'],['permissions','vhouse:read'],['permissions','vhouse:draft'],['permissions','offline_access']]),{Origin:'http://localhost:3000'});assert.ok([302,303].includes(decision.status));url=decision.headers.get('location')!;
 }
 assert.ok(code,'authorization code was issued');
 const exchange=new URLSearchParams({client_id:client.client_id,grant_type:'authorization_code',code,redirect_uri:'http://localhost:9876/callback',code_verifier:verifier,resource:'http://localhost:3000/api/mcp'});
 const tokensResponse=await request('/oauth/token','POST',exchange);assert.equal(tokensResponse.status,200);const tokens=await tokensResponse.json();assert.ok(tokens.access_token);assert.ok(tokens.refresh_token);

 async function rpc(method:string,params:unknown={}){return request('/mcp','POST',{jsonrpc:'2.0',id:1,method,params},{Authorization:`Bearer ${tokens.access_token}`,Accept:'application/json, text/event-stream','MCP-Protocol-Version':'2025-11-25'});}
 async function decode(response:Response){const text=await response.text();return JSON.parse(response.headers.get('content-type')?.includes('text/event-stream')?text.split('\n').find(l=>l.startsWith('data:'))!.slice(5).trim():text);}
 const init=await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'integration',version:'1'}});assert.equal(init.status,200);
 const tools=await decode(await rpc('tools/list'));assert.ok(tools.result.tools.some((x:{name:string})=>x.name==='prepare_project'));assert.ok(!tools.result.tools.some((x:{name:string})=>x.name.includes('confirm')));
 const deniedPrivate=await rpc('tools/call',{name:'read_messages',arguments:{}});assert.equal(deniedPrivate.status,403);assert.match(deniedPrivate.headers.get('www-authenticate')??'',/vhouse:private/);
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
 const post=await actions.prepare(owner.id,client.client_id,'post',{kind:'discussion',title:'Reviewable discussion',body:'No post should exist before confirmation.'},'integration-post-1');assert.equal(await db.post.count(),0);
 await request(`/agent/drafts/${post.id}/reject`,'POST',undefined,{Cookie:ownerCookie});assert.equal((await request(`/agent/drafts/${post.id}/confirm`,'POST',{revision:1},{Cookie:ownerCookie})).status,409);assert.equal(await db.post.count(),0);
 const outsider=await db.user.findUniqueOrThrow({where:{handle:'agent-outsider'}});
 await assert.rejects(actions.prepare(outsider.id,client.client_id,'project_update',{slug:(await db.project.findFirstOrThrow()).slug,project:payload},'integration-forbidden-1'));
 await assert.rejects(actions.prepare(owner.id,client.client_id,'article',{slug:'not-editor',title:'A blog article',summary:'A useful article summary',body:'This should require editor privileges.',kind:'blog'},'integration-article-1'));
 // All action families reuse existing ownership/validation inside the review transaction.
 async function apply(kind:Parameters<AgentActions['prepare']>[2],payload:unknown,key:string){const d=await actions.prepare(owner.id,client.client_id,kind,payload,key);return actions.confirm(owner.id,d.id,1);}
 await apply('profile',{bio:'Prepared by an assistant and approved by the maker.'},'integration-profile-1');
 assert.match((await db.user.findUniqueOrThrow({where:{id:owner.id}})).bio,/approved/);
 const publishedPost=await apply('post',{kind:'discussion',title:'Approved discussion',body:'A discussion published after review.'},'integration-post-2') as {id:string};
 const reply=await apply('reply',{postId:publishedPost.id,body:'A reviewed reply to the discussion.'},'integration-reply-1') as {id:string};assert.ok(await db.reply.findUnique({where:{id:reply.id}}));
 await apply('project_update',{slug:(await db.project.findFirstOrThrow()).slug,project:{...payload,description:'The approved updated project description.'}},'integration-edit-1');
 await apply('post',{kind:'update',projectSlug:(await db.project.findFirstOrThrow()).slug,title:'Progress update',body:'Approved progress from the project owner.'},'integration-build-1');
 await apply('group',{slug:'agent-group',name:'Agent review group',description:'A test group prepared by an assistant.',kind:'topic',capacity:3},'integration-group-1');
 await apply('group_post',{slug:'agent-group',title:'Hello group',body:'A reviewed group discussion.'},'integration-group-post-1');
 const group=await db.communityGroup.findUniqueOrThrow({where:{slug:'agent-group'}});assert.ok(group.id);
 const membership=await actions.prepare(outsider.id,client.client_id,'membership',{slug:'agent-group',active:true},'integration-join-1');await actions.confirm(outsider.id,membership.id,1);
 assert.equal(await db.groupMember.count({where:{groupId:group.id}}),2);
 const setup=await apply('setup',{category:'prompts',title:'Reviewed prompt workflow',summary:'A useful reviewed workflow for independent makers.',workflow:'Ask a question, prepare a draft, review the details and confirm.'},'integration-setup-1') as {url:string};const setupId=setup.url.split('/').at(-1)!;
 await apply('setup_vote',{setupId,voted:true},'integration-setup-vote-1');assert.equal((await db.setup.findUniqueOrThrow({where:{id:setupId}})).voteCount,1);
 await apply('project_vote',{slug:(await db.project.findFirstOrThrow()).slug,voted:true},'integration-project-vote-1');
 await apply('post_vote',{postId:publishedPost.id,active:true},'integration-post-vote-1');
 await apply('reply_vote',{replyId:reply.id,active:true},'integration-reply-vote-1');
 await apply('follow',{handle:'agent-outsider',active:true},'integration-follow-1');
 await apply('bookmark',{postId:publishedPost.id,active:true},'integration-bookmark-1');
 await apply('report',{postId:publishedPost.id,reason:'Fictional report for the review flow test.'},'integration-report-1');
 const message=await actions.prepare(owner.id,client.client_id,'message',{handle:'agent-outsider',body:'An approved test message, stored only in this temporary database.'},'integration-message-1');assert.equal(await db.message.count(),0);await actions.confirm(owner.id,message.id,1);assert.equal(await db.message.count(),1);
 process.env.COMMUNITY_ADMIN_HANDLES='agent-owner';await apply('article',{slug:'agent-blog',title:'A reviewed blog post',summary:'A blog article approved in the review flow.',body:'A fictional blog article in the isolated integration database.',kind:'blog',published:true},'integration-blog-1');assert.equal((await db.article.findUniqueOrThrow({where:{slug:'agent-blog'}})).published,true);delete process.env.COMMUNITY_ADMIN_HANDLES;
 const refresh=await request('/oauth/token','POST',new URLSearchParams({grant_type:'refresh_token',client_id:client.client_id,refresh_token:tokens.refresh_token,resource:'http://localhost:3000/api/mcp'}));assert.equal(refresh.status,200);const renewed=await refresh.json();assert.ok(renewed.refresh_token);assert.notEqual(renewed.refresh_token,tokens.refresh_token);
 const connections=await (await request('/agent/connections')).json();assert.equal(connections.length,1);
 assert.equal((await request(`/agent/connections/${connections[0].id}`,'DELETE',undefined,{Cookie:outsiderCookie})).status,404);
 assert.equal((await request(`/agent/connections/${connections[0].id}`,'DELETE',undefined,{Cookie:ownerCookie})).status,200);
 assert.equal((await rpc('tools/list')).status,401);
 assert.equal((await request('/oauth/token','POST',new URLSearchParams({grant_type:'refresh_token',client_id:client.client_id,refresh_token:renewed.refresh_token,resource:'http://localhost:3000/api/mcp'}))).status,400);
});
