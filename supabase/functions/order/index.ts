// İade ve yenisi: İade koşulları sayfasındaki bölüm buraya gelir.
// Okur satın alırken kullandığı e-posta adresini yazar; kod ya da bağlantı istenmez.
// Dosyanın bozuk geldiğini düşünen okur, kendisine gelen dosyayı ekler (yalnızca parmak izi gelir, dosya gelmez).
//  - lookup : o adresle yapılmış satın almalar ve her birinde hangi seçeneklerin açık olduğu
//  - resend : sayı aynı adrese yeniden gönderilir (sayı her zaman o adrese gider, başka adrese gitmez)
//  - check  : okur kendisine gelen dosyayı seçer; parmak izi (SHA-256) okurun cihazında çıkarılır, dosya buraya gelmez.
//             Gelen iz, o satın almada gönderilen dosyaların izleriyle (sent_files) karşılaştırılır.
//             Tutarsa dosya sağlam ulaşmıştır; tutmazsa dosya bozuk sayılır ve okura iki seçenek açılır.
//  - download : okur dosyaları buradan hemen indirebilir (10 dakikalık bağlantılar): sayı posta kutusuna ulaşamadıysa
//             (indirince teslim tamamlanır ve para iadesi seçeneği kapanır; okur bunu onaylayarak indirir) ya da sayı teslim edilmişse.
//  - refund : para iadesi ödeme aracısına (Creem ya da Shopier) kendiliğinden bildirilir; para ödeyen karta döner
//
// Karar okurun elindeki dosyaya değil, bizim kayıtlarımıza ve e-posta sağlayıcısının bildirimine göre verilir:
//  - E-posta imzalı gider; okurun posta kutusuna ulaşınca sağlayıcı "delivered" bildirir (mail-events, ya da burada Resend'e sorulur).
//  - Sayı posta kutusuna ulaşamadıysa (geri döndü ya da gidemedi) → okur seçer: yenisi ya da para iadesi.
//  - Sayının asıl dosyasında kusur bulunduysa      → okur seçer: yenisi ya da para iadesi (issues.refund_open).
//  - Okurun eklediği dosyanın izi gönderdiğimizle tutmadıysa → okur seçer: yenisi ya da para iadesi (check_result = 'damaged').
//  - Sayı posta kutusuna sağlam ulaştıysa          → teslim tamamdır, para iadesi yok; okur isterse sayı yeniden gönderilir.
// Her satın almada bir kez iade yapılır.
// Aynı e-posta adresiyle üç ayrı satın almada bozuk dosya bildirilirse bu adresle yeni satın alma yapılamaz (blocked_emails);
// o satın almadaki ve öncekilerdeki haklar sürer. Engel konunca sana bildirim gider (app_flags.alert_email).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const db = createClient(SUPABASE_URL, SERVICE_KEY);
const SHOPIER_TOKEN = Deno.env.get('SHOPIER_TOKEN') || '';
const CREEM_API_KEY = Deno.env.get('CREEM_API_KEY') || '';
const CREEM_API = Deno.env.get('CREEM_API') || 'https://api.creem.io';
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const SITE = 'https://automaticpaper.com';
const ORIGINS = [SITE, 'https://www.automaticpaper.com'];
const MAX_RESENDS = 5;
const RESEND_GAP_MS = 2 * 60 * 1000; // aynı siparişe iki gönderim arasında en az bu kadar süre
const pad2 = (n: number) => String(n).padStart(2, '0');
const validEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 254;
const SHOWN = ['paid', 'delivered', 'mail_failed', 'refunding', 'refunded'];
const COLS = 'id, created_at, email, issue, lang, status, source, external_id, order_total, mail_attempts, resend_count, mailed_at, paid_at, mail_id, inbox_status, inbox_at, first_inbox_at, note, sent_sha256, sent_files, check_count, check_result, check_sha256, first_download_at, download_count';
const MAX_DOWNLOADS = 10; // bir satın almada en çok bu kadar indirme bağlantısı verilir
const LINK_SECONDS = 600;
const MAIL_FROM = Deno.env.get('MAIL_FROM') || 'Automatic Paper <editor@automaticpaper.com>';
const CLAIMS_TO_BLOCK = 3; // bu kadar ayrı satın almada bozuk dosya bildirilince adres engellenir
const MAX_CHECKS = 20; // bir satın almada en çok bu kadar dosya karşılaştırılır
const isSha = (x: string) => /^[0-9a-f]{64}$/.test(x);
const ARRIVED = ['delivered', 'opened', 'clicked', 'complained'];
const LOST = ['bounced', 'failed', 'canceled'];

// Posta kutusuna ulaşma bilgisi henüz gelmediyse Resend'e sorulur ve kaydedilir.
async function refreshInbox(p: any) {
  // Süre dolduğu için "ulaşmadı" sayılmış satın alma: sonradan ulaştıysa teslim tamamdır.
  if (p.status === 'mail_failed' && String(p.inbox_status || '').startsWith('timeout') && p.mail_id && RESEND_API_KEY) {
    const r = await fetch(`https://api.resend.com/emails/${encodeURIComponent(p.mail_id)}`, { headers: { authorization: `Bearer ${RESEND_API_KEY}` } }).catch(() => null);
    const m = r && r.ok ? await r.json().catch(() => null) : null;
    if (!ARRIVED.includes(String(m?.last_event || ''))) return p;
    const at = new Date().toISOString();
    const { data: upd } = await db.from('purchases').update({ status: 'delivered', inbox_status: 'delivered', inbox_at: at, mail_error: null })
      .eq('id', p.id).eq('mail_id', p.mail_id).eq('status', 'mail_failed').select('id');
    return upd?.length ? { ...p, status: 'delivered', inbox_status: 'delivered', inbox_at: at, mail_error: null } : p;
  }
  if (p.status !== 'delivered' || p.inbox_status || !p.mail_id || !RESEND_API_KEY) return p;
  const res = await fetch(`https://api.resend.com/emails/${encodeURIComponent(p.mail_id)}`, { headers: { authorization: `Bearer ${RESEND_API_KEY}` } }).catch(() => null);
  const e = res && res.ok ? await res.json().catch(() => null) : null;
  const ev = String(e?.last_event || '');
  if (ARRIVED.includes(ev)) {
    const at = new Date().toISOString();
    await db.from('purchases').update({ inbox_status: 'delivered', inbox_at: at }).eq('id', p.id).eq('mail_id', p.mail_id);
    return { ...p, inbox_status: 'delivered', inbox_at: at };
  }
  if (LOST.includes(ev) && p.first_inbox_at) {
    // Daha önce ulaşmış bir siparişin yenisi ulaşmadı: teslim yine tamamdır.
    await db.from('purchases').update({ inbox_status: 'bounced', mail_error: `inbox: ${ev}` }).eq('id', p.id).eq('mail_id', p.mail_id);
    return { ...p, inbox_status: 'bounced' };
  }
  if (LOST.includes(ev)) {
    await db.from('purchases').update({ inbox_status: 'bounced', status: 'mail_failed', mail_attempts: 5, mail_error: `inbox: ${ev}` }).eq('id', p.id).eq('mail_id', p.mail_id);
    return { ...p, inbox_status: 'bounced', status: 'mail_failed', mail_attempts: 5 };
  }
  return p;
}

function cors(req: Request) {
  const o = req.headers.get('origin') || '';
  return {
    'access-control-allow-origin': ORIGINS.includes(o) ? o : ORIGINS[0],
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'vary': 'origin',
  };
}

async function view(p0: any, titles: Map<number, { title: string; refund_open: boolean }>) {
  const p = await refreshInbox(p0).catch(() => p0);
  const issue = titles.get(p.issue);
  const paidLike = ['paid', 'delivered', 'mail_failed'].includes(p.status);
  const sending = p.status === 'paid' || (p.status === 'mail_failed' && p.mail_attempts < 5);
  const notDelivered = p.status === 'mail_failed' && p.mail_attempts >= 5 && !p.first_download_at;
  const downloaded = p.status === 'mail_failed' && p.mail_attempts >= 5 && !!p.first_download_at;
  const reason = !paidLike ? null : notDelivered ? 'not_delivered' : issue?.refund_open ? 'issue_defect'
    : p.check_result === 'damaged' ? 'file_damaged' : null;
  const state = p.status === 'refunded' ? (String(p.note || '').startsWith('auto refund') ? 'auto_refunded' : 'refunded')
    : p.status === 'refunding' ? 'refunding'
    : reason ? reason
    : downloaded ? 'downloaded'
    : sending ? 'sending'
    : p.inbox_status === 'delivered' ? 'arrived'
    : p.mail_id ? 'sent'
    : 'sound';
  return {
    id: p.id,
    issue: p.issue,
    title: issue?.title || `Issue ${pad2(p.issue)}`,
    lang: p.lang,
    date: p.paid_at || p.created_at,
    state,
    inboxAt: p.inbox_at || null,
    canResend: paidLike && !sending && p.resend_count < MAX_RESENDS,
    canRefund: !!reason,
    // Hemen indir: sayı posta kutusuna ulaşamadıysa (indirince iade kapanır), daha önce buradan indirildiyse,
    // ya da sayı teslim edilmişse (dosyası elinde olmayan ya da açamayan okur için; iade zaten yok).
    // Bozuk dosya bildiren okur da indirebilir; indirmek yenisini seçmek sayılır (iade kapanır, okur onaylayarak indirir).
    canDownload: (notDelivered || downloaded || (p.status === 'delivered' && (!reason || reason === 'file_damaged'))) && (p.download_count || 0) < MAX_DOWNLOADS,
    // Dosya karşılaştırması: sayı gönderilmiş ve teslim edilmişse, henüz bir seçenek açılmamışsa.
    canCheck: p.status === 'delivered' && !reason && Array.isArray(p.sent_files) && p.sent_files.length > 0 && (p.check_count || 0) < MAX_CHECKS,
    // Gönderdiğimiz dosyaların parmak izleri (EPUB ve MP3'ler).
    files: Array.isArray(p.sent_files) ? p.sent_files.filter((f: any) => f?.sha256).map((f: any) => ({ file: String(f.file), sha256: String(f.sha256) })) : [],
  };
}

async function titlesFor(rows: any[]) {
  const nums = [...new Set(rows.map((r) => r.issue))];
  const { data } = nums.length ? await db.from('issues').select('number, title, refund_open').in('number', nums) : { data: [] };
  return new Map((data || []).map((i: any) => [i.number, { title: i.title, refund_open: !!i.refund_open }]));
}

// Bozuk dosya bildirimi kaydedilir; aynı adresle üç ayrı satın almada bildirilmişse adres engellenir ve sana haber verilir.
async function recordClaim(p: any, sum: string) {
  await db.from('file_claims').upsert({ email: p.email, purchase_id: p.id, sha256: sum }, { onConflict: 'purchase_id', ignoreDuplicates: true });
  const { count } = await db.from('file_claims').select('id', { count: 'exact', head: true }).eq('email', p.email);
  if ((count || 0) < CLAIMS_TO_BLOCK) return;
  const { data: added } = await db.from('blocked_emails')
    .upsert({ email: p.email, reason: `${count} file claims` }, { onConflict: 'email', ignoreDuplicates: true }).select('email');
  if (!added?.length || !RESEND_API_KEY) return;
  const { data: to } = await db.from('app_flags').select('value').eq('key', 'alert_email').maybeSingle();
  if (!to?.value) return;
  const text = `${p.email} adresiyle ${count} ayrı satın almada bozuk dosya bildirildi. Bu adresle yeni satın alma artık yapılamıyor.\n\nSon bildirim: satın alma ${p.id}, Sayı ${pad2(p.issue)}.\n\nEngeli kaldırmak istersen Claude'a söylemen yeterli.`;
  await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: MAIL_FROM, to: [to.value], subject: 'Automatic Paper: bir adres engellendi', text }),
  }).catch(() => null);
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
  if (p.source === 'creem') {
    // Creem'de external_id ödemenin işlem numarasıdır (tran_...). Tutarın tamamı iade edilir.
    if (!CREEM_API_KEY) return { ok: false, err: 'creem not configured' };
    const res = await fetch(`${CREEM_API}/v1/refunds`, {
      method: 'POST',
      headers: { 'x-api-key': CREEM_API_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ transaction_id: p.external_id }),
    });
    const body = await res.json().catch(() => null);
    const okStatus = ['succeeded', 'pending', 'requiresAction'].includes(body?.status);
    return res.ok && okStatus ? { ok: true, id: `${p.external_id}:${body?.status}` } : { ok: false, err: `creem ${res.status} ${body?.status || ''}`.trim() };
  }
  if (p.source === 'shopier') {
    if (!SHOPIER_TOKEN) return { ok: false, err: 'shopier not configured' };
    const res = await fetch('https://api.shopier.com/v1/refunds', {
      method: 'POST',
      headers: { authorization: `Bearer ${SHOPIER_TOKEN}`, accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({ orderId: p.external_id, amount: Number(p.order_total).toFixed(2), note: 'Refund requested by buyer' }),
    });
    const body = await res.json().catch(() => null);
    const r = body?.data ?? body;
    return res.ok ? { ok: true, id: String(r?.id || '') } : { ok: false, err: `shopier ${res.status}` };
  }
  return { ok: false, err: `unknown source ${p.source}` };
}

Deno.serve(async (req) => {
  const h = cors(req);
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...h, 'content-type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);

  const b = await req.json().catch(() => null);
  const action = String(b?.action || '');
  const email = String(b?.email || '').trim().toLowerCase();
  if (!validEmail(email)) return json({ error: 'email' }, 400);

  // ---------- Satın almaları listele ----------
  if (action === 'lookup') {
    const { data: rows, error } = await db.from('purchases').select(COLS)
      .eq('email', email).in('status', SHOWN).order('id', { ascending: false }).limit(20);
    if (error) return json({ error: 'db' }, 500);
    const titles = await titlesFor(rows || []);
    return json({ orders: await Promise.all((rows || []).map((r) => view(r, titles))) });
  }

  // Seçilen satın alma, yazılan adresle yapılmış olmalı.
  const id = Number(b?.id);
  if (!Number.isInteger(id) || id < 1) return json({ error: 'id' }, 400);
  const load = async () => (await db.from('purchases').select(COLS).eq('id', id).eq('email', email).maybeSingle()).data;
  let p = await load();
  if (!p || !SHOWN.includes(p.status)) return json({ error: 'not found' }, 404);
  const one = async (row: any) => view(row, await titlesFor([row]));

  // ---------- Yenisini gönder ----------
  if (action === 'resend') {
    const v = await one(p);
    p = (await load()) || p; // durum, posta bilgisiyle güncellenmiş olabilir
    if (!v.canResend) return json({ order: v, error: 'not allowed' }, 409);
    if (p.mailed_at && Date.now() - new Date(p.mailed_at).getTime() < RESEND_GAP_MS) return json({ order: v, error: 'wait' }, 429);
    const { data: upd } = await db.from('purchases')
      .update({ status: 'paid', mail_attempts: 0, mail_error: null, inbox_status: null, inbox_at: null, check_result: null, resend_count: p.resend_count + 1 })
      .eq('id', p.id).eq('status', p.status).select('id');
    if (!upd?.length) return json({ order: v, error: 'busy' }, 409);
    for (let i = 0; i < 3; i++) {
      await callDeliver();
      p = await load();
      if (p?.status === 'delivered') break;
      await new Promise((r) => setTimeout(r, 3000));
    }
    return json({ order: await one(p), sent: p?.status === 'delivered' });
  }

  // ---------- Dosya karşılaştırması ----------
  if (action === 'check') {
    const sum = String(b?.sha256 || '').trim().toLowerCase();
    if (!isSha(sum)) return json({ error: 'sha256' }, 400);
    const v = await one(p);
    p = (await load()) || p;
    if (!v.canCheck) return json({ order: v, error: 'not allowed' }, 409);
    const hit = (p.sent_files || []).find((f: any) => String(f?.sha256 || '').toLowerCase() === sum);
    const result = hit ? 'intact' : 'damaged';
    const { data: upd } = await db.from('purchases')
      .update({ check_count: (p.check_count || 0) + 1, check_result: result, check_sha256: sum, checked_at: new Date().toISOString() })
      .eq('id', p.id).eq('status', 'delivered').select('id');
    if (!upd?.length) return json({ order: v, error: 'busy' }, 409);
    if (!hit) await recordClaim(p, sum).catch(() => null);
    return json({ order: await one(await load()), match: !!hit, file: hit ? String(hit.file) : null, yours: sum, ours: hit ? String(hit.sha256) : null });
  }

  // ---------- Hemen indir ----------
  if (action === 'download') {
    const v = await one(p);
    p = (await load()) || p;
    if (!v.canDownload) return json({ order: v, error: 'not allowed' }, 409);
    // Gönderimdeki gibi: alıcının dilindeki dosya; yoksa eldeki dosya.
    const { data: files } = await db.storage.from('epub').list('', { search: `issue-${pad2(p.issue)}-` });
    const langs = (files || []).map((f) => f.name.replace(/^issue-\d+-|\.epub$/g, ''));
    const want = p.lang === 'tr' ? 'tr' : 'en';
    const main = langs.includes(want) ? want : langs[0];
    if (!main) return json({ order: v, error: 'no file' }, 503);
    const links: { file: string; url: string }[] = [];
    const epubName = `Automatic-Paper-${pad2(p.issue)}-${main}.epub`;
    const { data: e } = await db.storage.from('epub').createSignedUrl(`issue-${pad2(p.issue)}-${main}.epub`, LINK_SECONDS, { download: epubName });
    if (!e?.signedUrl) return json({ order: v, error: 'link' }, 503);
    links.push({ file: epubName, url: e.signedUrl });
    const folder = `issue-${pad2(p.issue)}-${main}`;
    const { data: tracks } = await db.storage.from('audio').list(folder, { sortBy: { column: 'name', order: 'asc' } });
    for (const t of (tracks || []).filter((f) => /\.mp3$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name))) {
      const { data: a } = await db.storage.from('audio').createSignedUrl(`${folder}/${t.name}`, LINK_SECONDS, { download: t.name });
      if (!a?.signedUrl) return json({ order: v, error: 'link' }, 503);
      links.push({ file: t.name, url: a.signedUrl });
    }
    await db.from('purchases').update({
      first_download_at: p.first_download_at || new Date().toISOString(), download_count: (p.download_count || 0) + 1,
      ...(p.check_result === 'damaged' ? { check_result: null } : {}), // bozuk dosyada indirmek yenisini seçmektir
    }).eq('id', p.id);
    return json({ order: await one(await load()), links });
  }

  // ---------- Para iadesi ----------
  if (action === 'refund') {
    const v = await one(p);
    p = (await load()) || p; // durum, posta bilgisiyle güncellenmiş olabilir
    if (!v.canRefund) return json({ order: v, error: 'not allowed' }, 409);
    const prev = p.status;
    const { data: lock } = await db.from('purchases').update({ status: 'refunding' }).eq('id', p.id).eq('status', prev).select('id');
    if (!lock?.length) return json({ order: v, error: 'busy' }, 409);
    const r = await refundAtProvider(p).catch((e) => ({ ok: false, err: String(e?.message || e) } as { ok: boolean; err?: string; id?: string }));
    if (r.ok) await db.from('purchases').update({ status: 'refunded', refund_id: r.id || null, note: `buyer refund: ${v.state}` }).eq('id', p.id);
    else await db.from('purchases').update({ status: prev, note: `REFUND FAILED ${r.err || ''}`.slice(0, 300) }).eq('id', p.id);
    return json({ order: await one(await load()), refunded: r.ok });
  }

  return json({ error: 'action' }, 400);
});
