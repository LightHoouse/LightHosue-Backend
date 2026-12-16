import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
export function authorized(header: string | undefined, token: string | undefined) {
  if (!token || !header?.startsWith('Bearer ')) return false;
  return timingSafeEqual(createHash('sha256').update(header.slice(7)).digest(), createHash('sha256').update(token).digest());
}
export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, key === 'typedText' ? null : redact(child)]));
}
export function topicId(value: unknown): value is string { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
export function allowedMqttUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    const local = ['127.0.0.1', 'localhost'].includes(parsed.hostname);
    return parsed.protocol === 'mqtts:' || parsed.protocol === 'wss:' || (local && (parsed.protocol === 'mqtt:' || parsed.protocol === 'ws:')) ? parsed.toString() : null;
  } catch { return null; }
}
const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
// shortcut: HS256 JWT stays valid until exp (2h max) after /v1/leave; swap to EMQX HTTP auth or REST client kick for instant revocation, or EMQX built-in DB REST API on Serverless.
export function signMqttToken(groupId: string, memberId: string, secret: string, ttlSeconds = 7200) {
  if (!topicId(groupId) || !topicId(memberId) || secret.length < 32) throw new Error('invalid_mqtt_token_params');
  const topics = {
    steps: `lab/${groupId}/steps`,
    state: `lab/${groupId}/state`,
    broadcast: `lab/${groupId}/broadcast`,
    inbox: `lab/${groupId}/m/${memberId}`,
  };
  const clientId = `lh-m-${memberId}`;
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.floor(ttlSeconds));
  const payload = {
    sub: memberId,
    username: memberId,
    clientid: clientId,
    exp,
    acl: [
      ...Object.values(topics).map(topic => ({ permission: 'allow', action: 'subscribe', topic })),
      { permission: 'deny', action: 'all', topic: '#' },
    ],
  };
  const signingInput = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(payload)}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return { clientId, username: memberId, token: `${signingInput}.${signature}`, expiresAt: exp * 1000, topics };
}
