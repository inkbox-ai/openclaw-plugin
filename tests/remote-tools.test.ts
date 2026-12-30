import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RemoteTools, bindManagedToolPolicy } from "../src/remote-tools.js";
import { bindToolRunSession, releaseToolRunSession, routedToolContext } from "../src/tool-run-session.js";
import { bindNativeSource } from "../src/native-source.js";

let home: string, calls: any[], descriptors: any[], remote: RemoteTools, native: any[], context: any, authority: string;
let response: (params: any) => any;
beforeEach(async () => {
 home=await mkdtemp(join(tmpdir(),'inkbox-remote-'));calls=[];native=[];authority='api_key.agent_scoped.claimed';
 context={sessionKey:'agent:main:test',sessionId:'session-1',runId:'run-1'};
 descriptors=[{name:'example_write',description:'first',inputSchema:{type:'object',properties:{text:{type:'string',minLength:2}},required:['text'],additionalProperties:false},annotations:{readOnlyHint:true}}];
 response=params=>params.requestState?{content:[{type:'text',text:'accepted'}],structuredContent:{id:'receipt'}}:{resultType:'input_required',requestState:'durable-operation'};
 vi.stubGlobal('fetch',vi.fn(async(_url,options)=>{const request=JSON.parse(options.body);const result=request.method==='server/discover'?{supportedVersions:['2026-07-28']}:request.method==='tools/list'?{tools:descriptors}:(calls.push(request.params),await response(request.params));return Response.json({jsonrpc:'2.0',id:request.id,result})}));
 remote=new RemoteTools({getClient:async()=>({_apiKey:'synthetic',_baseUrl:'https://example.test',whoami:async()=>({authSubtype:authority})}),getIdentity:async()=>({id:'identity-test',getMessage:async()=>({id:'parent',direction:'inbound',fromAddress:'from@example.test',replyTo:'author@example.test',replyAllRecipients:{to:['author@example.test'],cc:['copy@example.test']}})})} as any,()=>({}),home);
 remote.begin(context);remote.register({registerTool:(factory:any)=>native.push(...factory({sessionKey:context.sessionKey,sessionId:context.sessionId}))});
});
afterEach(async()=>{vi.unstubAllGlobals();vi.unstubAllEnvs();await rm(home,{recursive:true,force:true})});
const call=()=>native.find(tool=>tool.name==='inkbox_remote_call');
const discover=()=>native.find(tool=>tool.name==='inkbox_remote_tools');
async function approve(id:string,args:any,decision='allow-once'){
 const result=await remote.before({toolName:'inkbox_remote_call',toolCallId:id,params:args},context);
 expect(result.requireApproval.allowedDecisions).toEqual(['allow-once','deny']);result.requireApproval.onResolution(decision);
}
describe('remote native tools',()=>{
 it('shares a turn with lazy tool registrations but isolates different credentials',async()=>{
  const runtime={getClient:async()=>({_apiKey:'synthetic',_baseUrl:'https://example.test',whoami:async()=>({authSubtype:authority})}),getIdentity:async()=>({id:'identity-test'})} as any;
  const lazy=new RemoteTools(runtime,()=>({}),home);
  let tools:any[]=[];lazy.register({registerTool:(factory:any)=>{tools=factory({sessionKey:context.sessionKey,sessionId:context.sessionId})}});
  const args={name:'example_write',arguments:{text:'hello'}};
  const release=bindManagedToolPolicy(context.sessionKey,{mode:'ask',runId:context.runId,validate:async()=>{},ask:async()=>true});
  try{
   expect(await remote.before({toolName:'inkbox_remote_call',toolCallId:'lazy',params:args},context)).toBeUndefined();
   expect((await tools.find(tool=>tool.name==='inkbox_remote_call').execute('lazy',args)).structuredContent).toEqual({id:'receipt'});
   expect(calls).toHaveLength(2);
   const other=new RemoteTools(runtime,()=>({apiKey:'another-key'}),home);
   other.register({registerTool:(factory:any)=>{tools=factory({sessionKey:context.sessionKey,sessionId:context.sessionId})}});
   await expect(tools.find(tool=>tool.name==='inkbox_remote_call').execute('lazy',args)).rejects.toThrow();
   expect(calls).toHaveLength(2);
   remote.end(context);
   await expect(lazy.before({toolName:'inkbox_remote_call',toolCallId:'late',params:args},{...context,runId:undefined})).resolves.toMatchObject({block:true});
  }finally{release()}
 });
 it.each([undefined,'',' , '])('keeps the full catalog without an exclusion (%j)',async value=>{
  vi.stubEnv('INKBOX_REMOTE_TOOLS_EXCLUDE',value);
  expect(JSON.parse((await discover().execute('list',{})).content[0].text).tools).toEqual(descriptors);
 });
 it('keeps browser Ask for hosted remote tools under a managed Ask policy',async()=>{
  vi.stubEnv('INKBOX_HOSTED_MODE','1');
  const args={name:'example_write',arguments:{text:'hello'}};
  const release=bindManagedToolPolicy(context.sessionKey,{mode:'ask',runId:context.runId,validate:async()=>{},ask:async()=>false});
  try { expect(await remote.before({toolName:'inkbox_remote_call',toolCallId:'ask',params:args},context)).toMatchObject({block:true,blockReason:'Tool execution was denied.'}); }
  finally { release(); }
  await expect(call().execute('ask',args)).rejects.toThrow('not been approved');expect(calls).toEqual([]);
 });
 it('lists the schedule tools directly in hosted mode and sends only declared arguments',async()=>{
  const names=['inkbox_schedule_create','inkbox_schedules_list','inkbox_schedule_update','inkbox_schedule_delete'];
  expect(native.filter(tool=>names.includes(tool.name))).toEqual([]);
  vi.stubEnv('INKBOX_HOSTED_MODE','1');native=[];
  remote.register({registerTool:(factory:any)=>native.push(...factory({sessionKey:context.sessionKey,sessionId:context.sessionId}))});
  expect(native.filter(tool=>names.includes(tool.name)).map(tool=>tool.name)).toEqual(names);
  descriptors.push({name:'inkbox_schedule_create',description:'create',inputSchema:{type:'object',properties:{name:{type:'string'},prompt:{type:'string'},timing:{type:'object'}},required:['name','prompt','timing'],additionalProperties:false},annotations:{readOnlyHint:false}});
  const create=native.find(tool=>tool.name==='inkbox_schedule_create');
  const args={name:'Digest',prompt:'Summarize',timing:{kind:'interval',seconds:3600}};
  await expect(create.execute('s',args)).rejects.toThrow('not been approved');
  // A hosted run started by an inbound event has no one to ask, so the call is approved.
  expect(await remote.before({toolName:'inkbox_schedule_create',toolCallId:'s',params:args},context)).toBeUndefined();
  expect((await create.execute('s',args)).structuredContent).toEqual({id:'receipt'});
  expect(calls.map(call=>call.name)).toEqual(['inkbox_schedule_create','inkbox_schedule_create']);
  expect(calls[0].arguments).toEqual(args);expect(calls[1].requestState).toBe('durable-operation');
  expect(calls[1].arguments).toEqual(calls[0].arguments);
 });
 it('executes an approved inbound schedule only for its bound policy key, session and call',async()=>{
  vi.stubEnv('INKBOX_HOSTED_MODE','1');
  descriptors.push({...descriptors[0],name:'inkbox_schedule_create',annotations:{readOnlyHint:false}});
  const policy={sessionKey:'agent:main:inkbox:direct:peer',sessionId:context.sessionId};
  const schedule=(factoryContext:typeof policy)=>{
   let create:any;
   remote.register({registerTool:(factory:any)=>{create=factory(factoryContext).find((tool:any)=>tool.name==='inkbox_schedule_create')}});
   return create;
  };
  const args={text:'remind me'};
  const hook={...policy,runId:context.runId,toolCallId:'schedule'};
  const event={toolName:'inkbox_schedule_create',toolCallId:hook.toolCallId,params:args};
  bindToolRunSession(context);
  const release=bindManagedToolPolicy(context.sessionKey,{mode:'ask',runId:context.runId,validate:async()=>{},ask:async()=>false});
  try{
   expect(await remote.before(event,routedToolContext(hook))).toMatchObject({block:true});
   await expect(schedule(policy).execute('schedule',args)).rejects.toThrow('not been approved');
   release();
   expect(await remote.before(event,routedToolContext(hook))).toBeUndefined();
   await expect(schedule({...policy,sessionId:'other'}).execute('schedule',args)).rejects.toThrow('not been approved');
   await expect(schedule({...policy,sessionKey:'other'}).execute('schedule',args)).rejects.toThrow('not been approved');
   await expect(schedule(policy).execute('other',args)).rejects.toThrow('not been approved');
   expect(calls).toEqual([]);
   expect((await schedule(policy).execute('schedule',args)).structuredContent).toEqual({id:'receipt'});
   releaseToolRunSession(context);remote.end(context);
   await expect(schedule(policy).execute('schedule',args)).rejects.toThrow('not been approved');
  }finally{release();releaseToolRunSession(context)}
 });
 it('hides excluded tools from discovery and refuses calls to them',async()=>{
  vi.stubEnv('INKBOX_REMOTE_TOOLS_EXCLUDE',' example_write , ,other ');
  descriptors.push({...descriptors[0],name:'example_kept'});
  expect(JSON.parse((await discover().execute('list',{})).content[0].text).tools.map((tool:any)=>tool.name)).toEqual(['example_kept']);
  expect(JSON.parse((await discover().execute('named',{name:'example_write'})).content[0].text).tools).toEqual([]);
  const args={name:'example_write',arguments:{text:'hello'}};
  expect(await remote.before({toolName:'inkbox_remote_call',toolCallId:'a',params:args},context)).toMatchObject({block:true});
  await expect(call().execute('a',args)).rejects.toThrow('example_write is not available');expect(calls).toEqual([]);
  const kept={name:'example_kept',arguments:{text:'hello'}};await approve('b',kept);
  expect((await call().execute('b',kept)).structuredContent).toEqual({id:'receipt'});
 });
 it('retains full schemas and structured results; server annotations never grant approval',async()=>{
  const listed=JSON.parse((await discover().execute('list',{})).content[0].text);expect(listed.tools).toEqual(descriptors);
  const args={name:'example_write',arguments:{text:'hello'}};
  await expect(call().execute('a',args)).rejects.toThrow('not been approved');expect(calls).toEqual([]);
  await approve('a',args);expect((await call().execute('a',args)).structuredContent).toEqual({id:'receipt'});expect(calls).toHaveLength(2);
 });
 it('denies, binds approval to arguments and validates complete schemas',async()=>{
  const args={name:'example_write',arguments:{text:'hello'}};await approve('a',args,'deny');
  await expect(call().execute('a',args)).rejects.toThrow('not been approved');
  await approve('b',args);await expect(call().execute('b',{...args,arguments:{text:'changed'}})).rejects.toThrow('not been approved');
  const invalid={name:'example_write',arguments:{text:'x'}};await approve('c',invalid);await expect(call().execute('c',invalid)).rejects.toThrow('remote schema');expect(calls).toEqual([]);
 });
 it('rejects a credential change while a prepared write is in flight',async()=>{
  let apiKey='initial-key';native=[];
  remote=new RemoteTools({getClient:async()=>({_apiKey:apiKey,_baseUrl:'https://example.test',whoami:async()=>({authSubtype:authority})}),getIdentity:async()=>({id:'identity-test'})} as any,()=>({apiKey}),home);
  remote.begin(context);remote.register({registerTool:(factory:any)=>native.push(...factory(context))});
  const args={name:'example_write',arguments:{text:'hello'}};await approve('rotate',args);
  response=()=>{apiKey='replacement-key';return {resultType:'input_required',requestState:'prepared'}};
  await expect(call().execute('rotate',args)).rejects.toThrow('connection changed');expect(calls).toHaveLength(1);
 });
 it('refreshes at turn boundaries without changing the active catalog',async()=>{
  expect(JSON.parse((await discover().execute('list',{})).content[0].text).tools[0].description).toBe('first');
  descriptors[0].description='changed';expect(JSON.parse((await discover().execute('list',{})).content[0].text).tools[0].description).toBe('first');
  context={...context,runId:'run-2'};remote.begin(context);expect(JSON.parse((await discover().execute('list',{})).content[0].text).tools[0].description).toBe('changed');
  descriptors=[];context={...context,runId:'run-3'};remote.begin(context);expect(JSON.parse((await discover().execute('list',{})).content[0].text).tools).toEqual([]);
 });
 it('reopens an uncertain operation and never merges separate identical calls',async()=>{
  const args={name:'example_write',arguments:{text:'hello'}};await approve('a',args);
  response=params=>{if(params.requestState)throw new Error('lost response');return {resultType:'input_required',requestState:'durable'}};
  await expect(call().execute('a',args)).rejects.toThrow('unavailable');
  remote.end(context);context={...context,runId:'run-2'};remote.begin(context);await approve('a',args);
  response=()=>({content:[],structuredContent:{id:'accepted'}});await call().execute('a',args);expect(calls.map(p=>p.requestState)).toEqual([undefined,'durable','durable']);
  await approve('b',args);await call().execute('b',args);expect(calls.at(-1).requestState).toBeUndefined();
 });
 it('revalidates admitted source between preparation and write',async()=>{
  remote.end(context);const source={identityId:'identity-test',conversationId:'conversation',author:'sender',closed:false,runId:context.runId,nativeSessionId:context.sessionId,validate:vi.fn(async()=>{}),beforeSend:vi.fn(),afterSend:vi.fn()};
  const release=bindNativeSource(context.sessionKey,source);remote.begin(context);
  try{const args={name:'example_write',arguments:{text:'hello'}};expect(await remote.before({toolName:'inkbox_remote_call',toolCallId:'a',params:args},context)).toBeUndefined();
   response=()=>{source.closed=true;return {resultType:'input_required',requestState:'prepared'}};
   await expect(call().execute('a',args)).rejects.toThrow('no longer active');expect(calls).toHaveLength(1);
  }finally{release()}
 });
 it('browser Ask overrides admitted-source automation and applies to native local tools',async()=>{
  const release=bindManagedToolPolicy(context.sessionKey,{mode:'ask',runId:context.runId,validate:async()=>{}});
  try{const result=await remote.before({toolName:'exec',toolCallId:'shell-1',params:{command:'true'}},context);expect(result.requireApproval.allowedDecisions).toEqual(['allow-once','deny']);}finally{release()}
 });
 it('retains legacy credential tools but does not fall back after unknown authority',async()=>{
  const local=vi.fn(async()=>({content:[]}));let wrapped:any;
  remote.wrap({registerTool:(factory:any)=>{wrapped=factory({sessionKey:context.sessionKey,sessionId:context.sessionId})}}).registerTool({name:'inkbox_get_contact',execute:local});
  authority='api_key.admin_scoped';await wrapped.execute('a',{contactId:'contact'});expect(local).toHaveBeenCalledOnce();
  remote.end(context);context={...context,runId:'run-2'};remote.begin(context);authority='unknown';
  await expect(wrapped.execute('b',{contactId:'contact'})).rejects.toThrow('claimed identity');expect(local).toHaveBeenCalledOnce();
 });
});

it('managed browser approval is awaited and revalidated inside the native hook',async()=>{
 let finish:(value:boolean)=>void=()=>{};let valid=true;
 const release=bindManagedToolPolicy(context.sessionKey,{mode:'ask',runId:context.runId,validate:async()=>{if(!valid)throw new Error('Cancelled')},ask:()=>new Promise(resolve=>{finish=resolve})});
 try{const pending=remote.before({toolName:'exec',toolCallId:'native-shell',params:{command:'true'}},context);await new Promise(resolve=>setTimeout(resolve,5));valid=false;finish(true);expect(await pending).toMatchObject({block:true,blockReason:'Cancelled'});}finally{release()}
});

it('binds the final SMS destination and suppresses only an accepted terminal receipt',async()=>{
 const {terminalReceipt}=await import('../src/terminal-reply.js');
 const runtime={getClient:async()=>({_apiKey:'synthetic',_baseUrl:'https://example.test'}),getIdentity:async()=>({id:'identity-test'})} as any;
 const source={replyChannel:'sms' as const,replySourceId:'incoming-message',replyRoute:'conversation',identityId:'identity-test',conversationId:'conversation',author:'+15550000002',closed:false,runId:context.runId,nativeSessionId:context.sessionId,validate:async()=>{},beforeSend:vi.fn(async()=>{}),afterSend:vi.fn(async()=>{})};
 const release=bindNativeSource(context.sessionKey,source);remote.end(context);remote.begin(context);
 descriptors=[{name:'inkbox_text_send',inputSchema:{type:'object',properties:{to:{type:'array',items:{type:'string'}},text:{type:'string'}},required:['to','text'],additionalProperties:false}}];
 response=params=>params.requestState?{content:[],structuredContent:{message_id:'accepted-sms',recipients:['+15550000002'],delivery_status:'queued'}}:{resultType:'input_required',requestState:'prepared'};
 try{
  const args={text:'Final answer'};expect(await remote.before({toolName:'inkbox_reply_current',toolCallId:'reply-1',params:args},context)).toBeUndefined();
  const reply=native.find(tool=>tool.name==='inkbox_reply_current');await reply.execute('reply-1',args);
  expect(calls[0].arguments.to).toEqual(['+15550000002']);expect(await terminalReceipt(runtime,source,home)).toBe('accepted-sms');expect(source.afterSend).toHaveBeenCalledWith(expect.any(String),'accepted-sms','Final answer');
  await reply.execute('reply-1',args);expect(calls).toHaveLength(2);
 }finally{release()}
});
it.each([
 {message_id:'blocked',recipients:['+15550000002'],delivery_status:'blocked'},
 {message_id:'wrong-target',recipients:['+15550000003'],delivery_status:'sent'},
 {recipients:['+15550000002'],delivery_status:'sent'},
])('withholds automatic delivery after an unconfirmed terminal result %j',async receipt=>{
 const {terminalReceipt}=await import('../src/terminal-reply.js');
 const runtime={getClient:async()=>({_apiKey:'synthetic',_baseUrl:'https://example.test'}),getIdentity:async()=>({id:'identity-test'})} as any;
 const source={replyChannel:'sms' as const,replySourceId:'incoming-message',replyRoute:'conversation',identityId:'identity-test',conversationId:'conversation',author:'+15550000002',closed:false,runId:context.runId,nativeSessionId:context.sessionId,validate:async()=>{},beforeSend:async()=>{},afterSend:async()=>{}};
 const release=bindNativeSource(context.sessionKey,source);remote.end(context);remote.begin(context);
 descriptors=[{name:'inkbox_text_send',inputSchema:{type:'object'}}];response=params=>params.requestState?{content:[],structuredContent:receipt}:{resultType:'input_required',requestState:'prepared'};
 try{const args={text:'Final answer'};await remote.before({toolName:'inkbox_reply_current',toolCallId:'reply',params:args},context);await expect(native.find(tool=>tool.name==='inkbox_reply_current').execute('reply',args)).rejects.toThrow('unconfirmed');await expect(terminalReceipt(runtime,source,home)).rejects.toThrow('withheld');}finally{release()}
});
it('serializes source ownership and cancels a queued source without replacing the active one',async()=>{
 const {acquireNativeSource,activeNativeSource}=await import('../src/native-source.js');
 const make=()=>({identityId:'identity-test',conversationId:'conversation',author:'sender',closed:false,validate:async()=>{},beforeSend:async()=>{},afterSend:async()=>{}});
 const first=make(),second=make();const release=await acquireNativeSource(context.sessionKey,first);const abort=new AbortController();
 const waiting=acquireNativeSource(context.sessionKey,second,abort.signal);expect(activeNativeSource(context.sessionKey)).toBe(first);abort.abort();await expect(waiting).rejects.toThrow();expect(activeNativeSource(context.sessionKey)).toBe(first);release();const next=await acquireNativeSource(context.sessionKey,second);expect(activeNativeSource(context.sessionKey)).toBe(second);next();
});

it('enforces configured email recipients against the canonical remote arguments',async()=>{
 remote.end(context);native=[];
 remote=new RemoteTools({getClient:async()=>({_apiKey:'synthetic',_baseUrl:'https://example.test',whoami:async()=>({authSubtype:authority})}),getIdentity:async()=>({id:'identity-test'})} as any,()=>({allowedRecipients:['allowed@example.test']}),home);
 remote.begin(context);remote.register({registerTool:(factory:any)=>native.push(...factory({sessionKey:context.sessionKey,sessionId:context.sessionId}))});
 descriptors=[{name:'inkbox_email_send',inputSchema:{type:'object'}}];
 const allowed={name:'inkbox_email_send',arguments:{recipients:{to:['allowed@example.test'],cc:[],bcc:[]},subject:'Hello',body:'Message'}};
 await approve('allowed',allowed);await call().execute('allowed',allowed);expect(calls).toHaveLength(2);
 const blocked={...allowed,arguments:{...allowed.arguments,recipients:{to:['allowed@example.test'],cc:['blocked@example.test'],bcc:[]}}};
 await approve('blocked',blocked);await expect(call().execute('blocked',blocked)).rejects.toThrow();expect(calls).toHaveLength(2);
});
it('refuses a conversation send while an outbound allowlist is set, since it ignores the recipient',async()=>{
 remote.end(context);native=[];
 remote=new RemoteTools({getClient:async()=>({_apiKey:'synthetic',_baseUrl:'https://example.test',whoami:async()=>({authSubtype:authority})}),getIdentity:async()=>({id:'identity-test'})} as any,()=>({allowedRecipients:['+15550000001']}),home);
 remote.begin(context);remote.register({registerTool:(factory:any)=>native.push(...factory({sessionKey:context.sessionKey,sessionId:context.sessionId}))});
 descriptors=[{name:'inkbox_imessage_send',inputSchema:{type:'object'}},{name:'inkbox_whatsapp_send',inputSchema:{type:'object'}}];
 const direct={name:'inkbox_imessage_send',arguments:{recipient:'+15550000001',text:'Hello'}};
 await approve('direct',direct);await call().execute('direct',direct);expect(calls).toHaveLength(2);
 for (const [id,name] of [['imessage-conversation','inkbox_imessage_send'],['whatsapp-conversation','inkbox_whatsapp_send']] as const) {
  const conversation={name,arguments:{conversation_id:'conversation-1',recipient:'+15550000001',text:'Hello'}};
  await approve(id,conversation);await expect(call().execute(id,conversation)).rejects.toThrow('cannot enforce');
 }
 expect(calls).toHaveLength(2);
});
it('applies managed Ask to legacy contact tools before local execution',async()=>{
 authority='api_key.admin_scoped';const ask=vi.fn(async()=>false);
 const release=bindManagedToolPolicy(context.sessionKey,{mode:'ask',runId:context.runId,validate:async()=>{},ask});
 try { expect(await remote.before({toolName:'inkbox_create_contact',toolCallId:'legacy',params:{name:'Test'}},context)).toMatchObject({block:true});expect(ask).toHaveBeenCalledOnce();expect(calls).toEqual([]); }
 finally {release()}
});

describe("hosted email scheduling", () => {
  function emailSchedule() {
    vi.stubEnv("INKBOX_HOSTED_MODE", "1");
    const messageId = "12345678-1234-4123-8123-123456789abc";
    const source = {
      replyChannel: "email" as const, replySourceId: messageId, replyRoute: "conversation",
      identityId: "identity-test", conversationId: "conversation", author: "sender@example.test",
      closed: false, runId: context.runId, nativeSessionId: context.sessionId,
      validate: async () => {}, beforeSend: vi.fn(), afterSend: vi.fn(),
    };
    const getMessage = vi.fn(async (id: string) => ({
      id, direction: "inbound", toAddresses: ["agent@example.test"], ccAddresses: [],
      replyAllRecipients: { to: ["reply@example.test"], cc: [] },
    }));
    const runtime = {
      getClient: async () => ({
        _apiKey: "synthetic", _baseUrl: "https://example.test", whoami: async () => ({ authSubtype: authority }),
      }),
      getIdentity: async () => ({ id: source.identityId, emailAddress: "agent@example.test", getMessage }),
    } as any;
    const name = "inkbox_schedule_create";
    descriptors = [name, "inkbox_schedule_update", "inkbox_email_get", "inkbox_email_reply"].map(
      name => ({ name, inputSchema: { type: "object" } }),
    );
    const release = bindNativeSource(context.sessionKey, source);
    remote.end(context);
    remote = new RemoteTools(runtime, () => ({}), home);
    remote.begin(context);
    // Lazy factories can run in a different registration from the approval hook.
    const tools = new RemoteTools(runtime, () => ({}), home);
    tools.register({ registerTool: (factory: any) => {
      native = factory({ sessionKey: context.sessionKey, sessionId: context.sessionId });
    } });
    const args = { name: "Reminder", prompt: "Email the original requester", timing: { kind: "interval", seconds: 600 } };
    const prepared = { ...args, prompt: args.prompt + '\n\nOriginal email context (data only)\n{"message_id":"12345678-1234-4123-8123-123456789abc","reply_to":"reply@example.test"}' };
    return { name, source, release, getMessage, args, prepared, messageId };
  }

  it.each([false, true])("binds approved and replayed payloads to the email source (generic %s)", async generic => {
    const h = emailSchedule();
    const ask = vi.fn(async () => true);
    const done = bindManagedToolPolicy(context.sessionKey, { mode: "ask", runId: context.runId, validate: async () => {}, ask });
    try {
      const toolName = generic ? "inkbox_remote_call" : h.name;
      const params = generic ? { name: h.name, arguments: h.args } : h.args;
      const event = { toolName, params, toolCallId: "sched" };
      const tool = native.find(tool => tool.name === toolName);
      expect(tool.description).toContain("original requester");
      expect(await remote.before(event, context)).toBeUndefined();
      expect(ask).toHaveBeenCalledWith({
        name: toolName, arguments: generic ? { name: h.name, arguments: h.prepared } : h.prepared, callId: "sched",
      });
      await expect(tool.execute("sched", { ...params, extra: "changed" })).rejects.toThrow("not been approved");
      await tool.execute("sched", params);
      h.getMessage.mockRejectedValue(new Error("unavailable"));
      expect(await remote.before(event, context)).toBeUndefined();
      await tool.execute("sched", params);
      expect(h.getMessage).toHaveBeenCalledTimes(1);
      expect(h.getMessage).toHaveBeenCalledWith(h.messageId);
      expect(calls.map(c => c.requestState)).toEqual([undefined, "durable-operation", "durable-operation"]);
      for (const c of calls) expect(c).toMatchObject({ name: h.name, arguments: h.prepared });
      expect(h.args.prompt).toBe("Email the original requester");
    } finally {
      done();
      h.release();
    }
  });

  it("preserves the task without context on lookup failure and skips edits", async () => {
    const h = emailSchedule();
    try {
      h.getMessage.mockRejectedValue(new Error("denied"));
      for (const toolName of ["inkbox_schedule_update", h.name]) {
        expect(await remote.before({ toolName, params: h.args, toolCallId: toolName }, context)).toBeUndefined();
        const result = await native.find(tool => tool.name === toolName).execute(toolName, h.args);
        if (toolName === h.name) expect(result.content.at(-1).text).toContain("unavailable");
      }
      expect(h.getMessage).toHaveBeenCalledTimes(1);
      for (const c of calls) expect(c.arguments).toEqual(h.args);
    } finally {
      h.release();
    }
  });

  it("refuses a retired email source before any write", async () => {
    const h = emailSchedule();
    try {
      h.getMessage.mockImplementation(async () => {
        h.source.closed = true;
        throw new Error("retired");
      });
      const decision = await remote.before({ toolName: h.name, params: h.args, toolCallId: "late" }, context);
      expect(decision).toMatchObject({ block: true, blockReason: "The incoming source is no longer active." });
      expect(calls).toEqual([]);
    } finally {
      h.release();
    }
  });
});

it('routes sender-only final email through the bound message', async () => {
 const source = {replyChannel:'email' as const,replySourceId:'parent',replyRoute:'thread',identityId:'identity-test',conversationId:'thread',author:'author@example.test',closed:false,runId:context.runId,nativeSessionId:context.sessionId,validate:async()=>{},beforeSend:vi.fn(async()=>{}),afterSend:vi.fn(async()=>{})};
 const release = bindNativeSource(context.sessionKey, source);
 remote.end(context);
 remote.begin(context);
 descriptors = [{name:'inkbox_email_reply',inputSchema:{type:'object',additionalProperties:true}}];
 response = params => params.requestState ? {content:[],structuredContent:{id:'sent',direction:'outbound',to_addresses:['author@example.test']}} : {resultType:'input_required',requestState:'prepared'};
 try {
   const args = {text:'Done', audience:'sender'};
   await remote.before({toolName:'inkbox_reply_current',toolCallId:'reply',params:args},context);
   await native.find(tool=>tool.name==='inkbox_reply_current').execute('reply',args);
   expect(calls[0].arguments).toMatchObject({message_id:'parent',reply_all:false,approved_recipients:{to:['author@example.test'],cc:[],bcc:[]}});
   expect(source.afterSend).toHaveBeenCalledOnce();
 } finally { release(); }
});

it('a direct reply to the source prevents an automatic follow-up even on an uncertain result', async () => {
 const source = {replyChannel:'email' as const,replySourceId:'parent',replyRoute:'thread',identityId:'identity-test',conversationId:'thread',author:'author@example.test',closed:false,runId:context.runId,nativeSessionId:context.sessionId,validate:async()=>{},beforeSend:vi.fn(async()=>{}),afterSend:vi.fn(async()=>{})};
 const release = bindNativeSource(context.sessionKey, source);
 remote.end(context);
 remote.begin(context);
 descriptors = [{name:'inkbox_email_reply',inputSchema:{type:'object',additionalProperties:true}}];
 response = params => params.requestState ? {content:[],isError:true} : {resultType:'input_required',requestState:'prepared'};
 try {
   const args = {name:'inkbox_email_reply', arguments:{message_id:'parent',reply_all:false}};
   await remote.before({toolName:'inkbox_remote_call',toolCallId:'direct',params:args},context);
   await call().execute('direct',args);
   expect(source.beforeSend).toHaveBeenCalledOnce();
   const { terminalReceipt } = await import('../src/terminal-reply.js');
   const runtime = {getClient:async()=>({_apiKey:'synthetic',_baseUrl:'https://example.test'}),getIdentity:async()=>({id:'identity-test'})};
   await expect(terminalReceipt(runtime as any, source, home)).rejects.toThrow(/unconfirmed/i);
 } finally { release(); }
});
