// Posta bildirimi: Resend, gönderdiğimiz e-postanın okurun posta kutusuna ulaşıp ulaşmadığını buraya bildirir.
// Bildirim, Resend'in imzasıyla (RESEND_WEBHOOK_SECRET) doğrulanır; imzası tutmayan bildirim yok sayılır.
//  - Ulaştı (delivered)              → satın almaya "posta kutusuna sağlam ulaştı" ve tarihi yazılır. Teslim tamamdır.
//  - Ulaşamadı (bounced / failed)    → teslim olmamıştır. Para kendiliğinden iade edilmez: okura iade sayfasında
//    iki seçenek açılır (yenisi ya da para iadesi), okura e-postayla da haber verilir (sweep).
//    (Sayı bu siparişte daha önce ulaşmışsa yalnızca yenisinin ulaşmadığı kaydedilir.)
//  - "Ulaşmadı" sayıldıktan sonra (5 dakikalık süre doldu) ulaştı bilgisi gelirse teslim tamamdır; okur henüz seçim
//    yapmadıysa satın alma "teslim edildi" durumuna döner.
// Yalnızca o satın almanın en son gönderilen e-postası dikkate alınır (mail_id).
import { createClient } from 'jsr:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const SECRET = Deno.env.get('RESEND_WEBHOOK_SECRET') || '';
const ARRIVED = ['email.delivered', 'email.opened', 'email.clicked', 'email.complained'];
const LOST = ['email.bounced', 'email.failed'];

// Resend bildirimleri Svix biçiminde imzalanır: imza = HMAC-SHA256(gizli anahtar, "id.zaman.gövde"), base64.
async function signatureValid(req: Request, raw: string) {
  const id = req.headers.get('svix-id') || '', ts = req.headers.get('svix-timestamp') || '', sigs = req.headers.get('svix-signature') || '';
  if (!id || !ts || !sigs || !SECRET) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 600) return false;
  const keyBytes = Uint8Array.from(atob(SECRET.replace(/^whsec_/, '')), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}.${ts}.${raw}`)));
  const want = btoa(String.fromCharCode(...mac));
  return sigs.split(' ').some((s) => s.split(',')[1] === want);
}

Deno.serve(async (req) => {
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  if (!SECRET) return json({ error: 'not configured' }, 503);

  const raw = await req.text();
  if (!(await signatureValid(req, raw))) return json({ error: 'invalid signature' }, 401);
  let ev: any = null;
  try { ev = JSON.parse(raw); } catch { return json({ error: 'invalid body' }, 400); }
  const mailId = String(ev?.data?.email_id || '');
  if (!/^[A-Za-z0-9-]{8,80}$/.test(mailId)) return json({ ok: true, ignored: 'no email id' });

  const { data: p } = await db.from('purchases').select('id, status, mail_id, inbox_status, first_inbox_at').eq('mail_id', mailId).maybeSingle();
  if (!p) return json({ error: 'not found yet' }, 503); // e-posta kaydı henüz yazılmamış olabilir; Resend yeniden dener

  const last = String(ev?.type || '');

  if (ARRIVED.includes(last)) {
    if (p.status === 'mail_failed' && String(p.inbox_status || '').startsWith('timeout')) {
      // Süre dolduktan sonra ulaştı: okur henüz seçim yapmadıysa teslim tamamdır.
      await db.from('purchases').update({ status: 'delivered', inbox_status: 'delivered', inbox_at: ev?.created_at || new Date().toISOString(), mail_error: null })
        .eq('id', p.id).eq('mail_id', mailId).eq('status', 'mail_failed');
    } else if (p.inbox_status !== 'delivered') {
      await db.from('purchases').update({ inbox_status: 'delivered', inbox_at: ev?.created_at || new Date().toISOString() }).eq('id', p.id).eq('mail_id', mailId);
    }
    return json({ ok: true, inbox: 'delivered' });
  }
  if (LOST.includes(last)) {
    if (p.first_inbox_at) {
      // Sayı bu siparişte daha önce posta kutusuna ulaşmıştı; teslim tamamdır. Yalnızca yenisinin ulaşmadığı kaydedilir.
      await db.from('purchases').update({ inbox_status: 'bounced', mail_error: `inbox: ${last}` }).eq('id', p.id).eq('mail_id', mailId);
    } else if (p.status === 'delivered' || p.status === 'paid') {
      await db.from('purchases').update({ inbox_status: 'bounced', status: 'mail_failed', mail_attempts: 5, mail_error: `inbox: ${last}` }).eq('id', p.id).eq('mail_id', mailId);
    }
    return json({ ok: true, inbox: 'bounced' });
  }
  return json({ ok: true, inbox: last || 'unknown' });
});
