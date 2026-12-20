// Teslim: ödemesi alınmış ama e-postası gitmemiş satın almaları bulur, sayıyı e-postayla gönderir.
// Girdi almaz; yalnızca sıradaki kayıtları işler. Ödeme bildirimi gelince çağrılır, başarısız gönderim için yeniden çağrılabilir.
// Sayı, e-postaya ekli EPUB dosyası olarak gider (indirme bağlantısı yok): e-posta gönderilince teslim tamamlanır.
// Yazıların sesleri de "audio" kovasındaki issue-XX-dil/ klasöründen, dosya adlarıyla (ör. "01 Climate.mp3") ayrıca MP3 eki olarak gider.
// Dosya posta sağlayıcısına kısa ömürlü imzalı adresle verilir; e-posta alıcıya dosya ekli olarak ulaşır.
// Gönderilen her dosyanın (EPUB ve MP3'ler) parmak izi (SHA-256) satın alma kaydına yazılır (sent_files; EPUB'unki ayrıca sent_sha256).
// E-postada sitedeki "İade ve yenisi" bölümünün bağlantısı vardır; okura özel bağlantı yoktur.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const db = createClient(SUPABASE_URL, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const MAIL_FROM = Deno.env.get('MAIL_FROM') || 'Automatic Paper <editor@automaticpaper.com>';
const CONTACT = 'editor@automaticpaper.com';
const SITE = 'https://automaticpaper.com';
const MAX_ATTEMPTS = 5;
const pad2 = (n: number) => String(n).padStart(2, '0');
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const hex = (b: ArrayBuffer) => Array.from(new Uint8Array(b)).map((x) => x.toString(16).padStart(2, '0')).join('');

const T = {
  en: {
    ready: 'Your copy is attached to this email.',
    what: 'EPUB e-book with audio, and an MP3 file for each article. Every article in full.',
    file: 'Attached files:',
    listen: "Every article is narrated. For audio playback, your reading app must support importing files from your device and playing the audio in imported files (EPUB3 Media Overlays). (For example, Google Play Books does not support audio playback in books uploaded from outside its own store.) In case your app does not support audio playback from within the EPUB, the narration of each article is also attached to this email as a separate MP3 file. If your app supports it, the sentence being read will also be highlighted during playback.",
    keep: 'The file carries no lock, and the copy you bought is yours. Please save it on your device.',
    help: 'If the file does not open, or you want it sent again, enter this email address in the Refunds and new copies section on our site:',
    helpLink: 'Refunds and new copies',
  },
  tr: {
    ready: 'Sayınız bu e-postanın ekindedir.',
    what: 'Sesli EPUB e-kitap ve her yazı için bir MP3 dosyası. Bütün yazıların tamamı.',
    file: 'Ekli dosyalar:',
    listen: "Yazıların hepsi seslendirilmiştir. Sesli oynatma için okuma uygulamanızın cihazınızdan dosya yüklemeyi ve yüklenen dosyanın sesli oynatılmasını (EPUB3 Media Overlays) desteklemesi gerekir. (Örneğin Google Play Kitaplar, kendi mağazası dışından yüklenen kitaplarda sesli oynatmayı desteklemez.) Uygulamanız EPUB içinden sesli oynatmayı desteklemezse diye her yazının sesi ayrıca MP3 dosyası olarak da bu e-postaya eklenmiştir. Uygulamanız destekliyorsa sesli okumayla birlikte okunan cümle de vurgulanacaktır.",
    keep: 'Dosya kilitsizdir ve satın aldığınız kopya sizindir. Lütfen cihazınıza kaydedin.',
    help: 'Dosya açılmazsa ya da yeniden gönderilmesini isterseniz sitemizdeki İade ve yenisi bölümüne bu e-posta adresini yazın:',
    helpLink: 'İade ve yenisi',
  },
};

function compose(p: { issue: number; lang: string }, title: string, filenames: string[]) {
  const lang = p.lang === 'tr' ? 'tr' : 'en';
  const t = T[lang];
  const label = `Automatic Paper · ${lang === 'tr' ? 'Sayı' : 'Issue'} ${pad2(p.issue)}`;
  const orderUrl = `${SITE}${lang === 'tr' ? '/tr' : ''}/refunds/#help`;
  const textBody = [
    t.ready, '', title, t.what, t.file, ...filenames,
    '', t.listen, '', t.keep, '', t.help, orderUrl, '', 'Automatic Paper',
  ].join('\n');
  const html = `<!doctype html><html lang="${lang}"><body style="margin:0;background:#ffffff;color:#111111;font-family:Georgia,'Times New Roman',serif;">
<div style="max-width:520px;margin:0 auto;padding:32px 24px;">
  <p style="font-size:13px;letter-spacing:.08em;text-transform:uppercase;margin:0 0 24px;">${esc(label)}</p>
  <p style="font-size:17px;margin:0 0 20px;">${esc(t.ready)}</p>
  <p style="font-size:26px;line-height:1.2;font-weight:bold;margin:0 0 6px;">${esc(title)}</p>
  <p style="font-size:15px;color:#444444;margin:0 0 6px;">${esc(t.what)}</p>
  <p style="font-size:15px;color:#444444;margin:0 0 28px;">${esc(t.file)}<br>${filenames.map(esc).join('<br>')}</p>
  <p style="font-size:15px;line-height:1.6;margin:0 0 20px;padding:14px 16px;background:#f3f1ec;border-left:3px solid #b4500f;">${esc(t.listen)}</p>
  <p style="font-size:15px;line-height:1.6;margin:0 0 20px;">${esc(t.keep)}</p>
  <p style="font-size:15px;line-height:1.6;margin:0 0 8px;">${esc(t.help)}</p>
  <p style="font-size:15px;line-height:1.6;margin:0;"><a href="${esc(orderUrl)}" style="color:#b4500f;">${esc(t.helpLink)}</a></p>
</div></body></html>`;
  return { subject: `${title} · Automatic Paper`, text: textBody, html };
}

// Gönderilecek dosyanın parmak izi: dosya değişmediyse kayıttan, değiştiyse yeniden hesaplanır.
// EPUB'lar kayıtta yalın adıyla, sesler "audio/klasör/ad" biçiminde tutulur.
async function fingerprint(name: string, updated: string | null, bucket = 'epub') {
  const key = bucket === 'epub' ? name : `${bucket}/${name}`;
  const { data: row } = await db.from('issue_files').select('sha256, storage_updated_at').eq('name', key).maybeSingle();
  if (row && updated && row.storage_updated_at && new Date(row.storage_updated_at).getTime() === new Date(updated).getTime()) return row.sha256 as string;
  const { data: blob } = await db.storage.from(bucket).download(name);
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const sum = hex(await crypto.subtle.digest('SHA-256', bytes));
  await db.from('issue_files').upsert({ name: key, sha256: sum, size: bytes.length, storage_updated_at: updated });
  return sum;
}

Deno.serve(async () => {
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
  if (!RESEND_API_KEY) return json({ error: 'mail key missing' }, 503);

  const { data: rows, error } = await db.from('purchases')
    .select('id, email, issue, lang, mail_attempts, resend_count')
    .in('status', ['paid', 'mail_failed']).lt('mail_attempts', MAX_ATTEMPTS)
    .order('id').limit(20);
  if (error) return json({ error: 'db' }, 500);

  let sent = 0, failed = 0;
  for (const p of rows || []) {
    const { data: issue } = await db.from('issues').select('title').eq('number', p.issue).maybeSingle();
    const { data: files } = await db.storage.from('epub').list('', { search: `issue-${pad2(p.issue)}-` });
    const langs = (files || []).map((f) => f.name.replace(/^issue-\d+-|\.epub$/g, ''));
    let ok = false, mailId: string | null = null, err = '', sum: string | null = null;
    let sentFiles: { file: string; sha256: string | null }[] | null = null;
    if (!langs.length) err = 'no file in storage';
    else {
      // Alıcının dilindeki dosya; yoksa eldeki dosya.
      const want = p.lang === 'tr' ? 'tr' : 'en';
      const main = langs.includes(want) ? want : langs[0];
      const name = `issue-${pad2(p.issue)}-${main}.epub`;
      const obj = (files || []).find((f) => f.name === name);
      sum = await fingerprint(name, obj?.updated_at || obj?.created_at || null).catch(() => null);
      const filename = `Automatic-Paper-${pad2(p.issue)}-${main}.epub`;
      const { data: signed, error: signErr } = await db.storage.from('epub').createSignedUrl(name, 3600);
      // Yazıların sesleri: klasördeki MP3'ler, ad sırasıyla.
      const folder = `issue-${pad2(p.issue)}-${main}`;
      const { data: tracks } = await db.storage.from('audio').list(folder, { sortBy: { column: 'name', order: 'asc' } });
      const mp3s = (tracks || []).filter((f) => /\.mp3$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
      const audio: { filename: string; path: string }[] = [];
      const audioSums: { file: string; sha256: string | null }[] = [];
      for (const f of mp3s) {
        const { data: s } = await db.storage.from('audio').createSignedUrl(`${folder}/${f.name}`, 3600);
        if (s) audio.push({ filename: f.name, path: s.signedUrl });
        const fs = await fingerprint(`${folder}/${f.name}`, f.updated_at || f.created_at || null, 'audio').catch(() => null);
        audioSums.push({ file: f.name, sha256: fs });
      }
      sentFiles = [{ file: filename, sha256: sum }, ...audioSums];
      if (signErr || !signed) err = 'file address could not be made';
      else if (audio.length !== mp3s.length) err = 'audio address could not be made';
      else {
        const m = compose(p, issue?.title || `Issue ${pad2(p.issue)}`, [filename, ...audio.map((a) => a.filename)]);
        try {
          const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { authorization: `Bearer ${RESEND_API_KEY}`, 'content-type': 'application/json', 'idempotency-key': `purchase-${p.id}-r${p.resend_count || 0}-${p.mail_attempts}` },
            body: JSON.stringify({
              from: MAIL_FROM, to: [p.email], reply_to: CONTACT, subject: m.subject, text: m.text, html: m.html,
              attachments: [{ filename, path: signed.signedUrl }, ...audio],
            }),
          });
          const body = await res.json().catch(() => ({}));
          ok = res.ok; mailId = body?.id || null;
          if (!ok) err = `${res.status} ${body?.message || body?.name || ''}`.trim();
        } catch (e) { err = String((e as Error)?.message || e); }
      }
    }
    await db.from('purchases').update(ok
      ? { status: 'delivered', mailed_at: new Date().toISOString(), mail_id: mailId, mail_error: null, mail_attempts: p.mail_attempts + 1, ...(sum ? { sent_sha256: sum } : {}), ...(sentFiles ? { sent_files: sentFiles } : {}) }
      : { status: 'mail_failed', mail_error: err.slice(0, 500), mail_attempts: p.mail_attempts + 1 }).eq('id', p.id);
    ok ? sent++ : failed++;
  }
  return json({ sent, failed });
});
