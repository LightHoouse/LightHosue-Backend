import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { allowedMqttUrl, authorized, redact, signMqttToken, topicId } from './safety.js';
test('API fails closed and accepts only the configured bearer', () => {
 assert.equal(authorized(undefined, undefined), false);
 assert.equal(authorized('Bearer secret', 'secret'), true);
 assert.equal(authorized('Bearer wrong', 'secret'), false);
});
test('redaction removes typed contents while preserving sensitive marker', () => {
 assert.deepEqual(redact({event:{typedText:'private',typedTextSensitive:true}}), {event:{typedText:null,typedTextSensitive:true}});
});
test('MQTT topic wildcard and path injection rejected', () => {
 for(const value of ['+','#','../other','one/two','',{}]) assert.equal(topicId(value), false);
 assert.equal(topicId('student-1'), true);
});
test('MQTT URL allowlist and HS256 JWT ACL claims enforce scope', () => {
 assert.equal(allowedMqttUrl('mqtt://broker.example.com:1883'), null);
 assert.equal(allowedMqttUrl('mqtt://127.0.0.1:1883'), 'mqtt://127.0.0.1:1883');
 assert.equal(allowedMqttUrl('mqtts://broker.example.com:8883'), 'mqtts://broker.example.com:8883');
 const secret = 's'.repeat(32);
 assert.throws(() => signMqttToken('g1', 'm1', 'too-short'));
 assert.throws(() => signMqttToken('g1/#', 'm1', secret));
 const grant = signMqttToken('group-1', 'member-1', secret, 120);
 const [h, p, sig] = grant.token.split('.');
 assert.equal(createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url'), sig);
 const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
 assert.equal(payload.username, 'member-1');
 assert.equal(payload.clientid, 'lh-m-member-1');
 assert.ok(payload.acl.every((r: any) => r.permission === 'deny' || r.action === 'subscribe'));
 assert.deepEqual(payload.acl.at(-1), { permission: 'deny', action: 'all', topic: '#' });
 assert.ok(payload.acl.some((r: any) => r.topic === 'lab/group-1/m/member-1'));
 assert.ok(!payload.acl.some((r: any) => r.topic.includes('other')));
});
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
test('HTTP rejects unauthenticated writes and reports missing storage and AI', async () => {
 const reservation=createServer(); reservation.listen(0,'127.0.0.1'); await once(reservation,'listening');
 const address=reservation.address(); assert.ok(address && typeof address !== "string"); const port=address.port; await new Promise(resolve=>reservation.close(resolve));
 const child=spawn(process.execPath,['dist/index.js'],{env:{...process.env,PORT:String(port),API_TOKEN:'integration-token',NODE_ENV:'test',MONGODB_URI:'',MQTT_URL:'',LAB_AI_URL:''},stdio:['ignore','pipe','pipe']});
 try {
  await Promise.race([once(child.stdout,'data'),new Promise((_,reject)=>setTimeout(()=>reject(new Error('startup timeout')),5000).unref())]);
  const base=`http://127.0.0.1:${port}`;
  assert.equal((await fetch(`${base}/health`)).status,200);
  assert.equal((await fetch(`${base}/steps`,{method:'POST',body:'{}'})).status,401);
  const headers={authorization:'Bearer integration-token','content-type':'application/json'};
  assert.equal((await fetch(`${base}/steps`,{method:'POST',headers,body:JSON.stringify({stepId:'s',sessionId:'session',seq:0})})).status,503);
  assert.equal((await fetch(`${base}/answer`,{method:'POST',headers,body:'{}'})).status,503);
 } finally {child.kill();await once(child,'exit');}
});

