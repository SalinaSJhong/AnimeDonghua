// index.js — uji scraping anoboy.art + animexin.dev
// Rute: fetch + cheerio dulu. Kalau kena challenge/blokir, ulang lewat Playwright + Chromium.
// Tidak menyimpan apa pun ke database. Output: JSON + ringkasan di terminal.
//
// Jalankan: node index.js            -> ringkasan + 5 item per target
//           node index.js --json     -> JSON lengkap

import * as cheerio from 'cheerio';
import { chromium } from 'playwright';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const TIMEOUT = 25_000;
const FULL_JSON = process.argv.includes('--json');
const SMOKE = process.argv.includes('--smoke');

/* ---------------------------------------------------------------- fetch */

const BROWSER_HEADERS = {
  'user-agent': UA,
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'id-ID,id;q=0.9,en-US;q=0.8',
  'cache-control': 'no-cache',
};

function looksBlocked(status, body) {
  if (status === 403 || status === 429 || status === 503) return true;
  const head = body.slice(0, 3000).toLowerCase();
  return (
    head.includes('just a moment') ||
    head.includes('cf-challenge') ||
    head.includes('challenge-platform') ||
    head.includes('attention required')
  );
}

// HTTP biasa. Tidak melempar error: hasil selalu objek.
async function fetchPlain(url) {
  const started = Date.now();
  try {
    const res = await fetch(url, {
      headers: BROWSER_HEADERS,
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const body = await res.text();
    return {
      mode: 'http',
      status: res.status,
      finalUrl: res.url,
      ms: Date.now() - started,
      body,
      blocked: looksBlocked(res.status, body),
      error: null,
    };
  } catch (err) {
    return {
      mode: 'http',
      status: 0,
      finalUrl: url,
      ms: Date.now() - started,
      body: '',
      blocked: false,
      error: err.name === 'TimeoutError' ? 'timeout' : err.message,
    };
  }
}

/* ---------------------------------------------------- playwright fallback */

let browser = null;

async function getBrowser() {
  if (!browser) {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
  }
  return browser;
}

// Buka URL dengan Chromium, tunggu challenge Cloudflare lewat.
async function fetchWithBrowser(url) {
  const started = Date.now();
  const ctx = await (await getBrowser()).newContext({
    userAgent: UA,
    locale: 'id-ID',
    viewport: { width: 1366, height: 900 },
  });
  const page = await ctx.newPage();
  try {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
    // Cloudflare memasang judul "Just a moment..." selama challenge berjalan.
    for (let i = 0; i < 20; i++) {
      const title = await page.title().catch(() => '');
      const html = await page.content().catch(() => '');
      if (!looksBlocked(res?.status() ?? 0, html) && !/just a moment/i.test(title)) break;
      await page.waitForTimeout(1500);
    }
    // Halaman JSON (mis. /wp-json/wp/v2/posts) ditampilkan Chromium sebagai <pre>.
    // Ambil teks mentahnya supaya JSON.parse berhasil.
    const contentType = await page.evaluate(() => document.contentType).catch(() => '');
    const body = /json/i.test(contentType)
      ? await page.evaluate(() => document.body.innerText).catch(() => '')
      : await page.evaluate(() => document.documentElement.outerHTML).catch(() => '');
    return {
      mode: 'playwright',
      status: res?.status() ?? 0,
      finalUrl: page.url(),
      ms: Date.now() - started,
      body,
      blocked: looksBlocked(res?.status() ?? 0, body),
      error: null,
    };
  } catch (err) {
    return {
      mode: 'playwright',
      status: 0,
      finalUrl: url,
      ms: Date.now() - started,
      body: '',
      blocked: false,
      error: err.message.split('\n')[0],
    };
  } finally {
    await ctx.close().catch(() => {});
  }
}

// Ambil halaman: HTTP dulu, browser hanya bila perlu.
async function load(url) {
  const first = await fetchPlain(url);
  const needBrowser =
    first.error || first.blocked || first.body.trim().length < 500 || first.status >= 400;
  if (!needBrowser) return first;

  const viaBrowser = await fetchWithBrowser(url);
  return { ...viaBrowser, firstTry: { status: first.status, blocked: first.blocked, error: first.error } };
}

/* -------------------------------------------------------------- parsers */

const txt = (s) => (s || '').replace(/\s+/g, ' ').trim();

// anoboy.art: kartu update di beranda (.home_index > a), /anime/ (.column-content > a), /page/N/.
// Semua kartu punya isi div.amv (atau div#amv di sidebar). Yang dibuang:
// tabel jadwal #jadwal (58 link "rel=bookmark" tanpa amv), sidebar .side_home, dan link "Lihat Lebih".
function parseAnoboy(body, base) {
  const $ = cheerio.load(body);
  const items = [];
  $('a[rel="bookmark"]').each((_, el) => {
    const a = $(el);
    if (!a.find('div.amv, div#amv').length) return;
    if (a.parents('#jadwal, .side_home, table').length) return;
    const href = a.attr('href');
    if (!href) return;
    const title = txt(a.find('h3.ibox1, h3.ibox').first().text()) || txt(a.attr('title'));
    if (!title) return;
    items.push({
      title,
      url: new URL(href, base).toString(),
      episode: (title.match(/episode\s+(\d+)/i) || [])[1] || null,
      status: /selesai|complete/i.test(title) ? 'Selesai' : null,
      updated: txt(a.find('div.jamup').text()) || null,
      thumb: a.find('img').attr('src') || null,
    });
  });
  // Buang duplikat (kartu bisa muncul dua kali di slider + daftar).
  const seen = new Set();
  return items.filter((it) => (seen.has(it.url) ? false : seen.add(it.url)));
}

// animexin.dev: kartu <article class="bs"> > div.bsx > a.tip.
// kind 'home'  : div.excstf (Latest Release) -> .eggtitle, .eggepisode ("Episode 6"), .eggtype
// kind 'archive': div.listupd (/anime/) -> a.tip[title], .typez, .status + .epx ("Completed")
const ANIMEXIN_SCOPE = {
  home: ['div.excstf article.bs', 'article.bs'],
  archive: ['div.listupd article.bs', 'article.bs'],
};

function parseAnimexinCards(body, base, kind = 'home') {
  const $ = cheerio.load(body);
  const sels = ANIMEXIN_SCOPE[kind] || ANIMEXIN_SCOPE.home;
  let nodes = null;
  for (const sel of sels) {
    const found = $(sel);
    if (found.length) {
      nodes = found;
      break;
    }
  }
  if (!nodes) return [];
  const items = [];
  nodes.each((_, el) => {
    const card = $(el);
    const a = card.find('a.tip, a.series').first();
    const href = a.attr('href');
    if (!href) return;
    const img = card.find('img').first();
    const title =
      txt(a.attr('title')) ||
      txt(card.find('.eggtitle, h2').first().text()) ||
      txt(img.attr('alt'));
    if (!title) return;
    // Halaman episode: .eggepisode = "Episode 6". Halaman arsip: .epx = "Completed" (tanpa angka).
    const epText = txt(card.find('.eggepisode').text()) || txt(card.find('.epx').text());
    const statusText = txt(card.find('.status').text()) || (epText && !/\d/.test(epText) ? epText : '');
    items.push({
      title,
      url: new URL(href, base).toString(),
      episode: (epText.match(/\d+/) || [])[0] || null,
      status: statusText || null,
      type: txt(card.find('.eggtype, .typez').first().text()) || null,
      updated: a.attr('rel') ? `post-id ${a.attr('rel')}` : null,
      thumb: img.attr('src') || null,
    });
  });
  const seen = new Set();
  return items.filter((it) => (seen.has(it.url) ? false : seen.add(it.url)));
}

// animexin.dev /anime/: daftar seri (bukan episode) di div.listupd
function parseAnimexinArchive(body, base) {
  return parseAnimexinCards(body, base, 'archive');
}

// animexin.dev /feed/: WordPress RSS
function parseRss(body) {
  const $ = cheerio.load(body, { xmlMode: true });
  const items = [];
  $('item').each((_, el) => {
    const it = $(el);
    items.push({
      title: txt(it.find('title').first().text()),
      url: txt(it.find('link').first().text()),
      episode: (txt(it.find('title').first().text()).match(/episode\s+(\d+)/i) || [])[1] || null,
      type: null,
      updated: txt(it.find('pubDate').first().text()) || null,
      thumb: null,
    });
  });
  return items;
}

// animexin.dev /wp-json/ dan /wp-json/wp/v2/posts
function parseWpJson(body) {
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    return [];
  }
  const list = Array.isArray(data) ? data : data.items || [];
  if (list.length) {
    return list.map((p) => ({
      title: txt(p.title?.rendered || p.title || ''),
      url: p.link || p.url || null,
      episode: (txt(p.title?.rendered || '').match(/episode\s+(\d+)/i) || [])[1] || null,
      type: 'wp-json',
      updated: p.date || null,
      thumb: null,
    }));
  }
  // /wp-json/ (root) tidak berisi post, hanya daftar route.
  if (data.routes) {
    return Object.keys(data.routes)
      .filter((route) => route.startsWith('/wp/v2/'))
      .slice(0, 50)
      .map((route) => ({ title: route, url: null, episode: null, type: 'wp-json-route', updated: null, thumb: null }));
  }
  return [];
}

/* -------------------------------------------------------------- targets */

const TARGETS = [
  { id: 'anoboy', url: 'https://anoboy.art/', parse: parseAnoboy },
  { id: 'anoboy-anime', url: 'https://anoboy.art/anime/', parse: parseAnoboy },
  { id: 'animexin-home', url: 'https://animexin.dev/', parse: (b, u) => parseAnimexinCards(b, u, 'home') },
  { id: 'animexin-anime', url: 'https://animexin.dev/anime/', parse: parseAnimexinArchive },
  { id: 'animexin-feed', url: 'https://animexin.dev/feed/', parse: parseRss },
  { id: 'animexin-wpjson', url: 'https://animexin.dev/wp-json/', parse: parseWpJson },
  {
    id: 'animexin-wpjson-posts',
    url: 'https://animexin.dev/wp-json/wp/v2/posts?per_page=3',
    parse: parseWpJson,
  },
];

/* ----------------------------------------------------------------- smoke */

// Smoke test: tanpa parser. Rekam meta + link mentah + cuplikan teks.
const SMOKE_TARGETS = [
  { id: 'anoboy', url: 'https://anoboy.art/' },
  { id: 'anoboy-anime', url: 'https://anoboy.art/anime/' },
  { id: 'animexin-home', url: 'https://animexin.dev/' },
  { id: 'animexin-anime', url: 'https://animexin.dev/anime/' },
];
const SMOKE_LIMIT = 50;

function smokeExtract(body, base) {
  const isJson = /^\s*[\[{]/.test(body);
  if (isJson) return { title: '', links: [], lines: body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, SMOKE_LIMIT) };
  const $ = cheerio.load(body);
  const title = txt($('title').first().text());
  const links = [];
  $('a[href]').each((_, el) => {
    if (links.length >= SMOKE_LIMIT) return false;
    const a = $(el);
    let href = a.attr('href');
    try {
      href = new URL(href, base).toString();
    } catch {}
    links.push({ href, text: txt(a.text()).slice(0, 120) });
  });
  $('script, style, noscript, svg').remove();
  const raw = $('body').length ? $('body').html() : body;
  // Tag -> newline, lalu decode entity lewat cheerio agar teks per baris.
  const flat = cheerio.load(`<pre>${raw.replace(/<[^>]+>/g, '\n')}</pre>`).root().text();
  const lines = flat
    .split('\n')
    .map((l) => txt(l))
    .filter(Boolean)
    .slice(0, SMOKE_LIMIT);
  return { title, links, lines };
}

async function runSmoke() {
  const report = [];
  for (const target of SMOKE_TARGETS) {
    const page = await load(target.url);
    const { title, links, lines } = page.body ? smokeExtract(page.body, page.finalUrl || target.url) : { title: '', links: [], lines: [] };
    report.push({
      target: target.id,
      requestUrl: target.url,
      url: page.finalUrl,
      status: page.status,
      fetch_mode: page.mode,
      firstTry: page.firstTry || null,
      blocked: page.blocked,
      ms: page.ms,
      title,
      htmlLength: page.body.length,
      linkCount: links.length,
      links,
      textLineCount: lines.length,
      textLines: lines,
      error: page.error,
    });
  }
  if (browser) await browser.close();
  for (const r of report) {
    console.log(
      `\n== ${r.target} [${r.fetch_mode}] status=${r.status} ${r.ms}ms html=${r.htmlLength} links=${r.linkCount} lines=${r.textLineCount}` +
        (r.blocked ? ' BLOCKED' : '') +
        (r.error ? ` error=${r.error}` : ''),
    );
    console.log(`   url: ${r.url}`);
    console.log(`   title: ${r.title}`);
    if (r.firstTry) console.log(`   http dulu: status=${r.firstTry.status} blocked=${r.firstTry.blocked}${r.firstTry.error ? ` error=${r.firstTry.error}` : ''}`);
    for (const l of r.links.slice(0, 5)) console.log(`   link: ${l.text || '(tanpa teks)'} -> ${l.href}`);
    for (const t of r.textLines.slice(0, 5)) console.log(`   teks: ${t.slice(0, 100)}`);
  }
  console.log('\n--- JSON ---');
  console.log(JSON.stringify({ scrapedAt: new Date().toISOString(), mode: 'smoke', targets: report }, null, 2));
}

/* ----------------------------------------------------------------- main */

if (SMOKE) {
  await runSmoke();
} else {
const report = [];
for (const target of TARGETS) {
  const page = await load(target.url);
  let items = [];
  try {
    items = page.body ? target.parse(page.body, page.finalUrl) : [];
  } catch (err) {
    page.error = page.error || `parse: ${err.message}`;
  }
  report.push({
    target: target.id,
    requestUrl: target.url,
    finalUrl: page.finalUrl,
    status: page.status,
    method: page.mode,
    firstTry: page.firstTry || null,
    blocked: page.blocked,
    ms: page.ms,
    count: items.length,
    error: page.error,
    items,
  });
}

if (browser) await browser.close();

for (const r of report) {
  console.log(
    `\n== ${r.target} [${r.method}] status=${r.status} ${r.ms}ms items=${r.count}` +
      (r.blocked ? ' BLOCKED' : '') +
      (r.error ? ` error=${r.error}` : ''),
  );
  console.log(`   final: ${r.finalUrl}`);
  if (r.firstTry) {
    console.log(
      `   http dulu: status=${r.firstTry.status} blocked=${r.firstTry.blocked}` +
        (r.firstTry.error ? ` error=${r.firstTry.error}` : ''),
    );
  }
  for (const it of r.items.slice(0, 5)) {
    console.log(`   - ${it.title}${it.episode ? ` | ep ${it.episode}` : ''}${it.status ? ` | ${it.status}` : ''}${it.updated ? ` | ${it.updated}` : ''}`);
    console.log(`     ${it.url}`);
  }
}

const out = {
  scrapedAt: new Date().toISOString(),
  targets: report.map(({ items, ...meta }) => ({ ...meta, items: FULL_JSON ? items : items.slice(0, 5) })),
};
console.log('\n--- JSON ---');
console.log(JSON.stringify(out, null, 2));
}
