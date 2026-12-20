// Sipariş yardımı: satın alma e-postasındaki bağlantıyla açılan sayfa buraya gelir.
// Okur e-postayla uğraşmaz; her şey sitede ve kendiliğinden olur.
//  - status : siparişin durumu ve hangi düğmelerin açık olduğu
//  - verify : okurun elindeki dosya, ona gönderdiğimiz dosyayla karşılaştırılır (dosya saklanmaz)
//  - resend : sayı aynı adrese yeniden gönderilir
//  - refund : para iadesi ödeme aracısına (Shopier ya da Creem) kendiliğinden bildirilir
//  - link   : e-postasını kaybeden okura sipariş bağlantısı yeniden gönderilir
//
// İade düğmesi şu durumlarda açılır:
//  - okurun dosyası denetlendi ve bozuk çıktı (gönderdiğimizle aynı değil, yarım inmiş de değil),
//  - sayı e-postayla teslim edilemedi,
//  - sayının kendi dosyasında kusur bulundu ve o sayı için iade açıldı (issues.refund_open).
// Dosya gönderdiğimizin birebir aynısıysa dosya sağlamdır; yarım inmişse e-postadaki ek sağlamdır, yeniden indirilir.
// Her iki durumda da okur isterse yenisini alabilir.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const db = createClient(SUPABASE_URL, SERVICE_KEY);
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const MAIL_FROM = Deno.env.get('MAIL_FROM') || 'Automatic Paper <editor@automaticpaper.com>';
const SHOPIER_TOKEN = Deno.env.get('SHOPIER_TOKEN') || '';
const CREEM_API_KEY = Deno.env.get('CREEM_API_KEY') || '';
const CREEM_API = Deno.env.get('CREEM_API') || 'https://api.creem.io';
const SITE = 'https://automaticpaper.com';
const ORIGINS = [SITE, 'https://www.automaticpaper.com'];
const MAX_FILE = 80 * 1024 * 1024;
const HEAD = 64 * 1024; // okurun dosyasının bizim sayımız olduğunu anlamak için baştaki bu kadar bayt aynı olmalı
const MAX_CHECKS = 20, MAX_RESENDS = 5;
const pad2 = (n: number) => String(n).padStart(2, '0');

function cors(req: Request) {
  const o = req.headers.get('origin') || '';
  return {
    'access-control-allow-origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'vary': 'origin',
  };
}

const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, '0')).join('');
const sha256 = async (bytes: Uint8Array) => hex(await crypto.subtle.digest('SHA-256', bytes));
const fileName = (issue: number, lang: string) => `issue-${pad2(issue)}-${lang}.epub`;
const maskEmail = (e: string) => {
  const [u, d] = e.split('@');
  return `${u.slice(0, Math.min(2, u.length))}${'*'.repeat(Math.max(3, u.length - 2))}@${d}`;
};
const validToken = (t: unknown) => typeof t === 'string' && /^[a-f0-9]{32,64}$/.test(t);

// Satılan dosyanın parmak izi; yoksa depodan okunup kaydedilir. Dosya değiştirilmişse yeniden hesaplanır.
async function fileInfo(name: string, withBytes = false) {
  const { data: objs } = await db.storage.from('epub').list('', { search: name });
  const obj = (objs || []).find((o) => o.name === name);
  if (!obj) return null;
  const updated = obj.updated_at || obj.created_at || null;
  const { data: row } = await db.from('issue_files').select('sha256, size, storage_updated_at').eq('name', name).maybeSingle();
  const fresh = row && updated && row.storage_updated_at && new Date(row.storage_updated_at).getTime() === new Date(updated).getTime();
  if (fresh && !withBytes) return { sha256: row!.sha256, size: Number(row!.size), bytes: null as Uint8Array | null };
  const { data: blob, error } = await db.storage.from('epub').download(name);
  if (error || !blob) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const sum = await sha256(bytes);
  if (!fresh) await db.from('issue_files').upsert({ name, sha256: sum, size: bytes.length, storage_updated_at: updated });
  return { sha256: sum, size: bytes.length, bytes };
}

async function loadPurchase(token: string) {
  const { data } = await db.from('purchases')
    .select('id, email, issue, lang, status, source, external_id, order_total, order_currency, sent_sha256, resend_count, check_count, check_result, paid_at, mailed_at, refund_id')
    .eq('token', token).maybeSingle();
  return data;
}

async function view(p: any) {
  const { data: issue } = await db.from('issues').select('title, refund_open').eq('number', p.issue).maybeSingle();
  const paidLike = ['paid', 'delivered', 'mail_failed'].includes(p.status);
  const refundReason = !paidLike ? null
    : p.check_result === 'damaged' ? 'damaged'
    : p.status === 'mail_failed' ? 'not_delivered'
    : issue?.refund_open ? 'issue_defect' : null;
  return {
    issue: p.issue,
    title: issue?.title || `Issue ${pad2(p.issue)}`,
    lang: p.lang,
    email: maskEmail(p.email),
    status: p.status,
    check: p.check_result || null,
    canCheck: paidLike && p.check_count < MAX_CHECKS,
    canResend: paidLike && p.resend_count < MAX_RESENDS,
    canRefund: !!refundReason,
    refundReason,
  };
}

async function callDeliver() {
  await fetch(`${SUPABASE_URL}/functions/v1/deliver`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SERVICE_KEY}`, apikey: SERVICE_KEY, 'content-type': 'application/json' },
    body: '{}',
  }).catch(() => null);
}

async function refundAtProvider(p: any): Promise<{ ok: boolean; id?: string; err?: string }> {
  if (!p.external_id) return { ok: false, err: 'no order id' };
  if (p.source === 'shopier') {
    if (!SHOPIER_TOKEN) return { ok: false, err: 'shopier not configured' };
    const amount = Number(p.order_total).toFixed(2);
    const res = await fetch('https://api.shopier.com/v1/refunds', {
      method: 'POST',
      headers: { authorization: `Bearer ${SHOPIER_TOKEN}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ orderId: p.external_id, amount, note: 'Refund requested by buyer' }),
    });
    const body = await res.json().catch(() => null);
    const r = body?.data ?? body;
    return res.ok ? { ok: true, id: String(r?.id || '') } : { ok: false, err: `shopier ${res.status}` };
  }
  if (p.source === 'creem') {
    // Creem'de external_id, ödemenin işlem numarasıdır (tran_...). Tutar Creem tarafından tam olarak iade edilir.
    if (!CREEM_API_KEY) return { ok: false, err: 'creem not configured' };
    const res = await fetch(`${CREEM_API}/v1/refunds`, {
      method: 'POST',
      headers: { 'x-api-key': CREEM_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ transaction_id: p.external_id }),
    });
    const body = await res.json().catch(() => null);
    const okStatus = ['succeeded', 'pending', 'requiresAction'].includes(body?.status);
    return res.ok && okStatus ? { ok: true, id: `${body?.transaction_id || p.external_id}:${body?.status}` } : { ok: false, err: `creem ${res.status} ${body?.status || ''}`.trim() };
  }
  return { ok: false, err: `unknown source ${p.source}` };
}

function bytesEqual(a: Uint8Array, b: Uint8Array, n: number) {
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}

const LINK_MAIL = {
  en: { subject: 'Your Automatic Paper order', intro: 'Here is the link to your order. On this page you can have your issue sent again, or check your file.', issue: 'Issue' },
  tr: { subject: 'Automatic Paper siparişiniz', intro: 'Siparişinizin bağlantısı aşağıdadır. Bu sayfada sayınızı yeniden gönderebilir ya da dosyanızı denetleyebilirsiniz.', issue: 'Sayı' },
};

Deno.serve(async (req) => {
  const h = cors(req);
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...h, 'content-type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);

  const url = new URL(req.url);

  // ---------- Dosya denetimi: gövde, okurun seçtiği dosyanın kendisidir ----------
  if (url.searchParams.get('action') === 'verify') {
    const token = url.searchParams.get('t');
    if (!validToken(token)) return json({ error: 'token' }, 400);
    const len = Number(req.headers.get('content-length') || 0);
    if (len > MAX_FILE) return json({ error: 'too big' }, 413);
    const p = await loadPurchase(token!);
    if (!p) return json({ error: 'not found' }, 404);
    if (!['paid', 'delivered', 'mail_failed'].includes(p.status)) return json(await view(p));
    if (p.check_count >= MAX_CHECKS) return json({ error: 'too many' }, 429);

    const up = new Uint8Array(await req.arrayBuffer());
    if (!up.length || up.length > MAX_FILE) return json({ error: 'empty' }, 400);
    const upSum = await sha256(up);
    const master = await fileInfo(fileName(p.issue, p.lang), true);
    if (!master?.bytes) return json({ error: 'file' }, 503);
    const sent = p.sent_sha256 || master.sha256;

    let result: 'intact' | 'incomplete' | 'damaged' | 'not_ours';
    if (upSum === sent || upSum === master.sha256) result = 'intact';
    else {
      const orig = master.bytes;
      // Yarım inmiş dosya: bizim dosyamızın başı, eksiksiz ama kısa. E-postadaki ek sağlamdır.
      if (up.length < orig.length && up.length >= 1024 && bytesEqual(up, orig, up.length)) result = 'incomplete';
      // Bozuk dosya: bizim sayımız (baştaki 64 KB aynı) ama içinde bozulma var.
      else if (up.length >= HEAD && orig.length >= HEAD && bytesEqual(up, orig, HEAD)) result = 'damaged';
      else result = 'not_ours';
    }
    // Bir kez bozuk bulunan dosyanın iade hakkı sonraki denemelerle kalkmaz.
    const keep = p.check_result === 'damaged' ? 'damaged' : result;
    await db.from('purchases').update({
      check_result: keep, checked_at: new Date().toISOString(), check_count: p.check_count + 1,
      note: `check ${result} ${upSum.slice(0, 16)} ${up.length}`.slice(0, 300),
    }).eq('id', p.id);
    const v = await view({ ...p, check_result: keep, check_count: p.check_count + 1 });
    return json({ ...v, result });
  }

  const b = await req.json().catch(() => null);
  const action = String(b?.action || '');

  // ---------- Bağlantıyı yeniden gönder: e-posta adresiyle ----------
  if (action === 'link') {
    const email = String(b?.email || '').trim().toLowerCase();
    const lang = b?.lang === 'tr' ? 'tr' : 'en';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) return json({ error: 'email' }, 400);
    // Adreste sipariş olup olmadığı söylenmez; varsa bağlantı o adrese gider.
    const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const { data: rows } = await db.from('purchases').select('id, issue, token, link_mailed_at')
      .eq('email', email).in('status', ['paid', 'delivered', 'mail_failed', 'refunding', 'refunded'])
      .order('id', { ascending: false }).limit(10);
    const due = (rows || []).filter((r) => !r.link_mailed_at || r.link_mailed_at < since);
    if (due.length && RESEND_API_KEY) {
      const t = LINK_MAIL[lang];
      const base = lang === 'tr' ? `${SITE}/tr/order/` : `${SITE}/order/`;
      const lines = due.map((r) => `${t.issue} ${pad2(r.issue)}: ${base}?t=${r.token}`);
      const res = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { authorization: `Bearer ${RESEND_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: MAIL_FROM, to: [email], subject: t.subject, text: [t.intro, '', ...lines, '', 'Automatic Paper'].join('\n') }),
      }).catch(() => null);
      if (res?.ok) await db.from('purchases').update({ link_mailed_at: new Date().toISOString() }).in('id', due.map((r) => r.id));
    }
    return json({ ok: true });
  }

  const token = b?.t;
  if (!validToken(token)) return json({ error: 'token' }, 400);
  let p = await loadPurchase(token);
  if (!p) return json({ error: 'not found' }, 404);

  if (action === 'status') return json(await view(p));

  // ---------- Yenisini gönder ----------
  if (action === 'resend') {
    const v = await view(p);
    if (!v.canResend) return json({ ...v, error: 'not allowed' }, 409);
    const { data: upd } = await db.from('purchases')
      .update({ status: 'paid', mail_attempts: 0, mail_error: null, resend_count: p.resend_count + 1 })
      .eq('id', p.id).eq('status', p.status).select('id');
    if (!upd?.length) return json({ ...v, error: 'busy' }, 409);
    for (let i = 0; i < 3; i++) {
      await callDeliver();
      p = await loadPurchase(token);
      if (p?.status === 'delivered') break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    const after = await view(p);
    return json({ ...after, sent: p?.status === 'delivered' });
  }

  // ---------- Para iadesi ----------
  if (action === 'refund') {
    const v = await view(p);
    if (!v.canRefund) return json({ ...v, error: 'not allowed' }, 409);
    const prev = p.status;
    const { data: lock } = await db.from('purchases').update({ status: 'refunding' })
      .eq('id', p.id).eq('status', prev).select('id');
    if (!lock?.length) return json({ ...v, error: 'busy' }, 409);
    const r = await refundAtProvider(p).catch((e) => ({ ok: false, err: String(e?.message || e) } as { ok: boolean; err?: string; id?: string }));
    if (r.ok) {
      await db.from('purchases').update({ status: 'refunded', refund_id: r.id || null, note: `buyer refund: ${v.refundReason}` }).eq('id', p.id);
    } else {
      await db.from('purchases').update({ status: prev, note: `REFUND FAILED ${r.err || ''}`.slice(0, 300) }).eq('id', p.id);
    }
    const after = await view(await loadPurchase(token));
    return json({ ...after, refunded: r.ok });
  }

  return json({ error: 'action' }, 400);
});
