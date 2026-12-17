import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Db } from 'mongodb';
import { z } from 'zod';
import { recordContract } from './record-contract.js';
import { readEvents } from './ndjson.js';
import { redactDeep, redactText } from './redact.js';
import { allowedMqttUrl, signMqttToken, topicId } from './safety.js';

export type GroupPublisher = (topic: string, payload: unknown, retain?: boolean) => void;
const compactState=(st:any)=>st?{...st,elements:Array.isArray(st.elements)?st.elements.map((e:any)=>({automationId:e.automationId,role:e.role,name:e.name,enabled:e.enabled,selected:e.selected,checkedValue:e.checkedValue,expanded:e.expanded,
  // Retain Figma picker and toolbar anchors when sending compact steps to students.
  ...(((e.role==='Slider' && e.name==='Hue') || (e.role==='Button' && e.name==='Shape tools')) && e.boundsNorm ? {boundsNorm:e.boundsNorm} : {})
})):[]}:null;
function compactStep(row:any){
  const {contract:_contract,_id:_id,...rest}=row;
  return rest.capture?{...rest,capture:{...rest.capture,preState:compactState(rest.capture.preState),postState:compactState(rest.capture.postState)}}:rest;
}
function issueMqtt(groupId:string,memberId:string,memberExpiresAt:Date){
  const secret=process.env.MQTT_JWT_SECRET||'';
  const url=allowedMqttUrl(process.env.MQTT_PUBLIC_URL||process.env.MQTT_URL||'');
  if(secret.length<32||!url||!topicId(groupId)||!topicId(memberId))return null;
  const remaining=Math.floor((new Date(memberExpiresAt).getTime()-Date.now())/1000);
  if(remaining<60)return null;
  const ca=process.env.MQTT_CA_CERT||'';
  return {url,...signMqttToken(groupId,memberId,secret,Math.min(7200,remaining)),...(ca?{ca}:{})};
}

const deviceSchema=z.object({deviceId:z.string().uuid(),localIps:z.array(z.ipv4()).max(8)}).strict();
const text = z.string().trim().min(1).max(120);
const promptLimitSchema=z.number().int().min(0).max(1000);
const groupSettingsSchema=z.object({askEnabled:z.boolean().optional(),promptLimit:promptLimitSchema.nullable().optional(),stuckMinutes:z.number().int().min(1).max(60).optional()}).strict()
  .refine(settings=>Object.keys(settings).length>0);
const studentLimitSchema=z.object({promptLimit:promptLimitSchema.nullable()}).strict();
const target = z.object({ automationId:z.string().max(300), name:z.string().max(300), controlType:z.string().max(80) }).strict();
const browserOrigin=z.string().max(500).nullish().transform(value=>{
  if(!value)return value;
  try{
    const parsed=new URL(value);
    return parsed.protocol==='https:'||parsed.protocol==='http:'?parsed.origin:null;
  }catch{return null;}
});
const observedElement=z.object({automationId:z.string().max(300),role:z.string().max(80),name:z.string().max(300),enabled:z.boolean(),selected:z.boolean().nullable(),checkedValue:z.boolean().nullable(),expanded:z.boolean().nullable(),boundsNorm:z.tuple([z.number().min(0).max(1),z.number().min(0).max(1),z.number().min(0).max(1),z.number().min(0).max(1)]).nullable().optional()}).strict();
const observedState=z.object({windowTitle:z.string().max(512),visibleNames:z.array(z.string().max(300)).max(350),elements:z.array(observedElement).max(350),observedAt:z.number().finite()}).strict();
const captureSchema=z.object({surface:z.enum(['uia','ax']),preState:observedState.nullable(),postState:observedState.nullable(),details:z.object({className:z.string().max(300),ancestors:z.array(z.object({role:z.string().max(80),name:z.string().max(300)}).strict()).max(5),supportedPatterns:z.array(z.string().max(120)).max(50),enabled:z.boolean(),bboxNorm:z.array(z.number().finite()).length(4),appVersion:z.string().max(120)}).strict(),env:z.object({os:z.string().max(300),dpi:z.number().positive().nullable(),resolution:z.array(z.number().int()).length(2),monitorCount:z.number().int().positive(),locale:z.string().max(80)}).strict()}).strict();
const stepSchema = z.object({
  eventId:z.string().uuid(), event:z.enum(['click','doubleClick','rightClick','scroll','type','dragDrop','keypress']),
  target, window:z.object({process:text,title:z.string().max(300),url:browserOrigin}).strict(),
  key:z.string().regex(/^(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Delete|Escape|Tab|Enter|Arrow(?:Left|Right|Up|Down)|Home|End|PageUp|PageDown|Plus|Minus)$/).optional(),
  modifiers:z.array(z.enum(['Control','Shift','Alt','Meta','Space'])).max(5).optional(),button:z.enum(['left','right','middle']).optional(),
  scrollDelta:z.tuple([z.number().int().min(-12000).max(12000),z.number().int().min(-12000).max(12000)]).optional(),
  motion:z.object({points:z.array(z.tuple([z.number().min(0).max(1),z.number().min(0).max(1)])).min(2).max(256).optional(),start:z.tuple([z.number().min(0).max(1),z.number().min(0).max(1)]),end:z.tuple([z.number().min(0).max(1),z.number().min(0).max(1)])}).strict().optional(), pointNorm:z.tuple([z.number().min(0).max(1),z.number().min(0).max(1)]).optional(),
  capture:captureSchema.optional(), enrichment:z.boolean().default(false),
  timestamp:z.number().finite(), direction:z.enum(['up','down']).optional(),
}).strict().refine(s=>s.event!=='dragDrop'||!!s.motion,{message:'Drag requires relative start and end'}).refine(s=>s.event!=='scroll'||!!s.direction,{message:'Scroll requires direction'}).refine(s=>s.event!=='keypress'||!!s.key,{message:'Keypress requires key'});
const labelTargetSchema=z.object({name:z.string().trim().min(1).max(80),controlType:z.enum(['Button','MenuItem','TabItem','ListItem'])}).strict();
const stepDeltaSchema=z.object({eventId:z.string().uuid(),enrichment:z.literal(true),postState:observedState.optional(),target:labelTargetSchema.optional()}).strict().refine(d=>d.postState!==undefined||d.target!==undefined,{message:'Enrichment requires postState or target'});
const recordingUploadSchema=z.union([stepDeltaSchema,stepSchema]);
const batchUploadSchema=z.object({steps:z.array(stepSchema).min(1).max(20)}).strict();
const hash = (s:string) => createHash('sha256').update(s).digest('hex');
const expires = () => new Date(Date.now()+7*86400000);
const attempts = new Map<string,{count:number,until:number}>();
function rateLimit(req:IncomingMessage) {
  const key=req.socket.remoteAddress || 'unknown'; const now=Date.now();
  for(const [k,v] of attempts) if(v.until<now) attempts.delete(k);
  const value=attempts.get(key) || {count:0,until:now+60000};
  value.count++; attempts.set(key,value);
  if(value.count>60) throw new Error('429:Too many requests. Please try again in a minute.');
}
export async function groupIndexes(db:Db) {
  await Promise.all([
    db.collection('groups').createIndex({code:1},{unique:true}),
    db.collection('members').createIndex({tokenHash:1},{unique:true}),
    db.collection('members').createIndex({joinKey:1},{unique:true,partialFilterExpression:{joinKey:{$type:'string'}}}),
    db.collection('recordedSteps').createIndex({recordingId:1,eventId:1},{unique:true}),
    db.collection('recordedSteps').createIndex({recordingId:1,seq:1},{unique:true}),
    ...['groups','members','recordings','recordedSteps','guideAcks','questions','announcements','nudges'].map(c=>db.collection(c).createIndex({expiresAt:1},{expireAfterSeconds:0})),
    db.collection('guideAcks').createIndex({groupId:1,stepId:1,at:1}),
    db.collection('nudges').createIndex({groupId:1,memberId:1,at:1}),
    db.collection('announcements').createIndex({groupId:1,at:1}),
  ]);
}
function describeMotion(m:any){
  if(!m||!Array.isArray(m.start)||!Array.isArray(m.end))return '';
  const pct=(v:number)=>Math.max(0,Math.min(100,Math.round(v*100)));
  const zone=(x:number,y:number)=>`${y<0.33?'top':y>0.66?'bottom':'middle'}-${x<0.33?'left':x>0.66?'right':'center'}`;
  const sx=Number(m.start[0]),sy=Number(m.start[1]),ex=Number(m.end[0]),ey=Number(m.end[1]);
  if(![sx,sy,ex,ey].every(Number.isFinite))return '';
  const pts=Array.isArray(m.points)?m.points.length:2;
  return `drag from ${zone(sx,sy)} (${pct(sx)}%,${pct(sy)}%) to ${zone(ex,ey)} (${pct(ex)}%,${pct(ey)}%), ${pts} points`;
}
function summarizeStepForAI(s:any){
  const pre=s.capture?.preState, post=s.capture?.postState;
  const preEls:any[]=Array.isArray(pre?.elements)?pre.elements:[];
  const postEls:any[]=Array.isArray(post?.elements)?post.elements:[];
  const activeSet=new Set<string>();
  for(const el of (postEls.length?postEls:preEls)){
    if((el?.checkedValue===true||el?.selected===true)&&typeof el?.name==='string'&&el.name.trim()&&el.name.trim().length<=80)activeSet.add(el.name.trim());
  }
  const changes:string[]=[];
  if(preEls.length&&postEls.length){
    const preActive=new Set(preEls.filter(el=>(el?.checkedValue===true||el?.selected===true)&&typeof el?.name==='string').map(el=>el.name.trim()));
    for(const name of activeSet){if(!preActive.has(name)&&changes.length<6)changes.push(`activated: ${name}`);}
    const preNames=new Set((Array.isArray(pre?.visibleNames)?pre.visibleNames:[]).filter((n:unknown)=>typeof n==='string'));
    const interactive=new Set(['Button','ToggleButton','MenuItem','RadioButton','TabItem','CheckBox','SplitButton']);
    const seen=new Set<string>();
    const orderedNames=[
      ...postEls.filter(el=>interactive.has(String(el?.role||''))&&typeof el?.name==='string').map(el=>el.name as string),
      ...(Array.isArray(post?.visibleNames)?post.visibleNames:[]).filter((n:unknown)=>typeof n==='string'),
    ];
    for(const name of orderedNames){
      const clean=name.trim();
      if(clean&&clean.length<=100&&!preNames.has(name)&&!seen.has(clean)&&changes.length<12){seen.add(clean);changes.push(`appeared: ${clean}`);}
    }
  }
  const point=Array.isArray(s.pointNorm)&&s.pointNorm.length===2?`pointer at ${Math.round(s.pointNorm[0]*100)}%,${Math.round(s.pointNorm[1]*100)}%`:'';
  return {stepId:s.stepId,seq:s.seq,event:s.event,target:s.target,process:s.window.process,windowTitle:typeof s.window.title==='string'?s.window.title.slice(0,300):'',key:s.key||null,modifiers:s.modifiers||[],activeTools:[...activeSet].slice(0,8),stateChanges:changes.slice(0,12),motionSummary:[describeMotion(s.motion),point].filter(Boolean).join('; ')};
}
export async function groupRoute(req:IncomingMessage,res:ServerResponse,db:Db|undefined,read:()=>Promise<unknown>,publish?:GroupPublisher):Promise<boolean> {
  const url=(req.url || '').split('?')[0]; if(!url.startsWith('/v1/')) return false;
  const send=(status:number,value:unknown)=>{res.statusCode=status;res.setHeader('content-type','application/json');res.end(JSON.stringify(value));};
  const streamEvent=(event:unknown)=>{if(!res.headersSent){res.setHeader('content-type','application/x-ndjson; charset=utf-8');res.setHeader('cache-control','no-cache, no-transform');res.setHeader('x-accel-buffering','no');res.flushHeaders();}res.write(JSON.stringify(event)+'\n');};
  let reservedPrompt:{memberId:string;questionId:string}|undefined;
  try {
    if(!db) throw new Error('503:Storage is not available yet.');
    const groups=db.collection('groups'), members=db.collection('members'), recordings=db.collection('recordings'), steps=db.collection('recordedSteps');
    if(req.method==='POST' && ['/v1/groups','/v1/join'].includes(url)) {
      rateLimit(req);
      const input=z.object({name:text,groupName:text.optional(),device:deviceSchema.optional(),code:z.string().trim().toUpperCase().regex(/^[A-Z0-9]{8}$/).optional(),promptLimit:promptLimitSchema.nullable().optional()}).parse(await read());
      const owner=url==='/v1/groups';
      const group=owner ? {groupId:randomUUID(),name:input.groupName || 'Lab Session',code:randomBytes(4).toString('hex').toUpperCase(),active:true,promptLimit:input.promptLimit??null,expiresAt:expires()} : await groups.findOne({code:input.code || '',active:true,expiresAt:{$gt:new Date()}});
      if(!group) throw new Error('404:Group code not found or already closed.');
      if(owner) await groups.insertOne(group);
      const token=randomBytes(32).toString('base64url');
      const sessionFields={name:input.name,tokenHash:hash(token),device:input.device||null,peerIp:req.socket.remoteAddress||null,joinedAt:Date.now()};
      const joinKey=!owner&&input.device?hash(group.groupId+':'+input.device.deviceId):undefined;
      const returning=joinKey?await members.findOneAndUpdate({joinKey},{$set:sessionFields,$unset:{leftAt:''}},{returnDocument:'after'}):null;
      const member=returning??{...sessionFields,memberId:randomUUID(),groupId:group.groupId,role:owner?'assistant':'student',
        ...(joinKey?{joinKey}:{}),promptsUsed:0,expiresAt:group.expiresAt};
      if(!returning){
        try{await members.insertOne(member);}catch(error){
          if(joinKey&&(error as {code?:number}).code===11000)throw new Error('409:This Lighthouse profile already joined this group.');
          throw error;
        }
      }
      const mqtt=!owner?issueMqtt(group.groupId,member.memberId,group.expiresAt):null;
      send(201,{token,memberId:member.memberId,role:member.role,group:{groupId:group.groupId,name:group.name,code:group.code,promptLimit:group.promptLimit??null},...(mqtt?{mqtt}:{})}); return true;
    }
    const bearer=req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
    const member=await members.findOne({tokenHash:hash(bearer),leftAt:{$exists:false},expiresAt:{$gt:new Date()}});
    if(!member) throw new Error('401:Invalid session. Please join again.');
    const group=await groups.findOne({groupId:member.groupId,active:true,expiresAt:{$gt:new Date()}});
    if(!group) throw new Error('410:Group has been closed or expired.');
    const owner=()=>{if(member.role!=='assistant') throw new Error('403:Only assistants can record.');};
    const emit=(topic:string,payload:unknown,retain=false)=>{if(publish&&topicId(group.groupId))publish(topic,payload,retain);};
    const emitState=async(override?:{askEnabled?:boolean;closed?:boolean;recording?:{recordingId:string;status:string;nextSeq?:number}|null})=>{
      if(!publish||!topicId(group.groupId))return;
      const closed=override?.closed===true;
      const rec=closed?null:override?.recording!==undefined?override.recording:await recordings.findOne({groupId:group.groupId,nextSeq:{$gt:0}},{sort:{createdAt:-1},projection:{_id:0,recordingId:1,status:1,nextSeq:1}});
      publish(`lab/${group.groupId}/state`,{askEnabled:closed?false:(override?.askEnabled??group.askEnabled!==false),closed,latestRecordingId:rec?.recordingId??null,recordingStatus:rec?.status??null,nextSeq:Number(rec?.nextSeq??0),at:Date.now()},true);
    };
    const promptUsage={used:member.promptsUsed??0,limit:member.promptLimitOverride??group.promptLimit??null};
    if(req.method==='GET' && url==='/v1/mqtt') {
      send(200,{mqtt:member.role==='student'?issueMqtt(group.groupId,member.memberId,group.expiresAt):null}); return true;
    }
    if(req.method==='GET' && url==='/v1/group') {
      send(200,{group:{groupId:group.groupId,name:group.name,code:group.code,askEnabled:group.askEnabled!==false,promptLimit:group.promptLimit??null,stuckMinutes:group.stuckMinutes??null},role:member.role,name:member.name,promptUsage,
        members:await members.find({groupId:group.groupId,leftAt:{$exists:false},expiresAt:{$gt:new Date()}},{projection:{_id:0,name:1,role:1,memberId:1,...(member.role==='assistant'?{device:1,peerIp:1,joinedAt:1,promptsUsed:1,promptLimitOverride:1,guideProgress:1}:{})}}).toArray(),
        recordings:await recordings.find({groupId:group.groupId},{projection:{_id:0}}).sort({createdAt:-1}).limit(50).toArray()}); return true;
    }
    if(req.method==='GET' && url==='/v1/activity') {owner();send(200,{questions:await db.collection('questions').find({groupId:group.groupId},{projection:{_id:0,groupId:0,expiresAt:0}}).sort({at:-1}).limit(200).toArray()});return true;}
    if(req.method==='GET' && url==='/v1/classroom') {
      owner();
      const wanted=new URL(req.url||'/','http://local').searchParams.get('recordingId');
      const recording=await recordings.findOne({groupId:group.groupId,...(wanted&&/^[0-9a-f-]{36}$/i.test(wanted)?{recordingId:wanted}:{nextSeq:{$gt:0}})},{sort:{createdAt:-1},projection:{_id:0,expiresAt:0,groupId:0}});
      const stepIds=recording?(await steps.find({recordingId:recording.recordingId,groupId:group.groupId},{projection:{_id:0,stepId:1}}).toArray()).map(row=>row.stepId):[];
      const [roster,acks,questions,announcements]=await Promise.all([
        members.find({groupId:group.groupId,role:'student',expiresAt:{$gt:new Date()}},{projection:{_id:0,memberId:1,name:1,device:1,peerIp:1,joinedAt:1,leftAt:1,promptsUsed:1,promptLimitOverride:1,guideProgress:1,helpRequestedAt:1,helpedAt:1,assistantComingAt:1,lastActiveAt:1,followAt:1}}).toArray(),
        stepIds.length?db.collection('guideAcks').find({groupId:group.groupId,stepId:{$in:stepIds}},{projection:{_id:0,memberId:1,stepId:1,at:1,resolved:1,interaction:1,blockedBy:1}}).sort({at:1}).limit(20000).toArray():[],
        db.collection('questions').find({groupId:group.groupId,refunded:{$ne:true}},{projection:{_id:0,memberId:1,name:1,stepId:1,contextStepId:1,activeProcess:1,question:1,answer:1,answerMode:1,source:1,at:1,answeredAt:1}}).sort({at:-1}).limit(500).toArray(),
        db.collection('announcements').find({groupId:group.groupId},{projection:{_id:0,announcementId:1,text:1,at:1}}).sort({at:-1}).limit(20).toArray(),
      ]);
      send(200,{now:Date.now(),group:{groupId:group.groupId,name:group.name,askEnabled:group.askEnabled!==false,promptLimit:group.promptLimit??null,stuckMinutes:group.stuckMinutes??null,explainedSteps:group.explainedSteps??{}},
        recording:recording??null,students:roster,acks,questions,announcements});
      return true;
    }
    if(req.method==='POST' && url==='/v1/classroom/announce') {
      owner();
      const input=z.object({text:z.string().trim().min(1).max(500)}).strict().parse(await read());
      const announcement={announcementId:randomUUID(),groupId:group.groupId,text:input.text,at:Date.now(),expiresAt:group.expiresAt};
      await db.collection('announcements').insertOne(announcement);
      emit(`lab/${group.groupId}/broadcast`,{kind:'announcement',announcement:{announcementId:announcement.announcementId,text:announcement.text,at:announcement.at}});
      send(201,{announcementId:announcement.announcementId,at:announcement.at});return true;
    }
    if(req.method==='POST' && url==='/v1/classroom/guide') {
      owner();
      const input=z.object({memberIds:z.array(z.string().uuid()).min(1).max(200),stepId:z.string().uuid()}).strict().parse(await read());
      const step=await steps.findOne({stepId:input.stepId,groupId:group.groupId},{projection:{_id:0,stepId:1,seq:1,recordingId:1}});
      if(!step)throw new Error('404:Step not found.');
      const targets=await members.find({groupId:group.groupId,role:'student',memberId:{$in:input.memberIds},leftAt:{$exists:false}},{projection:{_id:0,memberId:1}}).toArray();
      if(!targets.length)throw new Error('404:None of these students are in the group.');
      const at=Date.now();
      const nudges=targets.map(target=>({nudgeId:randomUUID(),groupId:group.groupId,memberId:target.memberId,kind:'guide',stepId:step.stepId,seq:step.seq,recordingId:step.recordingId,at,expiresAt:group.expiresAt}));
      await db.collection('nudges').insertMany(nudges);
      for(const n of nudges)if(topicId(n.memberId))emit(`lab/${group.groupId}/m/${n.memberId}`,{kind:'nudge',nudge:{nudgeId:n.nudgeId,kind:n.kind,stepId:n.stepId,seq:n.seq,recordingId:n.recordingId,at:n.at}});
      send(201,{sent:targets.length});return true;
    }
    const assistRoute=url.match(/^\/v1\/classroom\/students\/([0-9a-f-]{36})\/(helped|coming)$/i);
    if(req.method==='POST' && assistRoute) {
      owner();
      const at=Date.now();
      const update=assistRoute[2]==='helped'?{$set:{helpedAt:at},$unset:{helpRequestedAt:''}}:{$set:{assistantComingAt:at}};
      const result=await members.updateOne({groupId:group.groupId,memberId:assistRoute[1],role:'student'},update);
      if(!result.matchedCount)throw new Error('404:Student not found in this group.');
      if(assistRoute[2]==='coming'){
        const nudge={nudgeId:randomUUID(),groupId:group.groupId,memberId:assistRoute[1],kind:'coming',at,expiresAt:group.expiresAt};
        await db.collection('nudges').insertOne(nudge);
        emit(`lab/${group.groupId}/m/${assistRoute[1]}`,{kind:'nudge',nudge:{nudgeId:nudge.nudgeId,kind:'coming',at}});
      }else{
        emit(`lab/${group.groupId}/m/${assistRoute[1]}`,{kind:'helped',at});
      }
      send(200,{ok:true,at});return true;
    }
    if(req.method==='POST' && url==='/v1/classroom/explained') {
      owner();
      const input=z.object({stepId:z.string().uuid()}).strict().parse(await read());
      if(!await steps.findOne({stepId:input.stepId,groupId:group.groupId},{projection:{_id:1}}))throw new Error('404:Step not found.');
      const at=Date.now();
      await groups.updateOne({groupId:group.groupId},{$set:{[`explainedSteps.${input.stepId}`]:at}});
      send(200,{ok:true,at});return true;
    }
    if(req.method==='POST' && url==='/v1/follow') {
      // Students report which recorded steps they completed on their own. Only step ids and times are sent.
      if(member.role!=='student')throw new Error('403:Only students report progress.');
      const input=z.object({recordingId:z.string().uuid(),steps:z.array(z.object({stepId:z.string().uuid(),at:z.number().finite()}).strict()).max(50),activeAt:z.number().finite().nullable().optional(),clientNow:z.number().finite()}).strict().parse(await read());
      const now=Date.now(),skew=now-input.clientNow,clamp=(at:number)=>Math.min(now,Math.max(now-6*3600000,at+skew));
      const recording=await recordings.findOne({recordingId:input.recordingId,groupId:group.groupId},{projection:{_id:0,recordingId:1}});
      if(!recording)throw new Error('404:Recording not found in this group.');
      const known=input.steps.length?new Set((await steps.find({recordingId:input.recordingId,stepId:{$in:input.steps.map(s=>s.stepId)}},{projection:{_id:0,stepId:1}}).toArray()).map(s=>s.stepId)):new Set<string>();
      const rows=input.steps.filter(s=>known.has(s.stepId)).map(s=>({cmdId:randomUUID(),stepId:s.stepId,resolved:true,strategy:'follow',interaction:'followed',groupId:group.groupId,memberId:member.memberId,at:clamp(s.at),expiresAt:group.expiresAt}));
      if(rows.length)await db.collection('guideAcks').insertMany(rows);
      await members.updateOne({_id:member._id},{$set:{followAt:now,...(input.activeAt?{lastActiveAt:clamp(input.activeAt)}:{})}});
      send(200,{ok:true,saved:rows.length});return true;
    }
    if(req.method==='POST' && url==='/v1/help') {
      if(member.role!=='student')throw new Error('403:Only students can ask for help.');
      const input=z.object({cancel:z.boolean().default(false)}).strict().parse(await read());
      const at=Date.now();
      await members.updateOne({_id:member._id},input.cancel?{$unset:{helpRequestedAt:''}}:{$set:{helpRequestedAt:at}});
      send(200,{ok:true,requested:!input.cancel,at});return true;
    }
    if(req.method==='GET' && url==='/v1/inbox') {
      const since=Math.max(0,Number(new URL(req.url||'/','http://local').searchParams.get('since'))||0);
      const [announcements,nudges]=await Promise.all([
        db.collection('announcements').find({groupId:group.groupId,at:{$gt:since}},{projection:{_id:0,announcementId:1,text:1,at:1}}).sort({at:1}).limit(20).toArray(),
        member.role==='student'?db.collection('nudges').find({groupId:group.groupId,memberId:member.memberId,at:{$gt:since}},{projection:{_id:0,nudgeId:1,kind:1,stepId:1,seq:1,recordingId:1,at:1}}).sort({at:1}).limit(20).toArray():[],
      ]);
      send(200,{now:Date.now(),announcements,nudges,helpRequestedAt:member.helpRequestedAt??null,examLock:group.askEnabled===false});return true;
    }
    if(req.method==='POST' && url==='/v1/group/close') {owner();await groups.updateOne({groupId:group.groupId},{$set:{active:false}});await emitState({closed:true});send(200,{ok:true});return true;}
    if(req.method==='POST' && url==='/v1/group/settings') {owner();const input=groupSettingsSchema.parse(await read());await groups.updateOne({groupId:group.groupId},{$set:input});if(input.askEnabled!==undefined)await emitState({askEnabled:input.askEnabled});send(200,input);return true;}
    const studentLimitRoute=url.match(/^\/v1\/group\/students\/([0-9a-f-]+)\/prompt-limit$/i);
    if(req.method==='POST'&&studentLimitRoute){
      owner();
      const {promptLimit}=studentLimitSchema.parse(await read());
      const result=await members.updateOne({groupId:group.groupId,memberId:studentLimitRoute[1],role:'student',leftAt:{$exists:false}},
        promptLimit===null?{$unset:{promptLimitOverride:''}}:{$set:{promptLimitOverride:promptLimit}});
      if(!result.matchedCount)throw new Error('404:Student not found in this group.');
      send(200,{promptLimit});return true;
    }
    if(req.method==='POST' && url==='/v1/leave') {await members.updateOne({memberId:member.memberId},{$set:{leftAt:Date.now()},$unset:{guideProgress:''}});send(200,{ok:true});return true;}
    if(req.method==='POST' && url==='/v1/recordings') {
      owner();const input=z.object({name:text,process:text}).parse(await read());
      const recording={recordingId:randomUUID(),groupId:group.groupId,name:input.name,process:input.process,status:'recording',createdAt:Date.now(),expiresAt:group.expiresAt};
      await recordings.insertOne(recording);send(201,recording);return true;
    }
    const match=url.match(/^\/v1\/recordings\/([\w-]+)\/(steps(?:\/batch)?|stop)$/);
    if(match) {
      const recording=await recordings.findOne({recordingId:match[1],groupId:group.groupId});
      if(!recording) throw new Error('404:Recording not found in this group.');
      if(req.method==='POST' && match[2]==='stop') {owner();await recordings.updateOne({recordingId:match[1]},{$set:{status:'ready'}});await emitState();send(200,{ok:true});return true;}
      if(req.method==='POST' && (match[2]==='steps'||match[2]==='steps/batch')) {
        owner();
        const body=await read();
        const batch=match[2]==='steps/batch';
        const entries=(batch?batchUploadSchema.parse(body).steps:[recordingUploadSchema.parse(body)]).map(entry=>redactDeep(entry));
        const saved:{stepId:string;status:number}[]=[];
        const publishedSteps:any[]=[];
        const publishedEnrichments:{eventId:string;postState?:any;target?:any}[]=[];
        let latestSeq=Number(recording.nextSeq??0);
        for(const input of entries){
          if(!('window' in input)){
            const update:Record<string,unknown>={};
            if(input.postState){
              update['capture.postState']=input.postState;
              update['contract.context.postState']={...input.postState,urlPattern:null,expectedElements:[]};
            }
            if(input.target){
              // Clear coarse container automationId (e.g. __document__) when vision identifies an inner control.
              const cleanTarget={automationId:'',name:input.target.name,controlType:input.target.controlType};
              update.target=cleanTarget;
              update['contract.target.element.automationId']=null;
              update['contract.target.element.name']=cleanTarget.name;
              update['contract.target.element.role']=cleanTarget.controlType;
            }
            const applied=await steps.findOneAndUpdate({recordingId:match[1],eventId:input.eventId},{$set:update},{projection:{stepId:1}});
            if(!applied)throw new Error('409:Initial step not received yet.');
            publishedEnrichments.push({eventId:input.eventId,...(input.postState?{postState:input.postState}:{}),...(update.target?{target:update.target}:{})});
            saved.push({stepId:applied.stepId,status:200});continue;
          }
          if(recording.process!=='*' && input.window.process!==recording.process) throw new Error('400:Window does not match recording.');
          const existing=await steps.findOne({recordingId:match[1],eventId:input.eventId});
          if(existing){
            if(input.enrichment && input.capture?.postState){
              if(existing.event!==input.event || JSON.stringify(existing.target)!==JSON.stringify(input.target) || existing.timestamp!==input.timestamp)throw new Error('409:Step identity mismatch.');
              await steps.updateOne({stepId:existing.stepId},{$set:{'capture.postState':input.capture.postState,'contract.context.postState':{...input.capture.postState,urlPattern:null,expectedElements:[]}}});
              publishedEnrichments.push({eventId:input.eventId,postState:input.capture.postState});
            }
            saved.push({stepId:existing.stepId,status:200});continue;
          }
          if(recording.status!=='recording' || input.enrichment)throw new Error('409:Recording finished or initial step not received yet.');
          const next=await recordings.findOneAndUpdate({recordingId:match[1],status:'recording',$or:[{nextSeq:{$lt:2000}},{nextSeq:{$exists:false}}]},{$inc:{nextSeq:1}},{returnDocument:'after'});
          if(!next)throw new Error('409:Recording finished or 2000-step limit reached.');
          const step={...input,stepId:randomUUID(),recordingId:match[1],groupId:group.groupId,seq:next.nextSeq,typedText:null,typedTextSensitive:input.event==='type',expiresAt:group.expiresAt};
          const previous=await steps.findOne({recordingId:match[1],seq:next.nextSeq-1});
          const document={...step,contract:recordContract(step,member.memberId,previous?.stepId||null)};
          try{await steps.insertOne(document);if(previous)await steps.updateOne({stepId:previous.stepId},{$set:{'contract.nextStepId':step.stepId}});}catch(error){const duplicate=await steps.findOne({recordingId:match[1],eventId:input.eventId});if(duplicate){saved.push({stepId:duplicate.stepId,status:200});continue;}throw error;}
          latestSeq=Math.max(latestSeq,Number(next.nextSeq));
          publishedSteps.push(compactStep(document));
          saved.push({stepId:step.stepId,status:201});
        }
        if(group.askEnabled!==false){
          for(const s of publishedSteps)emit(`lab/${group.groupId}/steps`,{kind:'step',step:s});
          for(const e of publishedEnrichments)emit(`lab/${group.groupId}/steps`,{kind:'enrichment',recordingId:match[1],eventId:e.eventId,...(e.postState?{postState:compactState(e.postState)}:{}),...(e.target?{target:e.target}:{})});
        }
        if(publishedSteps.length)await emitState();
        if(batch)send(200,{steps:saved.map(({stepId})=>({stepId}))});
        else send(saved[0].status,{stepId:saved[0].stepId});
        return true;
      }
      if(req.method==='GET' && match[2]==='steps') {
        if(group.askEnabled===false&&member.role==='student')throw new Error('423:Exam Lock is on. Lighthouse is paused until your lab assistant turns it off.');
        const params=new URL(req.url||'/','http://local').searchParams;
        const compact=params.get('compact')==='1';
        const rawAfter=params.get('afterSeq');
        const afterSeq=rawAfter!==null&&/^\d+$/.test(rawAfter)?Number(rawAfter):0;
        const rows=await steps.find({recordingId:match[1],groupId:group.groupId,...(afterSeq>0?{seq:{$gt:afterSeq}}:{})},{projection:compact?{_id:0,contract:0}:{_id:0}}).sort({seq:1,timestamp:1}).toArray();
        send(200,{steps:compact?rows.map(compactStep):rows});
        return true;
      }
    }
    if(req.method==='POST' && url==='/v1/guide') {
      const input=z.object({history:z.array(z.object({role:z.enum(['user','assistant']),content:z.string().max(4000)}).strict()).max(8).default([]),currentStepId:z.string().uuid().optional(),stream:z.boolean().default(false),recordingId:z.string().uuid().optional(),question:z.string().max(1000).default(''),afterSeq:z.number().int().min(0).default(0),visibleNames:z.array(z.string().max(300)).max(200).default([]),visibleElements:z.array(z.object({automationId:z.string().max(300),role:z.string().max(80),name:z.string().max(300),enabled:z.boolean(),selected:z.boolean().nullable(),checkedValue:z.boolean().nullable(),expanded:z.boolean().nullable(),boundsNorm:z.tuple([z.number().min(0).max(1),z.number().min(0).max(1),z.number().min(0).max(1),z.number().min(0).max(1)]).nullable().optional()}).strict()).max(200).default([]),activeProcess:z.string().max(120).default('')}).parse(await read());
      // Exam Lock: during graded work Lighthouse gives students no answers and no guidance at all.
      if(group.askEnabled===false&&member.role==='student')throw new Error('423:Exam Lock is on. Lighthouse is paused until your lab assistant turns it off.');
      const questionId=input.question.trim()?randomUUID():undefined;
      const recording=await recordings.findOne({...(input.recordingId?{recordingId:input.recordingId}:{nextSeq:{$gt:0}}),groupId:group.groupId},{sort:{createdAt:-1}});
      if(!recording) throw new Error('404:No recording found in this group.');
      const all=await steps.find({recordingId:recording.recordingId,groupId:group.groupId},{projection:{_id:0}}).sort({seq:1,timestamp:1}).toArray();
      if(!all.length)throw new Error('409:No steps have been recorded yet.');
      if(questionId){
        if(process.env.LAB_AI_URL){
          const rateKey='ai:'+member.memberId,now=Date.now();
          const rate=attempts.get(rateKey)||{count:0,until:now+60000};
          if(rate.until<now){rate.count=0;rate.until=now+60000;}
          rate.count++;attempts.set(rateKey,rate);
          if(rate.count>12)throw new Error('429:Limit of 12 AI questions per minute reached. Please wait a moment.');
        }
        if(member.role==='student'){
          const usage=await members.findOneAndUpdate({
            _id:member._id,tokenHash:member.tokenHash,leftAt:{$exists:false},
            $expr:{$lt:[{$ifNull:['$promptsUsed',0]},{$ifNull:['$promptLimitOverride',group.promptLimit??Number.MAX_SAFE_INTEGER]}]},
          },{$inc:{promptsUsed:1}},{returnDocument:'after'});
          if(!usage)throw new Error('429:You have reached your prompt limit for this group. Ask your lab assistant to raise it.');
          reservedPrompt={memberId:member.memberId,questionId};
          promptUsage.used=usage.promptsUsed;
          promptUsage.limit=usage.promptLimitOverride??group.promptLimit??null;
        }
        const context=input.currentStepId?all.find(s=>s.stepId===input.currentStepId):undefined;
        await db.collection('questions').insertOne({questionId,groupId:group.groupId,memberId:member.memberId,name:member.name,device:member.device||null,peerIp:member.peerIp||null,question:input.question,contextStepId:context?.stepId??null,contextSeq:context?.seq??null,activeProcess:redactText(input.activeProcess).slice(0,120)||null,at:Date.now(),expiresAt:group.expiresAt});
      }
      const isLauncher=(p:string)=>/^(searchhost|searchapp|startmenuexperiencehost|shellexperiencehost|explorer)$/i.test(p||'');
      const activeProc=(input.activeProcess||'').toLowerCase();
      const remaining=all.filter(s=>s.seq>input.afterSeq);
      const inActive=activeProc&&!isLauncher(activeProc)?remaining.filter(s=>(s.window?.process||'').toLowerCase()===activeProc):[];
      const pool=input.afterSeq===0&&inActive.length?inActive:remaining;
      const leadingScrolls=input.afterSeq===0?pool.findIndex(s=>s.event!=='scroll'):-1;
      let selected: (typeof all)[number] | undefined = leadingScrolls>=3?pool[leadingScrolls]:pool[0];
      let explanation='',source='recording',answerMode='guide';
      if(input.question.trim() && process.env.LAB_AI_URL) {
        let response;
        try{response=await fetch(`${process.env.LAB_AI_URL}/guide${input.stream?'/stream':''}`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${process.env.LAB_AI_TOKEN || ''}`},body:JSON.stringify({question:input.question,history:input.history,currentStepId:input.currentStepId&&all.some(s=>s.stepId===input.currentStepId)?input.currentStepId:undefined,visibleNames:input.visibleNames.map(redactText),visibleElements:redactDeep(input.visibleElements),activeProcess:input.activeProcess,steps:all.map(summarizeStepForAI)}),signal:AbortSignal.timeout(60000)});}catch{throw new Error('503:Could not reach AI service. Please try again shortly.');}
        if(!response.ok)throw new Error('503:AI is currently unavailable. Try again or use Next step.');
        if(input.stream){
          let finished=false,selectionReceived=false;selected=undefined;
          for await(const event of readEvents(response)){
            if(event.type==='selection'){if(selectionReceived)throw new Error('503:Invalid AI selection.');selectionReceived=true;answerMode=typeof event.mode==='string'?event.mode:'guide';if(!['guide','explain','clarify'].includes(answerMode))throw new Error('503:Invalid answer mode.');selected=all.find(s=>s.stepId===event.stepId);if((event.stepId!=null&&!selected)||(answerMode==='guide'&&!selected))throw new Error('404:AI could not find a matching step in this recording.');}
            else if(event.type==='delta'){if(!selectionReceived||typeof event.text!=='string'||explanation.length+event.text.length>4000)throw new Error('503:Invalid AI stream.');explanation+=event.text;streamEvent({type:'delta',text:event.text});}
            else if(event.type==='done'){finished=true;}
            else if(event.type==='error')throw new Error('503:AI disconnected or could not find a matching step. Please try again.');
          }
          if(!finished||!selectionReceived||!explanation)throw new Error('503:AI response was interrupted. Please try again.');
        }else{
          const result=await response.json() as {stepId?:string;explanation?:string};
          selected=all.find(s=>s.stepId===result.stepId);if(!selected)throw new Error('404:AI could not find a matching step in this recording.');
          explanation=typeof result.explanation==='string'?result.explanation.slice(0,600):'';
        }
        source='ai';
      } else if(input.question.trim()) {
        const words=input.question.toLowerCase().split(/\W+/).filter(w=>w.length>2);
        const ranked=all.map(step=>({
          step,
          score:words.filter(word=>`${step.target.name} ${step.target.automationId} ${step.event}`.toLowerCase().includes(word)).length,
          active:activeProc!==''&&step.window?.process?.toLowerCase()===activeProc,
        })).sort((a,b)=>b.score-a.score||Number(b.active)-Number(a.active));
        if(!ranked[0]?.score)throw new Error('404:No matching step found. Try a button name or use Next step.');
        selected=ranked[0].step;
      }
      if(questionId)await db.collection('questions').updateOne({questionId,groupId:group.groupId},{$set:{answer:explanation||null,source,answerMode,stepId:selected?.stepId||null,answeredAt:Date.now()}});
      if(answerMode!=='guide'){const command={cmdId:randomUUID(),source,answerMode,explanation,total:all.length,promptUsage};if(input.stream){streamEvent({type:'result',command});res.end();}else send(200,command);return true;}
      if(!selected){send(200,{done:true});return true;}
      const verbs:Record<string,string>={click:'Click',doubleClick:'Double-click',rightClick:'Right-click',scroll:'Scroll',dragDrop:'Drag on',keypress:'Use shortcut on',type:'Type into'};
      const stepForClient=compactStep(selected);
      const command={cmdId:randomUUID(),source,explanation,mode:'guide',step:stepForClient,say:`${verbs[selected.event]} ${selected.target.name || selected.target.automationId || selected.target.controlType}${selected.event==='scroll' ? ' '+(selected.direction==='up'?'up':'down'):''}.`,total:all.length,promptUsage};if(input.stream){streamEvent({type:'result',command});res.end();}else send(200,command);return true;
    }
    if(req.method==='POST' && url==='/v1/ack') {
      const input=z.object({cmdId:z.string().uuid(),stepId:z.string().uuid(),resolved:z.boolean(),strategy:z.string().max(80).nullable(),interaction:z.enum(['target-clicked','gesture-completed']).optional(),outcome:z.enum(['observed','not-observed','unverifiable']).optional(),
        blockedBy:z.enum(['app','page','target','lost']).optional()}).parse(await read());
      const step=await steps.findOne({stepId:input.stepId,groupId:group.groupId},{projection:{seq:1,event:1,target:1,window:1,recordingId:1}});
      if(!step)throw new Error('404:Step not found.');
      const at=Date.now();
      await db.collection('guideAcks').insertOne({...input,groupId:group.groupId,memberId:member.memberId,expiresAt:group.expiresAt,at});
      if(member.role==='student'){
        const state=input.interaction?'completed':input.resolved?'waiting':'blocked';
        const continuation=Boolean(input.interaction)||input.blockedBy==='lost';
        await members.updateOne({_id:member._id,leftAt:{$exists:false},...(continuation?{'guideProgress.cmdId':input.cmdId}:{})},{$set:{guideProgress:{
          cmdId:input.cmdId,stepId:input.stepId,recordingId:step.recordingId,seq:step.seq,app:step.window?.process,event:step.event,
          target:step.target?.name||step.target?.automationId||step.target?.controlType,state,reason:input.blockedBy??null,at,
        }}});
      }
      send(200,{ok:true});return true;
    }
    if(req.method==='POST' && url==='/v1/vision/label-click') {
      if(member.role!=='assistant')throw new Error('403:Only the lab assistant can label recorded clicks.');
      const input=z.object({imageBase64:z.string().min(32).max(48000),process:z.string().max(120).default(''),windowTitle:z.string().max(300).default('')}).strict().parse(await read());
      if(!process.env.LAB_AI_URL){send(200,{label:'',controlType:'Button'});return true;}
      try{
        const response=await fetch(`${process.env.LAB_AI_URL}/vision/label-click`,{
          method:'POST',
          headers:{'content-type':'application/json',authorization:`Bearer ${process.env.LAB_AI_TOKEN || ''}`},
          body:JSON.stringify({imageBase64:input.imageBase64,process:input.process,windowTitle:redactText(input.windowTitle)}),
          signal:AbortSignal.timeout(6000),
        });
        if(!response.ok){console.warn(JSON.stringify({level:'warn',message:'vision_label_failed',status:response.status}));send(200,{label:'',controlType:'Button'});return true;}
        const data=await response.json() as any;
        send(200,{label:typeof data?.label==='string'?redactText(data.label).slice(0,80):'',controlType:typeof data?.controlType==='string'?data.controlType.slice(0,40):'Button'});
      }catch(error){
        console.warn(JSON.stringify({level:'warn',message:'vision_label_failed',error:error instanceof Error?error.message:String(error)}));
        send(200,{label:'',controlType:'Button'});
      }
      return true;
    }
    throw new Error('404:Endpoint not found.');
  } catch(error) {
    const message=error instanceof Error?error.message:'';const match=message.match(/^(\d{3}):(.*)$/);
    if(db&&reservedPrompt&&(!match||Number(match[1])>=500)){
      await Promise.allSettled([
        db.collection('members').updateOne({memberId:reservedPrompt.memberId,promptsUsed:{$gt:0}},{$inc:{promptsUsed:-1}}),
        db.collection('questions').updateOne({questionId:reservedPrompt.questionId},{$set:{refunded:true}}),
      ]);
    }
    if(res.headersSent){streamEvent({type:'error',message:match?match[2]:'Response interrupted. Please try again.'});res.end();return true;}
    send(match?Number(match[1]):400,{error:match?match[2]:'Invalid data. Check your input and try again.'});return true;
  }
}
