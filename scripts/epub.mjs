// Bir sayıyı EPUB3 e-kitap olarak üretir. Satış platformuna yüklenecek dosya budur; sitede yayınlanmaz.
// Kullanım:  npm run epub -- 1        (Sayı 01'in bütün dillerdeki EPUB'ları)
//            npm run epub -- 1 tr     (yalnızca Türkçe)
// Gerekenler: pandoc. Kapak görseli için önce `npm run build` ve playwright (yoksa kapaksız üretilir).
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import config from '../site.config.mjs';
import { loadContent } from '../lib/content.mjs';
import { strings } from '../lib/i18n.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.join(ROOT, 'epub');
const [numArg, langArg] = process.argv.slice(2);
const number = Number(numArg);
if (!Number.isFinite(number)) { console.error('Sayı numarası ver: npm run epub -- 1'); process.exit(1); }

const { issues, articles } = loadContent();
const issue = issues.find((i) => i.number === number);
if (!issue) { console.error(`Sayı ${number} bulunamadı.`); process.exit(1); }
const pad2 = (n) => String(n).padStart(2, '0');
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
fs.mkdirSync(OUT, { recursive: true });

// Kapak: sitedeki sayı kapağının yüksek çözünürlüklü görüntüsü.
async function makeCover(lang, file) {
  const dist = path.join(ROOT, 'dist');
  if (!fs.existsSync(dist)) return false;
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch {
    try { ({ chromium } = createRequire(import.meta.url)('playwright')); } catch { return false; }
  }
  const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
  const srv = http.createServer((req, res) => {
    let f = path.join(dist, decodeURIComponent(req.url.split('?')[0]));
    if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = path.join(f, 'index.html');
    if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => srv.listen(0, r));
  const port = srv.address().port;
  const prefix = lang === config.languages[0] ? '' : `/${lang}`;
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 1000 }, deviceScaleFactor: 4 });
    await page.goto(`http://localhost:${port}${prefix}/issues/${pad2(number)}/`, { waitUntil: 'networkidle' });
    await page.addStyleTag({ content: '.cover-badge{display:none!important}.cover{border-radius:0!important;box-shadow:none!important}' });
    const el = await page.$('.issue-cover-wrap .cover');
    if (!el) return false;
    await el.screenshot({ path: file });
    return true;
  } finally { await browser.close(); srv.close(); }
}

const css = `body { font-family: serif; line-height: 1.6; }
h1 { font-size: 1.7em; line-height: 1.2; margin: 0 0 .4em; }
.standfirst { font-size: 1.1em; font-style: normal; color: #444; margin: 0 0 1.6em; }
.kicker { font-size: .85em; font-weight: bold; color: #a3360a; margin: 0 0 .6em; }
blockquote { margin: 1.2em 0; padding-left: 1em; border-left: 2px solid #000; }
sup.fn a { color: #a3360a; text-decoration: none; }
.sources { margin-top: 2.4em; padding-top: .8em; border-top: 1px solid #000; font-size: .9em; }
.sources h2 { font-size: 1em; margin: 0 0 .6em; }
.title-page { text-align: center; margin-top: 30%; }
.title-page .mast { letter-spacing: .12em; text-transform: uppercase; font-size: .9em; }
.title-page .num { font-size: 1em; margin-top: 2em; }
.title-page h1 { font-size: 2.2em; margin-top: .3em; }
.note { margin-top: 2em; font-style: normal; }
`;

const langs = langArg ? [langArg] : config.languages;
for (const lang of langs) {
  const t = strings[lang];
  const list = articles.filter((a) => a.issue === number && a.lang === lang)
    .sort((a, b) => (b.free - a.free) || (b.featured - a.featured) || (a.date - b.date));
  if (!list.length) { console.log(`Sayı ${pad2(number)} (${lang}): yazı yok, atlandı.`); continue; }

  const sectionName = (id) => (config.sections.find((s) => s.id === id) || {})[lang] || '';
  const chapters = list.map((a, i) => {
    const p = `a${i + 1}-`;
    const body = a.html
      .replace(/id="(src|ref)-/g, `id="${p}$1-`)
      .replace(/href="#(src|ref)-/g, `href="#${p}$1-`)
      .replace(/<img[^>]*src="\/uploads\/[^"]*"[^>]*>/g, '');
    const sources = a.sources.length ? `<section class="sources"><h2>${esc(t.sources)}</h2><ol>${a.sources.map((s, k) =>
      `<li id="${p}src-${k + 1}">${[s.author && esc(s.author), s.url ? `<a href="${esc(s.url)}">${esc(s.title || s.url)}</a>` : esc(s.title), s.publication && esc(s.publication), s.year && esc(s.year)].filter(Boolean).join(', ')}.</li>`).join('')}</ol></section>` : '';
    return `<section class="level1">
<h1>${esc(a.title)}</h1>
${a.section ? `<p class="kicker">${esc(sectionName(a.section))}</p>` : ''}
${a.standfirst ? `<p class="standfirst">${esc(a.standfirst)}</p>` : ''}
${body}
${sources}
</section>`;
  }).join('\n');

  const titleText = `${config.name} — ${t.issue} ${pad2(number)}: ${issue.title[lang]}`;
  const html = `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><title>${esc(titleText)}</title></head><body>
${chapters}
</body></html>`;

  const base = `automatic-paper-${pad2(number)}-${lang}`;
  const tmp = fs.mkdtempSync(path.join(OUT, '.tmp-'));
  fs.writeFileSync(path.join(tmp, 'book.html'), html);
  fs.writeFileSync(path.join(tmp, 'epub.css'), css);
  const monthYear = new Intl.DateTimeFormat(t.locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(issue.date);
  fs.writeFileSync(path.join(tmp, 'meta.yaml'), [
    '---',
    `title: ${JSON.stringify(`${config.name}: ${t.issue} ${pad2(number)}`)}`,
    `subtitle: ${JSON.stringify(issue.title[lang])}`,
    `lang: ${lang}`,
    `toc-title: ${JSON.stringify(lang === 'tr' ? 'İçindekiler' : 'Contents')}`,
    `publisher: ${JSON.stringify(config.name)}`,
    `creator: ${JSON.stringify(config.name)}`,
    `date: ${issue.date.toISOString().slice(0, 10)}`,
    `description: ${JSON.stringify(issue.note[lang] || monthYear)}`,
    `rights: ${JSON.stringify(`© ${issue.date.getUTCFullYear()} ${config.name}`)}`,
    `identifier: ${JSON.stringify(`urn:automaticpaper:issue-${pad2(number)}-${lang}`)}`,
    '...',
  ].join('\n'));

  const cover = path.join(tmp, 'cover.png');
  const hasCover = await makeCover(lang, cover).catch(() => false);
  const out = path.join(OUT, `${base}.epub`);
  execFileSync('pandoc', [
    path.join(tmp, 'book.html'), '--from', 'html', '--to', 'epub3', '--output', out,
    '--metadata-file', path.join(tmp, 'meta.yaml'), '--css', path.join(tmp, 'epub.css'),
    '--toc', '--toc-depth', '1', '--split-level', '1',
    ...(hasCover ? ['--epub-cover-image', cover] : []),
  ], { stdio: 'inherit' });
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`Hazır: epub/${base}.epub (${list.length} yazı${hasCover ? ', kapaklı' : ', kapaksız'})`);
}
