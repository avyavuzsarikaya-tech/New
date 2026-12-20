// Creem ödeme bildirimi.
// checkout.completed:
//  1) İmzayı doğrular (creem-signature: ham gövdenin HMAC-SHA256'sı, hex; anahtar CREEM_WEBHOOK_SECRET).
//  2) Ödeme oturumunu Creem'den kendisi okur; karar bildirime değil o kayda göre verilir.
//  3) Oturumu bekleyen satın almayla eşleştirir, ürünü ve ödemeyi denetler, "ödendi" yapar.
//  4) Creem'e hemen cevap verir (Creem 15 saniye bekler), sayıyı arkada e-postayla gönderir.
//  5) E-posta beş denemede de gönderilemezse parayı kendiliğinden iade eder.
// refund.created: Creem panelinden yapılan iadeyi de kayda işler.
import { createClient } from 'jsr:@supabase/supabase-js@2';

declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void };

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const db = createClient(SUPABASE_URL, SERVICE_KEY);
const KEY = Deno.env.get('CREEM_API_KEY') || '';
const SECRET = Deno.env.get('CREEM_WEBHOOK_SECRET') || '';
const API = Deno.env.get('CREEM_API') || 'https://api.creem.io';
const MAX_ATTEMPTS = 5;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function creem(method: string, path: string, body?: unknown) {
  const res = await fetch(API + path, {
    method,
    headers: { 'x-api-key': KEY, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function signatureValid(raw: string, header: string) {
  if (!SECRET || !header) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(SECRET), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  const hex = Array.from(mac).map((x) => x.toString(16).padStart(2, '0')).join('');
  return same(hex, header.trim().toLowerCase());
}

const idOf = (v: any) => (v && typeof v === 'object' ? String(v.id || '') : String(v || ''));

// Teslim: e-posta gidene ya da deneme hakkı bitene kadar. Gidemezse para iade edilir.
async function fulfil(id: number) {
  for (let i = 0; i < MAX_ATTEMPTS; i++) {
    const { data: cur } = await db.from('purchases').select('status, mail_attempts').eq('id', id).single();
    if (!cur || (cur.status !== 'paid' && cur.status !== 'mail_failed') || cur.mail_attempts >= MAX_ATTEMPTS) break;
    if (i > 0) await sleep(4000);
    await fetch(`${SUPABASE_URL}/functions/v1/deliver`, {
      method: 'POST',
      headers: { authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY, 'content-type': 'application/json' },
      body: '{}',
    }).catch(() => null);
  }
  const { data: fin } = await db.from('purchases').select('id, status, mail_attempts, external_id').eq('id', id).single();
  if (fin?.status === 'mail_failed' && fin.mail_attempts >= MAX_ATTEMPTS && fin.external_id?.startsWith('tran_')) {
    const { data: lock } = await db.from('purchases').update({ status: 'refunding' }).eq('id', id).eq('status', 'mail_failed').select('id');
    if (!lock?.length) return;
    const r = await creem('POST', '/v1/refunds', { transaction_id: fin.external_id });
    const okStatus = ['succeeded', 'pending', 'requiresAction'].includes(r.data?.status);
    if (r.ok && okStatus) await db.from('purchases').update({ status: 'refunded', refund_id: `${fin.external_id}:${r.data?.status}`, note: 'auto refund: mail failed' }).eq('id', id);
    else await db.from('purchases').update({ status: 'mail_failed', note: `REFUND FAILED creem ${r.status} ${r.data?.status || ''}`.slice(0, 300) }).eq('id', id);
  }
}

Deno.serve(async (req) => {
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  if (!KEY || !SECRET) return json({ error: 'not configured' }, 503);

  const raw = await req.text();
  if (!(await signatureValid(raw, req.headers.get('creem-signature') || ''))) return json({ error: 'invalid signature' }, 401);

  let ev: any = null;
  try { ev = JSON.parse(raw); } catch { return json({ error: 'invalid body' }, 400); }
  const type = String(ev?.eventType || '');
  const obj = ev?.object || {};

  // ---------- Panelden yapılan iade ----------
  if (type === 'refund.created') {
    const tx = idOf(obj.transaction);
    if (!tx) return json({ ok: true, ignored: 'no transaction' });
    await db.from('purchases').update({ status: 'refunded', refund_id: `${idOf(obj)}:${obj.status || ''}`, note: `refund.created ${obj.reason || ''}`.slice(0, 300) })
      .eq('external_id', tx).neq('status', 'refunded');
    return json({ ok: true });
  }

  if (type !== 'checkout.completed') return json({ ok: true, ignored: type });

  const chId = idOf(obj);
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(chId)) return json({ error: 'invalid body' }, 400);

  // Oturum Creem'den okunur; bildirimdeki bilgiye güvenilmez.
  const got = await creem('GET', `/v1/checkouts?checkout_id=${encodeURIComponent(chId)}`);
  const co = got.data;
  if (!got.ok || !co || idOf(co) !== chId) return json({ error: 'checkout lookup failed' }, 503); // Creem yeniden dener

  let { data: p } = await db.from('purchases').select('id, issue, status, external_id, product_id, email').eq('checkout_id', chId).maybeSingle();
  if (!p && /^\d+$/.test(String(co.request_id || ''))) {
    ({ data: p } = await db.from('purchases').select('id, issue, status, external_id, product_id, email').eq('id', Number(co.request_id)).eq('source', 'creem').maybeSingle());
  }
  if (!p) return json({ ok: true, ignored: 'not ours' });

  const order = co.order && typeof co.order === 'object' ? co.order : null;
  const tx = idOf(order?.transaction);

  if (p.status === 'pending') {
    let why = '';
    if (co.status !== 'completed') why = `checkout ${co.status}`;
    else if (!order || order.status !== 'paid') why = `order ${order?.status || 'missing'}`;
    else if (!tx) why = 'no transaction';
    else if (p.product_id && idOf(co.product) !== p.product_id) why = `product ${idOf(co.product)}`;
    else if (Number(co.units ?? 1) !== 1) why = `units ${co.units}`;
    if (why) {
      await db.from('purchases').update({ note: `checkout ${chId}: ${why}`.slice(0, 300) }).eq('id', p.id);
      return json({ ok: true, held: why });
    }
    const paid = Number(order.amount_paid ?? order.amount);
    const buyerEmail = String(co.customer?.email || '').toLowerCase();
    const { data: upd } = await db.from('purchases')
      .update({
        status: 'paid', paid_at: new Date().toISOString(), checkout_id: chId, external_id: tx,
        order_total: Number.isFinite(paid) ? paid / 100 : null, order_currency: order.currency || null,
        note: buyerEmail && buyerEmail !== p.email ? `creem email ${buyerEmail}`.slice(0, 300) : null,
      })
      .eq('id', p.id).eq('status', 'pending').select('id');
    if (!upd?.length) return json({ ok: true, duplicate: true });
  } else if (p.external_id && tx && p.external_id !== tx) {
    return json({ ok: true, ignored: 'other order' });
  } else if (!['paid', 'mail_failed'].includes(p.status)) {
    return json({ ok: true, status: p.status }); // zaten teslim edildi ya da iade edildi
  }

  EdgeRuntime.waitUntil(fulfil(p.id).catch((e) => console.error('fulfil', e)));
  return json({ ok: true });
});
