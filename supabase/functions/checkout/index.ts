// Ödeme başlatma (Creem): satın alma sayfasındaki form buraya gelir.
// Alıcının e-postasını "bekliyor" olarak kaydeder, Creem'de bu alıcıya özel bir ödeme oturumu açar ve adresini döndürür.
// Para burada alınmaz; ödeme Creem'in sayfasında yapılır. Ödeme tamamlanınca Creem, creem-webhook'a bildirir.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const KEY = Deno.env.get('CREEM_API_KEY') || '';
const API = Deno.env.get('CREEM_API') || 'https://api.creem.io';
const RESEND_API_KEY = Deno.env.get('RESEND_API_KEY') || '';
const ORIGINS = ['https://automaticpaper.com', 'https://www.automaticpaper.com'];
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

async function creem(method: string, path: string, body?: unknown) {
  const res = await fetch(API + path, {
    method,
    headers: { 'x-api-key': KEY, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  return { status: res.status, ok: res.ok, data };
}

// Sayının Creem'deki ürünü: kayıtlıysa o; değilse Creem'deki ürünler arasında adı ve fiyatı tutan tek ürün bulunur ve kaydedilir.
async function productFor(issue: { number: number; title: string; price: number; creem_product_id: string | null }) {
  if (issue.creem_product_id) return issue.creem_product_id;
  const cents = Math.round(Number(issue.price) * 100);
  const found: any[] = [];
  for (let page = 1; page <= 5; page++) {
    const r = await creem('GET', `/v1/products/search?page_number=${page}&page_size=50`);
    const items: any[] = r.data?.items || [];
    found.push(...items);
    if (!r.ok || !r.data?.pagination?.next_page) break;
  }
  const match = found.filter((p) => String(p?.name || '').trim() === issue.title.trim() && Number(p?.price) === cents
    && String(p?.billing_type || '') === 'onetime' && String(p?.status || 'active') === 'active');
  if (match.length !== 1) {
    console.error('creem product match', match.length, JSON.stringify(found.map((p) => [p?.id, p?.name, p?.price, p?.billing_type, p?.status])).slice(0, 800));
    return null;
  }
  await db.from('issues').update({ creem_product_id: match[0].id }).eq('number', issue.number);
  return String(match[0].id);
}

// Teslim zincirinin parçaları: sayının sesleri depoda mı, e-posta servisi (Resend) ayakta ve anahtar geçerli mi.
// EPUB'un varlığı yukarıda ayrıca denetlenir; Creem ise ödeme oturumu açılırken kendiliğinden denetlenmiş olur.
async function preflight(issueNo: number, lang: string): Promise<string | null> {
  const { data: tracks, error } = await db.storage.from('audio').list(`issue-${pad2(issueNo)}-${lang}`);
  if (error || !(tracks || []).some((t) => /\.mp3$/i.test(t.name))) return 'audio files missing';
  if (!RESEND_API_KEY) return 'resend not configured';
  // Boş bir gönderim isteği: anahtar geçerliyse Resend "eksik alan" (422/400) der, hiçbir e-posta gitmez.
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: `Bearer ${RESEND_API_KEY}`, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(6000),
  }).catch(() => null);
  if (!res) return 'resend unreachable';
  if (res.status !== 422 && res.status !== 400) return `resend ${res.status}`;
  return null;
}

// Ön kontrol sonucu kaydedilir: peş peşe 10 başarısız denetimde satış durur; son hata sana bildirilir (sweep).
async function recordPreflight(fault: string | null) {
  const { data } = await db.from('app_flags').select('value').eq('key', 'preflight_fails').maybeSingle();
  const prev = Number(data?.value || 0);
  const now = new Date().toISOString();
  if (!fault) {
    if (prev) await db.from('app_flags').upsert({ key: 'preflight_fails', value: '0', updated_at: now });
    return;
  }
  const n = prev + 1;
  await db.from('app_flags').upsert([
    { key: 'preflight_fails', value: String(n), updated_at: now },
    { key: 'preflight_error', value: `${now} ${fault}`, updated_at: now },
    ...(n >= 10 ? [{ key: 'sales_paused', value: 'true', updated_at: now }] : []),
  ]);
}

Deno.serve(async (req) => {
  const h = cors(req);
  const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...h, 'content-type': 'application/json' } });
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
  if (req.method !== 'POST') return json({ error: 'method' }, 405);
  if (!KEY) return json({ error: 'not configured' }, 503);

  // Peş peşe teslim edilemeyen satışlarda satış kendiliğinden durdurulur (sweep); o sırada ödeme başlatılmaz.
  const { data: pause } = await db.from('app_flags').select('value').eq('key', 'sales_paused').maybeSingle();
  if (pause?.value === 'true') return json({ error: 'paused' }, 503);

  const b = await req.json().catch(() => null);
  const email = String(b?.email || '').trim().toLowerCase();
  const issueNo = Number(b?.issue);
  const lang = b?.lang === 'tr' ? 'tr' : 'en';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) return json({ error: 'email' }, 400);
  if (!Number.isInteger(issueNo) || issueNo < 1) return json({ error: 'issue' }, 400);
  // Üç ayrı satın almada bozuk dosya bildirilen adresle yeni satın alma yapılmaz (order: blocked_emails).
  const { data: blocked } = await db.from('blocked_emails').select('email').eq('email', email).maybeSingle();
  if (blocked) return json({ error: 'blocked' }, 403);

  const { data: issue } = await db.from('issues').select('number, title, price, currency, creem_product_id').eq('number', issueNo).maybeSingle();
  if (!issue || !issue.price) return json({ error: 'not for sale' }, 503);

  // Ön kontrol: teslim zinciri şu an çalışmıyorsa okur ödeme sayfasına hiç gönderilmez, parası alınmaz.
  // Alıcının seçtiği dildeki EPUB yoksa da ödeme başlatılmaz: kimse teslim edilemeyecek bir sayının parasını ödemez.
  const { data: testFlag } = await db.from('app_flags').select('value').eq('key', 'preflight_test').maybeSingle();
  const { data: files } = await db.storage.from('epub').list('', { search: `issue-${pad2(issueNo)}-` });
  const epubOk = testFlag?.value !== 'epub' && !!files?.some((f) => f.name === `issue-${pad2(issueNo)}-${lang}.epub`);
  const productId = epubOk ? await productFor(issue as any) : null;
  const fault = !epubOk ? `epub file missing (issue-${pad2(issueNo)}-${lang}.epub)${testFlag?.value === 'epub' ? ' [TEST]' : ''}`
    : !productId ? 'creem product not found'
    : await preflight(issueNo, lang);
  await recordPreflight(fault);
  if (fault) return json({ error: 'unavailable' }, 503);
  if (b?.check === true) return json({ ok: true }); // yalnızca denetim (deneme için); ödeme oturumu açılmaz

  // Aynı adres ve aynı dil için son yarım saatte açılmış, ödenmemiş bir oturum varsa onu kullan.
  const since = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const { data: recent } = await db.from('purchases').select('id, pay_url, lang')
    .eq('email', email).eq('issue', issueNo).eq('status', 'pending').eq('source', 'creem').gte('created_at', since)
    .order('id', { ascending: false });
  const open = (recent || []).find((r) => r.pay_url && r.lang === lang);
  if (open) return json({ url: open.pay_url });
  if ((recent || []).length >= 5) return json({ error: 'too many' }, 429);

  const { data: row, error } = await db.from('purchases')
    .insert({ email, issue: issueNo, lang, source: 'creem', status: 'pending', product_id: productId }).select('id').single();
  if (error || !row) return json({ error: 'db' }, 500);

  const r = await creem('POST', '/v1/checkouts', {
    product_id: productId,
    request_id: String(row.id),
    units: 1,
    customer: { email },
    metadata: { purchase_id: String(row.id), issue: String(issueNo), lang },
  });
  const url = r.data?.checkout_url;
  if (!r.ok || !r.data?.id || !/^https:\/\//.test(url || '')) {
    console.error('creem checkout', r.status, JSON.stringify(r.data)?.slice(0, 500));
    await db.from('purchases').update({ note: `checkout ${r.status}` }).eq('id', row.id);
    return json({ error: 'payment page' }, 502);
  }
  await db.from('purchases').update({ checkout_id: String(r.data.id), pay_url: url }).eq('id', row.id);
  return json({ url });
});
