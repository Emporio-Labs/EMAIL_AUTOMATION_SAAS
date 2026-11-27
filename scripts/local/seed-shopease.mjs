// Creates the demo tenant ShopEase in a LOCAL SwayamMail lab, for the ChatPlug WhatsApp agent:
// tenant + verified sending domain shopease.lab.test + sender offers@shopease.lab.test +
// one scoped API key (the four agent scopes only). Safe to run again: it reuses what exists.
//
// Usage (API on :3100, env from the lab's api.env so SUPABASE_* point at local Supabase):
//   API_URL=http://localhost:3100 node scripts/local/seed-shopease.mjs
// Writes scripts/local/.lab/shopease.json (git-ignored). Refuses to run against a non-local host.
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';

const API = process.env.API_URL ?? 'http://localhost:3100';
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
for (const [name, url] of [['API_URL', API], ['SUPABASE_URL', process.env.SUPABASE_URL ?? '']]) {
  const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  if (!LOCAL.has(host)) {
    console.error(`REFUSING TO RUN: ${name} is not a local address`);
    process.exit(1);
  }
}

const OWNER = 'owner@shopease.lab.test';
const PASSWORD = 'lab-password-shopease'; // lab-only account on a local Supabase
const DOMAIN = 'shopease.lab.test';
const SENDER = `offers@${DOMAIN}`;
const SCOPES = ['contacts:read', 'contacts:verify', 'campaigns:read', 'emails:send_on_request'];
const OUT = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '.lab', 'shopease.json');

const admin = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });

async function call(p, { token, method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API}${p}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}
function must(step, r, ok = [200, 201, 202]) {
  if (!ok.includes(r.status)) {
    console.error(`${step} failed: ${r.status} ${r.text.slice(0, 200)}`);
    process.exit(1);
  }
  return r.json;
}

await admin.auth.admin.createUser({ email: OWNER, password: PASSWORD, email_confirm: true }); // ignore "already exists"
const token = must('login', await call('/v1/auth/login', { method: 'POST', body: { email: OWNER, password: PASSWORD } })).access_token;

let me = await call('/v1/auth/me', { token });
if (!me.json?.tenant?.id) {
  must('onboard', await call('/v1/auth/onboard', { token, method: 'POST', body: { tenantName: 'ShopEase' } }));
  me = await call('/v1/auth/me', { token });
}
const tenantId = me.json.tenant.id;
await admin.from('tenants').update({ plan: 'growth', rate_limit: 60, monthly_email_limit: 100000 }).eq('id', tenantId);

const domains = must('list domains', await call('/v1/domains', { token }));
let domain = (domains.domains ?? []).find((d) => d.domain === DOMAIN);
if (!domain) domain = must('add domain', await call('/v1/domains', { token, method: 'POST', body: { domain: DOMAIN } })).domain;
await call(`/v1/domains/${domain.id}/verify`, { token });
const addr = await call('/v1/sending-addresses', { token, method: 'POST', body: { address: SENDER } });
if (![200, 201, 409].includes(addr.status)) must('add sender', addr);

const saved = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
let apiKey = saved?.tenantId === tenantId ? saved.apiKey : null;
if (!apiKey) {
  apiKey = must('create key', await call('/v1/api-keys', { token, method: 'POST', body: { name: 'chatplug-agent (lab)', type: 'production', scopes: SCOPES } })).key;
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify({ tenantId, owner: OWNER, sender: SENDER, scopes: SCOPES, apiKey }, null, 2));
console.log(`ShopEase ready in SwayamMail: tenant ${tenantId}, sender ${SENDER}, scoped key saved to ${OUT}`);
