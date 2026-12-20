// Dakikalık tarama (pg_cron çağırır; x-sweep-token ile doğrulanır, anahtar app_secrets'ta).
//  1) Teslim süresi: Creem satın almasında e-posta gönderildiği hâlde 5 dakika içinde "posta kutusuna ulaştı"
//     bilgisi gelmediyse (ve sayı bu siparişte daha önce hiç ulaşmadıysa) önce Resend'e sorulur.
//     Ulaştıysa kaydedilir; ulaşmadıysa ya da bilgi alınamadıysa ödemenin tamamı kendiliğinden iade edilir.
//     Ödemesi alındığı hâlde 5 dakikadır gönderilemeyen (takılı kalmış) satın almalar da iade edilir.
//     Bu süre okura şart olarak yazılmaz; okur yalnızca "sayı ulaşmazsa paranız iade edilir" kuralını görür.
//  2) Başarısız iade: Creem'e ulaşılamazsa iade 10 dakikada bir yeniden denenir; Creem düzelince birikenlerin
//     hepsi kendiliğinden iade edilir. 3 gün boyunca olmazsa "elle bakılmalı" diye bildirilir.
//  3) İade bildirimi: kendiliğinden yapılan her iadede okura kısa, eksiz bir e-posta gider.
//  4) Satışı durdurma: son 10 satışın 10'u da teslim edilemediyse satış kendiliğinden durdurulur (app_flags.sales_paused).
//     Kendiliğinden açılmaz; arıza giderilince elle açılır.
//  5) Sana bildirim (app_flags.alert_email): her dakika, o dakikadaki olaylar tek e-postada.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const MAIL_FROM = Deno.env.get('MAIL_FROM') || 'Automatic Paper <editor@automaticpaper.com>';
const CONTACT = 'editor@automaticpaper.com';
const CREEM_API_KEY = Deno.env.get('CREEM_API_KEY') || '';
const CREEM_API = Deno.env.get('CREEM_API') || 'https://api.creem.io';
const WAIT_MIN = 5;          // "ulaştı" bilgisinin beklendiği süre
const RETRY_MIN = 10;        // başarısız iadenin yeniden denenme aralığı
const GIVE_UP_DAYS = 3;      // bu süreden sonra iade elle yapılmak üzere bildirilir
const FAIL_STREAK = 10;      // peş peşe bu kadar satış teslim edilemezse satış durur
const ARRIVED = ['delivered', 'opened', 'clicked', 'complained'];
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

const NOTICE = {
  tr: {
    subject: 'Ödemeniz iade edildi · Automatic Paper',
    lines: [
      'Merhaba,',
      "Automatic Paper'dan az önce yaptığınız satın alma için ödemeniz alındı, ancak sayıyı teknik bir sorun nedeniyle e-posta adresinize ulaştıramadık. Bu yüzden ödediğiniz tutarın tamamını iade ettik. Tutar, ödemede kullandığınız karta birkaç iş günü içinde yansır.",
      'Yeniden satın almak isterseniz: automaticpaper.com',
      'Sorunuz olursa bu e-postayı yanıtlayabilirsiniz.',
      'Automatic Paper',
    ],
  },
  en: {
    subject: 'Your payment has been refunded · Automatic Paper',
    lines: [
      'Hello,',
      'We received your payment for the purchase you just made from Automatic Paper, but because of a technical problem we could not deliver the issue to your email address. For this reason we have refunded the full amount you paid. The amount returns to the card you paid with within a few working days.',
      'If you would like to buy it again: automaticpaper.com',
      'If you have any questions, you can reply to this email.',
      'Automatic Paper',
    ],
  },
};

async function flag(key: string) {
  const { data } = await db.from('app_flags').select('value').eq('key', key).maybeSingle();
  return String(data?.value || '');
}

async function token() {
  const { data } = await db.from('app_secrets').select('value').eq('key', 'sweep_token').maybeSingle();
  return String(data?.value || '');
}

async function sendMail(to: string, subject: string, lines: string[], replyTo?: string) {
  const html = `<!doctype html><html><body style="margin:0;background:#ffffff;color:#111111;font-family:Georgia,'Times New Roman',serif;">
<div style="max-width:560px;margin:0 auto;padding:32px 24px;">${lines.map((l) => `<p style="font-size:16px;line-height:1.6;margin:0 0 14px;">${esc(l)}</p>`).join('')}</div></body></html>`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: MAIL_FROM, to: [to], ...(replyTo ? { reply_to: replyTo } : {}), subject, text: lines.join('\n\n'), html }),
  }).catch(() => null);
  return !!res?.ok;
}

// Resend'e e-postanın son durumunu sorar. Anahtar yetkisizse ya da cevap yoksa '' döner.
async function lastEvent(mailId: string) {
  if (!mailId || !RESEND_API_KEY) return '';
  const res = await fetch(`https://api.resend.com/emails/${encodeURIComponent(mailId)}`, { headers: { authorization: `Bearer ${RESEND_API_KEY}` } }).catch(() => null);
  const e = res && res.ok ? await res.json().catch(() => null) : null;
  return String(e?.last_event || '');
}

async function refund(p: any, why: string) {
  const { data: lock } = await db.from('purchases').update({ status: 'refunding' }).eq('id', p.id).eq('status', p.status).select('id');
  if (!lock?.length) return false;
  const res = await fetch(`${CREEM_API}/v1/refunds`, {
    method: 'POST',
    headers: { 'x-api-key': CREEM_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ transaction_id: p.external_id }),
  }).catch(() => null);
  const body = res ? await res.json().catch(() => ({})) : {};
  const ok = !!res?.ok && ['succeeded', 'pending', 'requiresAction'].includes(body?.status);
  // Önceki sebep korunur ki bildirimde ne olduğu görünsün.
  const prevWhy = String(p.note || '').startsWith('REFUND FAILED') ? String(p.why || '') : '';
  if (ok) await db.from('purchases').update({ status: 'refunded', refund_id: `${p.external_id}:${body.status}`, note: `auto refund: ${prevWhy || why}` }).eq('id', p.id);
  else await db.from('purchases').update({
    status: 'mail_failed', mail_attempts: 5, refund_tries: (p.refund_tries || 0) + 1, refund_try_at: new Date().toISOString(),
    note: `REFUND FAILED creem ${res?.status || 'no answer'} ${body?.status || ''}`.slice(0, 300),
  }).eq('id', p.id);
  return ok;
}

async function timeouts() {
  const cut = ago(WAIT_MIN);
  const base = () => db.from('purchases').select('id, status, mail_id, mailed_at, paid_at, external_id, note, mail_attempts, mail_error, refund_tries, refund_try_at')
    .eq('source', 'creem').like('external_id', 'tran_%').is('first_inbox_at', null);
  // Gönderildi ama 5 dakikadır "ulaştı" bilgisi yok.
  const { data: sent } = await base().eq('status', 'delivered').is('inbox_status', null).lt('mailed_at', cut).limit(50);
  // Ödendi ama 5 dakikadır gönderilemedi (takılı kaldı) ya da iadesi daha önce yapılamadı.
  const { data: stuck } = await base().in('status', ['paid', 'mail_failed']).lt('paid_at', cut).gt('paid_at', ago(GIVE_UP_DAYS * 1440)).limit(200);
  let refunded = 0, arrived = 0;
  for (const p of sent || []) {
    const ev = await lastEvent(p.mail_id);
    if (ARRIVED.includes(ev)) {
      await db.from('purchases').update({ inbox_status: 'delivered', inbox_at: new Date().toISOString() }).eq('id', p.id).eq('mail_id', p.mail_id);
      arrived++;
      continue;
    }
    await db.from('purchases').update({ inbox_status: ev ? `timeout:${ev}`.slice(0, 40) : 'timeout' }).eq('id', p.id).eq('status', 'delivered');
    if (await refund(p, `no inbox notice in ${WAIT_MIN} min${ev ? ` (resend: ${ev})` : ''}`)) refunded++;
  }
  for (const p of stuck || []) {
    const failedBefore = String(p.note || '').startsWith('REFUND FAILED');
    if (failedBefore && p.refund_try_at && new Date(p.refund_try_at).getTime() > Date.now() - RETRY_MIN * 60_000) continue;
    const why = p.mail_error ? (String(p.mail_error).startsWith('inbox:') ? 'mail did not reach inbox' : 'mail failed') : `not sent in ${WAIT_MIN} min`;
    if (await refund({ ...p, why }, why)) refunded++;
  }
  return { arrived, refunded };
}

async function notices() {
  const { data: rows } = await db.from('purchases').select('id, email, lang')
    .eq('status', 'refunded').like('note', 'auto refund%').is('refund_notice_at', null).gt('paid_at', ago((GIVE_UP_DAYS + 1) * 1440)).limit(200);
  let sent = 0;
  for (const p of rows || []) {
    const { data: lock } = await db.from('purchases').update({ refund_notice_at: new Date().toISOString() }).eq('id', p.id).is('refund_notice_at', null).select('id');
    if (!lock?.length) continue;
    const t = NOTICE[p.lang === 'tr' ? 'tr' : 'en'];
    if (await sendMail(p.email, t.subject, t.lines, CONTACT)) sent++;
    else await db.from('purchases').update({ refund_notice_at: null }).eq('id', p.id);
  }
  return { sent };
}

// Son 10 sonuçlanmış satışın hepsi teslim edilemediyse satışı durdurur.
async function streak() {
  if ((await flag('sales_paused')) === 'true') return { paused: false, streak: 0 };
  const { data } = await db.from('purchases').select('id, first_inbox_at')
    .eq('source', 'creem').like('external_id', 'tran_%')
    .or('first_inbox_at.not.is.null,status.in.(refunded,refunding),and(status.eq.mail_failed,mail_attempts.gte.5)')
    .order('paid_at', { ascending: false }).limit(FAIL_STREAK);
  const rows = data || [];
  if (rows.length < FAIL_STREAK || rows.some((r) => r.first_inbox_at)) return { paused: false, streak: rows.findIndex((r) => r.first_inbox_at) };
  await db.from('app_flags').upsert({ key: 'sales_paused', value: 'true', updated_at: new Date().toISOString() });
  return { paused: true, streak: rows.length };
}

const WHY_TR: Record<string, string> = {
  'mail failed': 'E-posta 5 denemede de gönderilemedi. Sorun bizim tarafta (arıza).',
  'mail did not reach inbox': 'E-posta okurun adresinden geri döndü. Büyük ihtimalle adres yanlış yazılmış; arıza değil.',
  'not sent': 'Ödeme alındı ama e-posta 5 dakika içinde gönderilemedi. Sorun bizim tarafta (arıza).',
  'no inbox notice': 'E-posta gönderildi ama 5 dakika içinde "posta kutusuna ulaştı" bilgisi gelmedi.',
};
const whyTr = (note: string) => {
  const k = Object.keys(WHY_TR).find((x) => note.includes(x));
  return k ? WHY_TR[k] : note;
};
const isFault = (note: string) => note.includes('mail failed') || note.includes('not sent');

async function alerts(paused: boolean) {
  const to = await flag('alert_email');
  if (!to) return { sent: false };
  const { data: rows } = await db.from('purchases').select('id, email, paid_at, status, note, mail_error, alert_state, refund_tries')
    .eq('source', 'creem')
    .or('and(status.eq.refunded,note.like."auto refund*"),and(status.eq.mail_failed,note.like."REFUND FAILED*")')
    .gt('paid_at', ago((GIVE_UP_DAYS + 7) * 1440)).order('id').limit(200);
  const items: { id: number; state: string; line: string }[] = [];
  let faults = 0;
  for (const p of rows || []) {
    const note = String(p.note || '');
    const old = new Date(p.paid_at).getTime() < Date.now() - GIVE_UP_DAYS * 86_400_000;
    const state = p.status === 'refunded' ? 'refunded' : old ? 'gave_up' : 'refund_failed';
    if (state === p.alert_state) continue;
    const who = `Sipariş ${p.id} (${p.email})`;
    let line = '';
    if (state === 'refunded') {
      line = `${who}: Para kendiliğinden iade edildi, okura e-posta gitti. ${whyTr(note)}${p.mail_error ? ` Hata: ${String(p.mail_error).slice(0, 160)}` : ''}`;
      if (p.alert_state === 'refund_failed') line = `${who}: Bekleyen iade yapıldı, okura e-posta gitti.`;
      if (isFault(note)) faults++;
    } else if (state === 'refund_failed') {
      line = `${who}: Sayı teslim edilemedi, ama iade Creem'e iletilemedi (${note}). Sistem ${RETRY_MIN} dakikada bir yeniden deniyor, senin bir şey yapmana gerek yok.`;
      faults++;
    } else {
      line = `${who}: ${GIVE_UP_DAYS} gündür iade yapılamıyor (${note}). ELLE BAKILMALI: Creem panelinden iade et.`;
    }
    items.push({ id: p.id, state, line });
  }
  // Satın alma öncesi ön kontrolde yakalanan arıza (okurdan para alınmadı).
  const pre = await flag('preflight_error');
  const preSeen = await flag('preflight_alerted');
  const preNew = pre && pre !== preSeen ? pre : '';
  const preFails = Number(await flag('preflight_fails')) || 0;
  const prePaused = preNew && preFails >= 10;
  if (!items.length && !paused && !preNew) return { sent: false };
  const lines: string[] = [];
  if (preNew) lines.push(`ÖN KONTROL ARIZASI: Bir okur satın al düğmesine bastığında teslim sistemi çalışmıyordu (${preNew}). Okur ödeme sayfasına gönderilmedi, parası alınmadı. Peş peşe başarısız kontrol: ${preFails}.${prePaused ? ' 10 kontrol üst üste başarısız olduğu için SATIŞ DURDURULDU; arıza giderilince yeniden açılmalı.' : ''}`);
  if (paused) lines.push(`SATIŞ DURDURULDU: Son ${FAIL_STREAK} satışın hiçbiri teslim edilemedi. Satın alma düğmesine basan okura "Satış kısa bir süre için durduruldu" yazıyor. Arıza giderilince satışı yeniden açmak gerekiyor; kendiliğinden açılmaz.`);
  lines.push(...items.map((i) => i.line));
  const subject = paused || prePaused ? 'ACİL: Satış durduruldu, satışlar teslim edilemiyor'
    : preNew ? 'ACİL: Teslim sistemi arızalı (ödeme alınmadı)'
    : faults >= 2 ? `ACİL: Satışlar teslim edilemiyor (${faults} arıza)`
    : `Automatic Paper bildirimi (${items.length})`;
  if (!(await sendMail(to, subject, lines))) return { sent: false };
  for (const i of items) await db.from('purchases').update({ alert_state: i.state }).eq('id', i.id);
  if (preNew) await db.from('app_flags').upsert({ key: 'preflight_alerted', value: preNew, updated_at: new Date().toISOString() });
  return { sent: true };
}

Deno.serve(async (req) => {
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  const want = await token();
  if (!want || req.headers.get('x-sweep-token') !== want) return json({ error: 'forbidden' }, 403);
  if (!CREEM_API_KEY || !RESEND_API_KEY) return json({ error: 'not configured' }, 503);
  const t = await timeouts();
  const n = await notices();
  const s = await streak();
  const a = await alerts(s.paused);
  return json({ ok: true, ...t, notices: n.sent, paused: s.paused, alerted: a.sent });
});
