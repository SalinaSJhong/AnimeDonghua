// index.js — scraper rilisan terbaru anoboy.art + animexin.dev
// Rute: fetch + cheerio dulu. Kalau kena challenge/blokir, ulang lewat Playwright + Chromium.
// Tidak menyimpan apa pun ke database. Output: ringkasan + JSON di terminal.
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
    for (let i = 0; i < 20; i++) {
      const title = await page.title().catch(() => '');
      const html = await page.content().catch(() => '');
      if (!looksBlocked(res?.status() ?? 0, html) && !/just a moment/i.test(title)) break;
      await page.waitForTimeout(1500);
    }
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
  return {
    ...viaBrowser,
    firstTry: { status: first.status, blocked: first.blocked, error: first.error },
  };
}

/* -------------------------------------------------------------- parsers */

const txt = (s) => (s || '').replace(/\s+/g, ' ').trim();

function toAbsUrl(raw, base) {
  if (!raw) return null;
  try {
    return new URL(raw, base).toString();
  } catch {
    return raw;
  }
}

// anoboy.art: kartu update di beranda (.home_index > a).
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
    const rawThumb = a.find('img').attr('src') || null;
    items.push({
      title,
      url: toAbsUrl(href, base),
      episode: (title.match(/episode\s+(\d+)/i) || [])[1] || null,
      type: 'anime',
      thumb: toAbsUrl(rawThumb, base),
    });
  });
  const seen = new Set();
  return items.filter((it) => (seen.has(it.url) ? false : seen.add(it.url)));
}

// animexin.dev: kartu rilisan terbaru di beranda.
function parseAnimexinHome(body, base) {
  const $ = cheerio.load(body);
  const found = $('div.excstf article.bs');
  const nodes = found.length ? found : $('article.bs');
  if (!nodes.length) return [];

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
    const epText = txt(card.find('.eggepisode').text()) || txt(card.find('.epx').text());
    items.push({
      title,
      url: toAbsUrl(href, base),
      episode: (epText.match(/\d+/) || [])[0] || null,
      type: txt(card.find('.eggtype, .typez').first().text()) || null,
      thumb: toAbsUrl(img.attr('src') || null, base),
    });
  });
  const seen = new Set();
  return items.filter((it) => (seen.has(it.url) ? false : seen.add(it.url)));
}

/* -------------------------------------------------------------- targets */

const TARGETS = [
  { id: 'anoboy', url: 'https://anoboy.art/', parse: parseAnoboy },
  { id: 'animexin-home', url: 'https://animexin.dev/', parse: parseAnimexinHome },
];

/* ----------------------------------------------------------------- main */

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
  for (const it of r.items) {
    console.log(
      `   - ${it.title}` +
        `${it.episode ? ` | ep ${it.episode}` : ''}` +
        `${it.type ? ` | ${it.type}` : ''}`,
    );
    console.log(`     ${it.url}`);
  }
}

const out = {
  scrapedAt: new Date().toISOString(),
  targets: report.map(({ items, ...meta }) => ({
    ...meta,
    items: FULL_JSON ? items : items,
  })),
};
console.log('\n--- JSON ---');
console.log(JSON.stringify(out, null, 2));
