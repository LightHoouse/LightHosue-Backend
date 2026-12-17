import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MongoClient } from 'mongodb';
import { groupIndexes,groupRoute } from './groups.js';
import { randomUUID } from 'node:crypto';

test('real Mongo group ownership, recording, guidance isolation and closure',async()=>{
 const mongo=process.env.TEST_MONGODB_URI?undefined:await MongoMemoryServer.create();const client=new MongoClient(process.env.TEST_MONGODB_URI || mongo!.getUri());await client.connect();const db=client.db('lighthouse_test_'+randomUUID().replaceAll('-',''));await groupIndexes(db);
 const published:{topic:string;payload:any;retain:boolean}[]=[];
 const prevSecret=process.env.MQTT_JWT_SECRET,prevPub=process.env.MQTT_PUBLIC_URL;
 process.env.MQTT_JWT_SECRET='test-mqtt-jwt-secret-at-least-32-chars';
 process.env.MQTT_PUBLIC_URL='mqtts://emqx.example.test:8883';
 const server=createServer(async(req,res)=>{await groupRoute(req,res,db,async()=>{let s='';for await(const chunk of req)s+=chunk;return JSON.parse(s||'{}');},(topic,payload,retain=false)=>{published.push({topic,payload,retain});});});
 await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const address=server.address();assert.ok(address&&typeof address!=='string');const base=`http://127.0.0.1:${address.port}`;
 async function call(route:string,body?:unknown,token?:string){const r=await fetch(base+route,{method:body===undefined?'GET':'POST',headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`}:{})},body:body===undefined?undefined:JSON.stringify(body)});return {status:r.status,data:await r.json() as any};}
 try {
  const a=await call('/v1/groups',{name:'Assistant',groupName:'A'});assert.equal(a.status,201);assert.equal(a.data.mqtt,undefined);
  const device={deviceId:randomUUID(),localIps:['192.168.1.12']};
  let s=await call('/v1/join',{name:'Student',code:a.data.group.code,device});assert.equal(s.data.role,'student');
  assert.equal(s.data.mqtt.url,'mqtts://emqx.example.test:8883');
  assert.equal(s.data.mqtt.topics.steps,`lab/${a.data.group.groupId}/steps`);
  assert.equal((await call('/v1/mqtt',undefined,s.data.token)).data.mqtt.username,s.data.memberId);
  assert.equal((await call('/v1/mqtt',undefined,a.data.token)).data.mqtt,null);
  const b=await call('/v1/groups',{name:'Other',groupName:'B'});
  assert.equal((await call('/v1/group')).status,401);
  assert.equal((await call('/v1/recordings',{name:'Bad',process:'fixture'},s.data.token)).status,403);
   const r=await call('/v1/recordings',{name:'Lesson',process:'com.example.fixture'},a.data.token);assert.equal(r.status,201);
   const slider={automationId:'',role:'Slider',name:'Hue',enabled:true,selected:null,checkedValue:null,expanded:null,boundsNorm:[.5,.6,.1,.02]};
   const state={windowTitle:'Fixture',visibleNames:[],elements:[slider,{...slider,name:'Other'},{...slider,role:'Button',name:'Shape tools'}],observedAt:Date.now()};
   const capture={surface:'ax',preState:state,postState:null,details:{className:'Button',ancestors:[],supportedPatterns:[],enabled:true,bboxNorm:[0,0,1,1],appVersion:''},env:{os:'macOS',dpi:2,resolution:[1920,1080],monitorCount:1,locale:'en-US'}};
   const step={eventId:randomUUID(),event:'click',target:{automationId:'save',name:'Simpan',controlType:'Button'},window:{process:'com.example.fixture',title:'Fixture'},timestamp:Date.now(),capture};
  const route=`/v1/recordings/${r.data.recordingId}/steps`;
    const macStep=await call(route,step,a.data.token);assert.equal(macStep.status,201,JSON.stringify(macStep.data));
    assert.equal((await call(route,step,a.data.token)).status,200);
    const invalidShortcut={...step,eventId:randomUUID(),event:'keypress',key:'a',button:'left',modifiers:['Meta']};
    assert.equal((await call(route,invalidShortcut,a.data.token)).status,400);
    const compact=await call(route+'?compact=1',undefined,s.data.token);
    const controls=compact.data.steps[0].capture.preState.elements;
    assert.deepEqual(controls[0].boundsNorm,slider.boundsNorm);
    assert.equal(controls[1].boundsNorm,undefined);
    assert.deepEqual(controls[2].boundsNorm,slider.boundsNorm);
    const recorded=await call(route,undefined,a.data.token);assert.equal(recorded.data.steps[0].contract.target.surface,'ax');
  assert.equal((await call(route,{...step,eventId:randomUUID(),typedText:'secret'},a.data.token)).status,400);
  assert.equal((await call(route,undefined,b.data.token)).status,404);
  assert.equal((await call('/v1/guide',{recordingId:r.data.recordingId},b.data.token)).status,404);
  const guide=await call('/v1/guide',{recordingId:r.data.recordingId,question:'Simpan'},s.data.token);assert.equal(guide.status,200);assert.equal(guide.data.step.target.automationId,'save');assert.equal(guide.data.total,1);
  assert.equal((await call('/v1/guide',{question:'Simpan'},s.data.token)).status,200);
  assert.equal((await call('/v1/activity',undefined,s.data.token)).status,403);
  assert.equal((await call('/v1/activity',undefined,b.data.token)).data.questions.length,0);
  const activity=await call('/v1/activity',undefined,a.data.token);assert.ok(activity.data.questions.some((q:any)=>q.question==='Simpan'&&q.name==='Student'));
  const roster=await call('/v1/group',undefined,a.data.token);assert.deepEqual(roster.data.members.find((m:any)=>m.role==='student').device.localIps,['192.168.1.12']);const studentRoster=await call('/v1/group',undefined,s.data.token);assert.equal(studentRoster.data.members.find((m:any)=>m.role==='student').device,undefined);

  const limitRoute='/v1/group/students/'+s.data.memberId+'/prompt-limit';
  assert.equal((await call('/v1/group/settings',{promptLimit:3},a.data.token)).status,200);
  const simultaneous=await Promise.all([call('/v1/guide',{question:'Simpan'},s.data.token),call('/v1/guide',{question:'Simpan'},s.data.token)]);
  assert.deepEqual(simultaneous.map(reply=>reply.status).sort(),[200,429]);
  assert.equal((await call('/v1/guide',{recordingId:r.data.recordingId},s.data.token)).status,200);
  assert.equal((await call(limitRoute,{promptLimit:4},s.data.token)).status,403);
  assert.equal((await call(limitRoute,{promptLimit:4},b.data.token)).status,404);
  assert.equal((await call(limitRoute,{promptLimit:4},a.data.token)).status,200);
  assert.equal((await call('/v1/guide',{question:'Simpan'},s.data.token)).status,200);
  const previous=s;
  assert.equal((await call('/v1/leave',{},s.data.token)).status,200);
  assert.equal((await call('/v1/group',undefined,previous.data.token)).status,401);
  s=await call('/v1/join',{name:'Student',code:a.data.group.code,device});
  assert.equal(s.data.memberId,previous.data.memberId);
  assert.deepEqual((await call('/v1/group',undefined,s.data.token)).data.promptUsage,{used:4,limit:4});
  assert.equal((await call(limitRoute,{promptLimit:null},a.data.token)).status,200);
  assert.equal((await call('/v1/group/settings',{promptLimit:null},a.data.token)).status,200);

  const ack={cmdId:guide.data.cmdId,stepId:guide.data.step.stepId,resolved:false,strategy:null,blockedBy:'target'};
  assert.equal((await call('/v1/ack',ack,s.data.token)).status,200);
  const progress=(await call('/v1/group',undefined,a.data.token)).data.members.find((m:any)=>m.memberId===s.data.memberId).guideProgress;
  assert.equal(progress.state,'blocked');assert.equal(progress.reason,'target');assert.equal(progress.seq,1);
  assert.equal((await call('/v1/group',undefined,s.data.token)).data.members.find((m:any)=>m.memberId===s.data.memberId).guideProgress,undefined);
  const resume={...ack,cmdId:randomUUID(),resolved:true,blockedBy:undefined};
  await call('/v1/ack',resume,s.data.token);
  await call('/v1/ack',{...resume,interaction:'target-clicked'},s.data.token);
  await call('/v1/ack',{...ack,blockedBy:'lost'},s.data.token);
  assert.equal((await call('/v1/group',undefined,a.data.token)).data.members.find((m:any)=>m.memberId===s.data.memberId).guideProgress.state,'completed');

  let releaseStream=()=>{}, streamMode='success';
  const ai=createServer(async(req,res)=>{
    for await(const _ of req){};
    res.setHeader('content-type','application/x-ndjson');
    res.write(JSON.stringify({type:'selection',stepId:streamMode==='foreign'?randomUUID():streamMode==='explain'?null:guide.data.step.stepId,...(streamMode==='explain'?{mode:'explain'}:{})})+'\n');
    res.write(JSON.stringify({type:'delta',text:'Klik tombol '})+'\n');
    if(streamMode==='explain'){res.end(JSON.stringify({type:'done'})+'\n');}
    else if(streamMode==='success'){await new Promise<void>(resolve=>{releaseStream=resolve;});res.end(JSON.stringify({type:'delta',text:'Simpan.'})+'\n'+JSON.stringify({type:'done'})+'\n');}
    else res.end(JSON.stringify({type:'error',message:'private provider detail'})+'\n');
  });
  await new Promise<void>(resolve=>ai.listen(0,'127.0.0.1',resolve));
  const aiAddress=ai.address();assert.ok(aiAddress&&typeof aiAddress!=='string');const previousAI=process.env.LAB_AI_URL;process.env.LAB_AI_URL=`http://127.0.0.1:${aiAddress.port}`;
  const streamRequest=()=>fetch(base+'/v1/guide',{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${s.data.token}`},body:JSON.stringify({question:'Simpan',stream:true})});
  try{
    const streamed=await streamRequest();assert.equal(streamed.status,200);const reader=streamed.body!.getReader();
    const first=await reader.read();const initial=new TextDecoder().decode(first.value);assert.match(initial,/"type":"delta"/);assert.doesNotMatch(initial,/"type":"result"/);releaseStream();
    let rest='';while(true){const chunk=await reader.read();if(chunk.done)break;rest+=new TextDecoder().decode(chunk.value);}assert.match(rest,/"type":"result"/);assert.match(rest,/Simpan/);
    streamMode='explain';const explanationResponse=await streamRequest();const explanationEvents=(await explanationResponse.text()).trim().split('\n').map(line=>JSON.parse(line));const explained=explanationEvents.find(e=>e.type==='result').command;assert.equal(explained.answerMode,'explain');assert.equal(explained.step,undefined);
    streamMode='broken';const broken=await streamRequest();const interrupted=await broken.text();assert.match(interrupted,/"type":"error"/);assert.doesNotMatch(interrupted,/private provider detail|"type":"result"/);
    streamMode='foreign';const foreign=await streamRequest();assert.equal(foreign.status,404);assert.doesNotMatch(await foreign.text(),/"type":"delta"/);
  }finally{releaseStream();if(previousAI===undefined)delete process.env.LAB_AI_URL;else process.env.LAB_AI_URL=previousAI;await new Promise<void>(resolve=>ai.close(()=>resolve()));}
  assert.equal((await call('/v1/group/settings',{askEnabled:false},s.data.token)).status,403);
  await call('/v1/group/settings',{askEnabled:false},a.data.token);
  // Exam Lock blocks questions, step-by-step guidance, and student step downloads alike.
  assert.equal((await call('/v1/guide',{question:'Simpan'},s.data.token)).status,423);
  assert.equal((await call('/v1/guide',{question:''},s.data.token)).status,423);
  assert.equal((await call(route+'?compact=1',undefined,s.data.token)).status,423);
  assert.equal((await call(route+'?compact=1',undefined,a.data.token)).status,200);
  const lockState=published.filter(e=>e.topic===`lab/${a.data.group.groupId}/state`).at(-1);
  assert.equal(lockState?.retain,true);assert.equal(lockState?.payload.askEnabled,false);
  const beforeLockSteps=published.filter(e=>e.topic===`lab/${a.data.group.groupId}/steps`).length;
  assert.equal((await call(route,{...step,eventId:randomUUID()},a.data.token)).status,201);
  assert.equal(published.filter(e=>e.topic===`lab/${a.data.group.groupId}/steps`).length,beforeLockSteps);
   await call('/v1/group/settings',{askEnabled:true},a.data.token);
   assert.equal((await call('/v1/guide',{recordingId:r.data.recordingId,question:'Unrelated'},s.data.token)).status,404);
   const numericShortcut={...step,eventId:randomUUID(),event:'keypress',key:'1',button:'left',modifiers:['Meta']};
   assert.equal((await call(route,numericShortcut,a.data.token)).status,201);
   assert.ok((await call(route,undefined,a.data.token)).data.steps.some((s:any)=>s.contract.event.key==='1'));
  await call(`/v1/recordings/${r.data.recordingId}/stop`,{},a.data.token);
  assert.equal((await call(route,{...step,eventId:randomUUID()},a.data.token)).status,409);
  assert.equal((await call(route,{...step,enrichment:false},a.data.token)).status,200);
   const enrichment={...capture,postState:state};
   assert.equal((await call(route,{...step,enrichment:true,capture:enrichment},a.data.token)).status,200);
    const stored=await call(route,undefined,a.data.token);assert.equal(stored.data.steps.length,3);assert.deepEqual(stored.data.steps[0].capture.postState,state);
    assert.equal((await call(route,{eventId:step.eventId,enrichment:true},a.data.token)).status,400);
    assert.equal((await call(route,{eventId:step.eventId,enrichment:true,target:{name:'Polygon',controlType:'MenuItem'}},a.data.token)).status,200);
    const relabeled=await call(route+'?compact=1',undefined,s.data.token);
    assert.deepEqual(relabeled.data.steps[0].target,{automationId:'',name:'Polygon',controlType:'MenuItem'});
    const delta=await call(route+'?compact=1&afterSeq=1',undefined,s.data.token);assert.deepEqual(delta.data.steps.map((x:any)=>x.seq),[2,3]);assert.equal(delta.data.steps[0].contract,undefined);
    const stepEvents=published.filter(e=>e.topic===`lab/${a.data.group.groupId}/steps`);
    assert.ok(stepEvents.some(e=>e.payload.kind==='step'&&e.payload.step.seq===1&&e.payload.step.contract===undefined));
    assert.ok(stepEvents.some(e=>e.payload.kind==='enrichment'&&e.payload.eventId===step.eventId&&e.payload.postState));
    assert.ok(stepEvents.some(e=>e.payload.kind==='enrichment'&&e.payload.eventId===step.eventId&&e.payload.target?.name==='Polygon'));
   assert.equal(stored.data.steps[0].contract.target.surface,'ax');
   assert.equal((await call(route,{...step,event:'type',enrichment:true,capture:enrichment},a.data.token)).status,409);
   assert.equal((await call(route,{...step,eventId:randomUUID(),enrichment:true,capture:enrichment},a.data.token)).status,409);
  assert.equal((await call('/v1/group/close',{},s.data.token)).status,403);
  await call('/v1/group/close',{},a.data.token);
  const closedState=published.filter(e=>e.topic===`lab/${a.data.group.groupId}/state`).at(-1);
  assert.equal(closedState?.retain,true);assert.equal(closedState?.payload.closed,true);
  assert.equal((await call('/v1/group',undefined,s.data.token)).status,410);
  assert.equal((await call('/v1/join',{name:'Late',code:a.data.group.code})).status,404);
  const bulk=await call('/v1/recordings',{name:'Bulk',process:'com.example.fixture'},b.data.token);
  const bulkRoute='/v1/recordings/'+bulk.data.recordingId+'/steps';
  const bulkSteps=Array.from({length:120},()=>({...step,eventId:randomUUID(),window:{...step.window,url:'https://test:example@example.test/path?q=sample#bookmark'}}));
  for(let offset=0;offset<bulkSteps.length;offset+=20){
    assert.equal((await call(bulkRoute+'/batch',{steps:bulkSteps.slice(offset,offset+20)},b.data.token)).status,200);
  }
  assert.equal((await call(bulkRoute+'/batch',{steps:bulkSteps.slice(0,20)},b.data.token)).status,200);
  assert.equal((await call(bulkRoute,{eventId:bulkSteps[5].eventId,enrichment:true,postState:state},b.data.token)).status,200);
  assert.equal((await call(bulkRoute,{eventId:randomUUID(),enrichment:true,postState:state},b.data.token)).status,409);
  const bulkRead=await call(bulkRoute,undefined,b.data.token);
  assert.deepEqual(bulkRead.data.steps.map((row:any)=>row.seq),Array.from({length:120},(_,index)=>index+1));
  assert.equal(bulkRead.data.steps[5].window.url,'https://example.test');
  assert.deepEqual(bulkRead.data.steps[5].capture.postState,state);
 }finally{if(prevSecret===undefined)delete process.env.MQTT_JWT_SECRET;else process.env.MQTT_JWT_SECRET=prevSecret;if(prevPub===undefined)delete process.env.MQTT_PUBLIC_URL;else process.env.MQTT_PUBLIC_URL=prevPub;await new Promise<void>(r=>server.close(()=>r()));await db.dropDatabase();await client.close();await mongo?.stop();}
});
