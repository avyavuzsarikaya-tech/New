// Posta bildirimi: Resend, gönderdiğimiz e-postanın okurun posta kutusuna ulaşıp ulaşmadığını buraya bildirir.
// Bildirimin içeriğine güvenilmez; e-postanın son durumu Resend'e ayrıca sorulur.
//  - Ulaştı (delivered)              → satın almaya "posta kutusuna sağlam ulaştı" ve tarihi yazılır. Teslim tamamdır.
//  - Ulaşamadı (bounced / failed)    → teslim olmamıştır; Creem ödemesi kendiliğinden iade edilir.
// Yalnızca o satın almanın en son gönderilen e-postası dikkate alınır (mail_id).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const CREEM_API_KEY = Deno.env.get('CREEM_API_KEY') || '';
const CREEM_API = Deno.env.get('CREEM_API') || 'https://api.creem.io';
const ARRIVED = ['delivered', 'opened', 'clicked', 'complained'];
const LOST = ['bounced', 'failed', 'canceled'];

async function refundCreem(id: number) {
  const { data: p } = await db.from('purchases').select('id, status, source, external_id').eq('id', id).single();
  if (!p || p.status !== 'mail_failed' || p.source !== 'creem' || !String(p.external_id || '').startsWith('tran_') || !CREEM_API_KEY) return;
  const { data: lock } = await db.from('purchases').update({ status: 'refunding' }).eq('id', id).eq('status', 'mail_failed').select('id');
  if (!lock?.length) return;
  const res = await fetch(`${CREEM_API}/v1/refunds`, {
    method: 'POST',
    headers: { 'x-api-key': CREEM_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ transaction_id: p.external_id }),
  }).catch(() => null);
  const body = res ? await res.json().catch(() => ({})) : {};
  const ok = !!res?.ok && ['succeeded', 'pending', 'requiresAction'].includes(body?.status);
  if (ok) await db.from('purchases').update({ status: 'refunded', refund_id: `${p.external_id}:${body.status}`, note: 'auto refund: mail did not reach inbox' }).eq('id', id);
  else await db.from('purchases').update({ status: 'mail_failed', note: `REFUND FAILED creem ${res?.status || ''} ${body?.status || ''}`.slice(0, 300) }).eq('id', id);
}

Deno.serve(async (req) => {
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  if (!RESEND_API_KEY) return json({ error: 'not configured' }, 503);

  const ev = await req.json().catch(() => null);
  const mailId = String(ev?.data?.email_id || '');
  if (!/^[A-Za-z0-9-]{8,80}$/.test(mailId)) return json({ ok: true, ignored: 'no email id' });

  const { data: p } = await db.from('purchases').select('id, status, mail_id, inbox_status').eq('mail_id', mailId).maybeSingle();
  if (!p) return json({ ok: true, ignored: 'not ours' });

  // Son durum Resend'den okunur.
  const res = await fetch(`https://api.resend.com/emails/${encodeURIComponent(mailId)}`, { headers: { authorization: `Bearer ${RESEND_API_KEY}` } }).catch(() => null);
  if (!res || !res.ok) return json({ error: 'lookup failed' }, 503); // Resend yeniden dener
  const e = await res.json().catch(() => null);
  const last = String(e?.last_event || '');

  if (ARRIVED.includes(last)) {
    if (p.inbox_status !== 'delivered') {
      await db.from('purchases').update({ inbox_status: 'delivered', inbox_at: new Date().toISOString() }).eq('id', p.id).eq('mail_id', mailId);
    }
    return json({ ok: true, inbox: 'delivered' });
  }
  if (LOST.includes(last)) {
    if (p.status === 'delivered' || p.status === 'paid') {
      await db.from('purchases').update({ inbox_status: 'bounced', status: 'mail_failed', mail_attempts: 5, mail_error: `inbox: ${last}` }).eq('id', p.id).eq('mail_id', mailId);
      await refundCreem(p.id);
    }
    return json({ ok: true, inbox: 'bounced' });
  }
  return json({ ok: true, inbox: last || 'unknown' });
});
