// Dakikalık tarama (pg_cron çağırır; x-sweep-token ile doğrulanır, anahtar app_secrets'ta).
//  1) Teslim süresi: Creem satın almasında e-posta gönderildiği hâlde 5 dakika içinde "posta kutusuna ulaştı"
//     bilgisi gelmediyse (ve sayı bu siparişte daha önce hiç ulaşmadıysa) önce Resend'e sorulur.
//     Ulaştıysa kaydedilir; ulaşmadıysa ya da bilgi alınamadıysa ödemenin tamamı kendiliğinden iade edilir.
//     Ödemesi alındığı hâlde 5 dakikadır gönderilemeyen (takılı kalmış) satın almalar da iade edilir.
//     Bu süre okura şart olarak yazılmaz; okur yalnızca "sayı ulaşmazsa paranız iade edilir" kuralını görür.
//  2) İade bildirimi: kendiliğinden yapılan her iadede okura kısa, eksiz bir e-posta gider.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const MAIL_FROM = Deno.env.get('MAIL_FROM') || 'Automatic Paper <editor@automaticpaper.com>';
const CONTACT = 'editor@automaticpaper.com';
const CREEM_API_KEY = Deno.env.get('CREEM_API_KEY') || '';
const CREEM_API = Deno.env.get('CREEM_API') || 'https://api.creem.io';
const WAIT_MIN = 5;
const ARRIVED = ['delivered', 'opened', 'clicked', 'complained'];
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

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

async function token() {
  const { data } = await db.from('app_secrets').select('value').eq('key', 'sweep_token').maybeSingle();
  return String(data?.value || '');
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
  if (ok) await db.from('purchases').update({ status: 'refunded', refund_id: `${p.external_id}:${body.status}`, note: `auto refund: ${why}` }).eq('id', p.id);
  else await db.from('purchases').update({ status: 'mail_failed', mail_attempts: 5, note: `REFUND FAILED creem ${res?.status || ''} ${body?.status || ''}`.slice(0, 300) }).eq('id', p.id);
  return ok;
}

async function timeouts() {
  const cut = new Date(Date.now() - WAIT_MIN * 60_000).toISOString();
  const base = () => db.from('purchases').select('id, status, mail_id, mailed_at, paid_at, external_id, note, mail_attempts')
    .eq('source', 'creem').like('external_id', 'tran_%').is('first_inbox_at', null);
  // Gönderildi ama 5 dakikadır "ulaştı" bilgisi yok.
  const { data: sent } = await base().eq('status', 'delivered').is('inbox_status', null).lt('mailed_at', cut).limit(20);
  // Ödendi ama 5 dakikadır gönderilemedi (takılı kaldı). Önceki iade denemesi başarısız olduysa tekrar denenmez; elle bakılır.
  const { data: stuck } = await base().in('status', ['paid', 'mail_failed']).lt('paid_at', cut).limit(20);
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
    if (String(p.note || '').startsWith('REFUND FAILED')) continue;
    if (await refund(p, `not sent in ${WAIT_MIN} min`)) refunded++;
  }
  return { arrived, refunded };
}

async function notices() {
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  const { data: rows } = await db.from('purchases').select('id, email, lang')
    .eq('status', 'refunded').like('note', 'auto refund%').is('refund_notice_at', null).gt('paid_at', since).limit(20);
  let sent = 0;
  for (const p of rows || []) {
    const { data: lock } = await db.from('purchases').update({ refund_notice_at: new Date().toISOString() }).eq('id', p.id).is('refund_notice_at', null).select('id');
    if (!lock?.length) continue;
    const t = NOTICE[p.lang === 'tr' ? 'tr' : 'en'];
    const html = `<!doctype html><html lang="${p.lang === 'tr' ? 'tr' : 'en'}"><body style="margin:0;background:#ffffff;color:#111111;font-family:Georgia,'Times New Roman',serif;">
<div style="max-width:520px;margin:0 auto;padding:32px 24px;">${t.lines.map((l) => `<p style="font-size:16px;line-height:1.6;margin:0 0 16px;">${esc(l)}</p>`).join('')}</div></body></html>`;
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: [p.email], reply_to: CONTACT, subject: t.subject, text: t.lines.join('\n\n'), html }),
    }).catch(() => null);
    if (res?.ok) sent++;
    else await db.from('purchases').update({ refund_notice_at: null }).eq('id', p.id);
  }
  return { sent };
}

Deno.serve(async (req) => {
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  const want = await token();
  if (!want || req.headers.get('x-sweep-token') !== want) return json({ error: 'forbidden' }, 403);
  if (!CREEM_API_KEY || !RESEND_API_KEY) return json({ error: 'not configured' }, 503);
  const t = await timeouts();
  const n = await notices();
  return json({ ok: true, ...t, notices: n.sent });
});
