// Dakikalık tarama (pg_cron çağırır; x-sweep-token ile doğrulanır, anahtar app_secrets'ta).
//  1) Teslim süresi: Creem satın almasında e-posta gönderildiği hâlde 5 dakika içinde "posta kutusuna ulaştı"
//     bilgisi gelmediyse (ve sayı bu siparişte daha önce hiç ulaşmadıysa) önce Resend'e sorulur.
//     Ulaştıysa kaydedilir; ulaşmadıysa sayı "teslim edilemedi" sayılır. Ödemesi alındığı hâlde 5 dakikadır
//     gönderilemeyen (takılı kalmış) satın almalar da öyle.
//     Para kendiliğinden iade EDİLMEZ: satış yapılmış, teslim borcu doğmuştur; okur seçer. İade ve yenisi sayfasında
//     okura iki seçenek açılır: yenisinin gönderilmesi ya da para iadesi. Sonradan "ulaştı" bilgisi gelirse teslim tamamdır.
//     Bu süre okura şart olarak yazılmaz.
//  2) Okura bildirim: teslim edilemeyen her satın almada okura kısa, eksiz bir e-posta gider; iki seçeneği ve sayfayı söyler.
//  3) Başarısız iade: okurun seçtiği iade Creem'e iletilemezse 10 dakikada bir yeniden denenir. 3 gün boyunca olmazsa
//     "elle bakılmalı" diye bildirilir.
//  4) Satışı durdurma: son 10 satışın 10'u da teslim edilemediyse satış kendiliğinden durdurulur (app_flags.sales_paused).
//     Kendiliğinden açılmaz; arıza giderilince elle açılır.
//  5) Sana bildirim (app_flags.alert_email): her dakika, o dakikadaki olaylar tek e-postada.
//     Arıza varsa ve satış açıksa e-postada "Satışı durdur" düğmesi olur (sales fonksiyonu, app_secrets.sales_token).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const MAIL_FROM = Deno.env.get('MAIL_FROM') || 'Automatic Paper <editor@automaticpaper.com>';
const CONTACT = 'editor@automaticpaper.com';
const CREEM_API_KEY = Deno.env.get('CREEM_API_KEY') || '';
const CREEM_API = Deno.env.get('CREEM_API') || 'https://api.creem.io';
const SALES_URL = `${Deno.env.get('SUPABASE_URL')}/functions/v1/sales`;
const WAIT_MIN = 5;          // "ulaştı" bilgisinin beklendiği süre
const RETRY_MIN = 10;        // başarısız iadenin yeniden denenme aralığı
const GIVE_UP_DAYS = 3;      // bu süreden sonra iade elle yapılmak üzere bildirilir
const FAIL_STREAK = 10;      // peş peşe bu kadar satış teslim edilemezse satış durur
const ARRIVED = ['delivered', 'opened', 'clicked', 'complained'];
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

// Teslim edilemeyen satın almada okura giden e-posta (sayı adı ve tarih yok).
const NOTICE = {
  tr: {
    subject: 'Sayınız size ulaştırılamadı · Automatic Paper',
    lines: [
      'Merhaba,',
      "Automatic Paper'dan az önce yaptığınız satın alma için ödemeniz alındı, ancak sayıyı teknik bir sorun nedeniyle e-posta adresinize ulaştıramadık.",
      'İade ve yenisi sayfasında satın alırken kullandığınız e-posta adresini yazarak iki seçenekten birini seçebilirsiniz: sayının yeniden gönderilmesi ya da ödediğiniz tutarın tamamının iadesi. Seçim sizindir.',
      'https://automaticpaper.com/tr/refunds/#help',
      'Sorunuz olursa bu e-postayı yanıtlayabilirsiniz.',
      'Automatic Paper',
    ],
  },
  en: {
    subject: 'Your copy could not be delivered · Automatic Paper',
    lines: [
      'Hello,',
      'We received your payment for the purchase you just made from Automatic Paper, but because of a technical problem we could not deliver the issue to your email address.',
      'On the Refunds and new copies page, enter the email address you used when buying and choose one of two options: your copy sent again, or a refund of the full amount you paid. The choice is yours.',
      'https://automaticpaper.com/refunds/#help',
      'If you have any questions, you can reply to this email.',
      'Automatic Paper',
    ],
  },
};

async function flag(key: string) {
  const { data } = await db.from('app_flags').select('value').eq('key', key).maybeSingle();
  return String(data?.value || '');
}

async function secret(key: string) {
  const { data } = await db.from('app_secrets').select('value').eq('key', key).maybeSingle();
  return String(data?.value || '');
}

const token = () => secret('sweep_token');

async function sendMail(to: string, subject: string, lines: string[], replyTo?: string, link?: { label: string; url: string }) {
  const button = link
    ? `<p style="margin:22px 0 18px;"><a href="${esc(link.url)}" style="display:inline-block;background:#b00020;color:#ffffff;text-decoration:none;font-family:Arial,Helvetica,sans-serif;font-size:17px;font-weight:bold;padding:14px 26px;border-radius:6px;">${esc(link.label)}</a></p>`
    : '';
  const html = `<!doctype html><html><body style="margin:0;background:#ffffff;color:#111111;font-family:Georgia,'Times New Roman',serif;">
<div style="max-width:560px;margin:0 auto;padding:32px 24px;">${lines.map((l) => `<p style="font-size:16px;line-height:1.6;margin:0 0 14px;">${esc(l)}</p>`).join('')}${button}</div></body></html>`;
  const text = lines.join('\n\n') + (link ? `\n\n${link.label}: ${link.url}` : '');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ from: MAIL_FROM, to: [to], ...(replyTo ? { reply_to: replyTo } : {}), subject, text, html }),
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

// Okurun seçtiği ama Creem'e iletilemeyen iade yeniden denenir. Başarısızsa durum değişmez.
async function retryRefund(p: any) {
  const { data: lock } = await db.from('purchases').update({ status: 'refunding' }).eq('id', p.id).eq('status', p.status).select('id');
  if (!lock?.length) return false;
  const res = await fetch(`${CREEM_API}/v1/refunds`, {
    method: 'POST',
    headers: { 'x-api-key': CREEM_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ transaction_id: p.external_id }),
  }).catch(() => null);
  const body = res ? await res.json().catch(() => ({})) : {};
  const ok = !!res?.ok && ['succeeded', 'pending', 'requiresAction'].includes(body?.status);
  if (ok) await db.from('purchases').update({ status: 'refunded', refund_id: `${p.external_id}:${body.status}`, note: 'buyer refund (retried)' }).eq('id', p.id);
  else await db.from('purchases').update({
    status: p.status, refund_tries: (p.refund_tries || 0) + 1, refund_try_at: new Date().toISOString(),
    note: `REFUND FAILED creem ${res?.status || 'no answer'} ${body?.status || ''}`.slice(0, 300),
  }).eq('id', p.id);
  return ok;
}

async function timeouts() {
  const cut = ago(WAIT_MIN);
  const base = () => db.from('purchases').select('id, status, mail_id, mailed_at, paid_at, external_id, note, mail_attempts, mail_error, refund_tries, refund_try_at')
    .eq('source', 'creem').like('external_id', 'tran_%');
  // Gönderildi ama 5 dakikadır "ulaştı" bilgisi yok.
  const { data: sent } = await base().is('first_inbox_at', null).eq('status', 'delivered').is('inbox_status', null).lt('mailed_at', cut).limit(50);
  // Ödendi ama 5 dakikadır gönderilemedi (takılı kaldı).
  const { data: stuck } = await base().is('first_inbox_at', null).in('status', ['paid', 'mail_failed']).lt('mail_attempts', 5).lt('paid_at', cut).limit(200);
  // Okurun seçtiği iade Creem'e iletilemedi.
  const { data: failed } = await base().like('note', 'REFUND FAILED%').in('status', ['paid', 'delivered', 'mail_failed']).gt('paid_at', ago(GIVE_UP_DAYS * 1440)).limit(200);
  let undelivered = 0, arrived = 0, refunded = 0;
  for (const p of sent || []) {
    const ev = await lastEvent(p.mail_id);
    if (ARRIVED.includes(ev)) {
      await db.from('purchases').update({ inbox_status: 'delivered', inbox_at: new Date().toISOString() }).eq('id', p.id).eq('mail_id', p.mail_id);
      arrived++;
      continue;
    }
    const { data: upd } = await db.from('purchases')
      .update({ inbox_status: ev ? `timeout:${ev}`.slice(0, 40) : 'timeout', status: 'mail_failed', mail_attempts: 5, mail_error: `inbox: timeout${ev ? ` (resend: ${ev})` : ''}` })
      .eq('id', p.id).eq('status', 'delivered').eq('mail_id', p.mail_id).select('id');
    if (upd?.length) undelivered++;
  }
  for (const p of stuck || []) {
    const { data: upd } = await db.from('purchases')
      .update({ status: 'mail_failed', mail_attempts: 5, mail_error: p.mail_error || `not sent in ${WAIT_MIN} min` })
      .eq('id', p.id).eq('status', p.status).select('id');
    if (upd?.length) undelivered++;
  }
  for (const p of failed || []) {
    if (p.refund_try_at && new Date(p.refund_try_at).getTime() > Date.now() - RETRY_MIN * 60_000) continue;
    if (await retryRefund(p)) refunded++;
  }
  return { arrived, undelivered, refunded };
}

// Teslim edilemeyen satın almada okura bir kez e-posta gider (refund_notice_at: bildirimin gittiği an).
async function notices() {
  const { data: rows } = await db.from('purchases').select('id, email, lang')
    .eq('source', 'creem').eq('status', 'mail_failed').gte('mail_attempts', 5).is('first_inbox_at', null)
    .is('refund_notice_at', null).gt('paid_at', ago((GIVE_UP_DAYS + 1) * 1440)).limit(200);
  let sent = 0;
  for (const p of rows || []) {
    const { data: lock } = await db.from('purchases').update({ refund_notice_at: new Date().toISOString() }).eq('id', p.id).is('refund_notice_at', null).select('id');
    if (!lock?.length) continue;
    const t = NOTICE[p.lang === 'tr' ? 'tr' : 'en'];
    if (await sendMail(p.email, t.subject, t.lines, CONTACT)) sent++;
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

// Teslim edilemeyişin sebebi (mail_error'dan).
const whyTr = (err: string) => err.startsWith('inbox: timeout') ? 'E-posta gönderildi ama 5 dakika içinde "posta kutusuna ulaştı" bilgisi gelmedi.'
  : err.startsWith('inbox:') ? 'E-posta okurun adresinden geri döndü. Büyük ihtimalle adres yanlış yazılmış; arıza değil.'
  : err.startsWith('not sent') ? 'Ödeme alındı ama e-posta 5 dakika içinde gönderilemedi. Sorun bizim tarafta (arıza).'
  : `E-posta 5 denemede de gönderilemedi. Sorun bizim tarafta (arıza).${err ? ` Hata: ${err.slice(0, 160)}` : ''}`;
const isFault = (err: string) => !err.startsWith('inbox:');

async function alerts(paused: boolean) {
  const to = await flag('alert_email');
  if (!to) return { sent: false };
  const { data: rows } = await db.from('purchases').select('id, email, paid_at, status, note, mail_error, mail_attempts, alert_state')
    .eq('source', 'creem')
    .or('note.like."REFUND FAILED*",and(status.eq.refunded,alert_state.eq.refund_failed),and(status.eq.mail_failed,mail_attempts.gte.5)')
    .gt('paid_at', ago((GIVE_UP_DAYS + 7) * 1440)).order('id').limit(200);
  const items: { id: number; state: string; line: string }[] = [];
  let faults = 0;
  for (const p of rows || []) {
    const note = String(p.note || ''), err = String(p.mail_error || '');
    const old = new Date(p.paid_at).getTime() < Date.now() - GIVE_UP_DAYS * 86_400_000;
    const state = note.startsWith('REFUND FAILED') ? (old ? 'gave_up' : 'refund_failed')
      : p.status === 'refunded' ? 'refunded'
      : 'undelivered';
    if (state === p.alert_state) continue;
    const who = `Sipariş ${p.id} (${p.email})`;
    let line = '';
    if (state === 'undelivered') {
      line = `${who}: Sayı teslim edilemedi. Para iade edilmedi; okura e-posta gitti, iade sayfasında "yenisini gönder" ve "para iadesi" seçenekleri açık, seçim okurun. ${whyTr(err)}`;
      if (isFault(err)) faults++;
    } else if (state === 'refunded') {
      line = `${who}: Okurun seçtiği, bekleyen iade yapıldı.`;
    } else if (state === 'refund_failed') {
      line = `${who}: Okur para iadesini seçti, ama iade Creem'e iletilemedi (${note}). Sistem ${RETRY_MIN} dakikada bir yeniden deniyor, senin bir şey yapmana gerek yok.`;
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
  // Arıza var ve satış hâlâ açıksa: tek dokunuşla durdurma düğmesi.
  let link: { label: string; url: string } | undefined;
  if ((preNew || faults) && !paused && !prePaused && (await flag('sales_paused')) !== 'true') {
    const st = await secret('sales_token');
    if (st) {
      lines.push('Satış şu an açık. Durdurmak istersen aşağıdaki düğmeye dokun; okurlar satın al düğmesine bastığında ödeme sayfası açılmaz, para alınmaz.');
      link = { label: 'Satışı durdur', url: `${SALES_URL}?t=${st}` };
    }
  }
  const subject = paused || prePaused ? 'ACİL: Satış durduruldu, satışlar teslim edilemiyor'
    : preNew ? 'ACİL: Teslim sistemi arızalı (ödeme alınmadı)'
    : faults >= 2 ? `ACİL: Satışlar teslim edilemiyor (${faults} arıza)`
    : `Automatic Paper bildirimi (${items.length})`;
  if (!(await sendMail(to, subject, lines, undefined, link))) return { sent: false };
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

