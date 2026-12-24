/**
 * 家庭藏书 · ISBN 查询中转（Cloudflare Worker）
 *
 * 为什么需要它：豆瓣读书的数据最准（中文书名/作者/出版社/封面），
 * 但豆瓣不允许网页跨域直读；本 Worker 在服务端抓取并解析，再以「允许跨域」的 JSON 返回。
 *
 * 部署（免费，约 3 分钟）：
 *   1. 打开 https://dash.cloudflare.com → 左侧 Workers & Pages
 *   2. Create application → Create Worker → 起个名字（如 tsjlibrary-isbn）→ Deploy
 *   3. 点 Edit code → 删掉默认代码 → 粘贴本文件全部内容 → Save and Deploy
 *   4. 复制生成的地址（形如 https://tsjlibrary-isbn.你的子域.workers.dev）
 *
 * 调用：GET https://<你的worker地址>/?isbn=9787020024759
 * 返回：{ ok, source, book: { isbn13,isbn10,title,author,publisher,publish_year,pages,price,cover_url,rating } }
 *
 * 查询顺序：豆瓣 → （Google Books v1 / Google Books GData / Open Library 并行择优）
 *
 * 关于其它中文书库：京东/当当/新华文轩/孔夫子/中图网/国家图书馆等
 * 均对服务器抓取有强反爬（405/418/502/验证码），无法接入，故未包含。
 * 豆瓣已覆盖绝大多数正式出版的中文图书，是中文识别的核心来源。
 */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,OPTIONS',
  'Access-Control-Allow-Headers': '*',
};

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign(
      { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'public, max-age=86400' },
      CORS
    ),
  });
}

function dec(s) {
  return String(s == null ? '' : s)
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&mdash;/g, '—')
    .replace(/\s+/g, ' ')
    .trim();
}

const hasCjk = (s) => /[\u4e00-\u9fff]/.test(String(s || ''));
const year4 = (v) => { const m = String(v || '').match(/(18|19|20)\d{2}/); return m ? m[0] : ''; };
const toInt = (v) => { const n = parseInt(String(v || '').replace(/[^\d]/g, ''), 10); return isNaN(n) ? null : n; };
const toNum = (v) => { const m = String(v || '').match(/\d+(\.\d+)?/); return m ? Number(m[0]) : null; };

function metaContent(html, prop) {
  const tag = (html.match(new RegExp('<meta[^>]*property="' + prop + '"[^>]*>', 'i')) || [])[0];
  if (!tag) return '';
  const c = tag.match(/content="([^"]*)"/i);
  return c ? c[1] : '';
}

// 解析 <div id="info"> 里的「作者 / 出版社 / 出版时间 / 页数 / 定价 / 装帧」等
function parseInfo(html) {
  const block = (html.match(/<div id="info"[^>]*>([\s\S]*?)<\/div>/i) || [])[1] || '';
  const out = {};
  block.split(/<br\s*\/?>/i).forEach((seg) => {
    const txt = dec(seg.replace(/<[^>]+>/g, ''));
    const i = txt.search(/[:：]/);
    if (i < 0) return;
    const k = txt.slice(0, i).trim();
    const v = txt.slice(i + 1).trim();
    if (k && v) out[k] = v;
  });
  return out;
}

// —— 数据源 1：豆瓣读书 ——
async function fromDouban(isbn) {
  const res = await fetch('https://book.douban.com/isbn/' + isbn + '/', {
    headers: {
      'User-Agent': BROWSER_UA,
      Referer: 'https://book.douban.com/',
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
    redirect: 'follow',
    cf: { cacheTtl: 86400, cacheEverything: true },
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const html = await res.text();
  const title = dec(metaContent(html, 'og:title'));
  if (!title) return null; // 未收录或反爬空页
  const info = parseInfo(html);
  const rating = ((html.match(/property="v:average"[^>]*>\s*([\d.]+)/) || [])[1] || '').trim();
  const author = dec(info['作者'] || '');
  const translator = dec(info['译者'] || '');
  return {
    isbn13: isbn.length === 13 ? isbn : '',
    isbn10: isbn.length === 10 ? isbn : '',
    title,
    subtitle: '',
    author: author + (translator ? '（译：' + translator + '）' : ''),
    publisher: dec(info['出版社'] || ''),
    publish_year: year4(info['出版时间'] || info['出版年'] || ''),
    pages: toInt(info['页数']),
    price: toNum(info['定价']),
    cover_url: metaContent(html, 'og:image') || '',
    category: '',
    rating,
    source: 'douban',
  };
}

// —— 数据源 2：Google Books ——
async function fromGoogle(isbn) {
  const url =
    'https://www.googleapis.com/books/v1/volumes?q=isbn:' + encodeURIComponent(isbn) + '&country=US&maxResults=20';
  const res = await fetch(url, { cf: { cacheTtl: 86400, cacheEverything: true } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const items = data.items || [];
  if (!items.length) return null;
  const it = items.find((x) => hasCjk((x.volumeInfo || {}).title) || hasCjk((x.volumeInfo || {}).subtitle)) || items[0];
  const v = it.volumeInfo || {};
  const ids = v.industryIdentifiers || [];
  const pick = (t) => { const f = ids.find((x) => x.type === t); return f ? f.identifier : ''; };
  const links = v.imageLinks || {};
  return {
    isbn13: pick('ISBN_13') || (isbn.length === 13 ? isbn : ''),
    isbn10: pick('ISBN_10') || (isbn.length === 10 ? isbn : ''),
    title: dec(v.title),
    subtitle: dec(v.subtitle),
    author: dec((v.authors || []).join(', ')),
    publisher: dec(v.publisher),
    publish_year: year4(v.publishedDate),
    pages: v.pageCount || null,
    price: (it.saleInfo && it.saleInfo.listPrice && it.saleInfo.listPrice.amount) || null,
    cover_url: (links.thumbnail || links.smallThumbnail || '').replace(/^http:\/\//i, 'https://'),
    category: dec((v.categories || [])[0]),
    rating: '',
    source: 'google',
  };
}

// —— 数据源 2b：Google Books 旧版 GData 接口 ——
// 上面的 v1 接口常被 429 限流；这个旧接口独立限流、更稳，且能返回中文书名/作者
async function fromGoogleGData(isbn) {
  const url =
    'https://books.google.com/books/feeds/volumes?q=isbn:' + encodeURIComponent(isbn) + '&max-results=5';
  const res = await fetch(url, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'application/atom+xml,application/xml' },
    cf: { cacheTtl: 86400, cacheEverything: true },
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const xml = await res.text();
  const entry = (xml.match(/<entry>([\s\S]*?)<\/entry>/i) || [])[1] || '';
  if (!entry) return null;
  const one = (name) => dec((entry.match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i')) || [])[1] || '');
  const ids = (entry.match(/<dc:identifier[^>]*>([\s\S]*?)<\/dc:identifier>/gi) || []).map((s) =>
    dec(s.replace(/<[^>]+>/g, ''))
  );
  const isbn13 = (ids.find((x) => /^ISBN:97/.test(x)) || '').replace(/^ISBN:/, '');
  const isbn10 = (ids.find((x) => /^ISBN:(?!97)/.test(x)) || '').replace(/^ISBN:/, '');
  const title = one('title');
  if (!title) return null;
  return {
    isbn13: isbn13 || (isbn.length === 13 ? isbn : ''),
    isbn10: isbn10 || (isbn.length === 10 ? isbn : ''),
    title,
    subtitle: '',
    author: one('dc:creator'),
    publisher: '',
    publish_year: year4(one('dc:date')),
    pages: null,
    price: null,
    cover_url: '',
    category: '',
    rating: '',
    source: 'gdata',
  };
}

// 结果打分：中文标题优先，其次信息完整度
function score(b) {
  let s = 0;
  if (hasCjk(b.title)) s += 100;
  if (b.cover_url) s += 20;
  if (b.author) s += 8;
  if (b.publisher) s += 4;
  if (b.pages) s += 3;
  if (b.publish_year) s += 2;
  return s;
}

// —— 数据源 3：Open Library ——
async function fromOpenLibrary(isbn) {
  const url =
    'https://openlibrary.org/api/books?bibkeys=ISBN:' + encodeURIComponent(isbn) + '&format=json&jscmd=data';
  const res = await fetch(url, { cf: { cacheTtl: 86400, cacheEverything: true } });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const data = await res.json();
  const b = data && data['ISBN:' + isbn];
  if (!b || !b.title) return null;
  const cover = b.cover || {};
  return {
    isbn13: isbn.length === 13 ? isbn : '',
    isbn10: isbn.length === 10 ? isbn : '',
    title: dec(b.title),
    subtitle: dec(b.subtitle),
    author: dec((b.authors || []).map((a) => a.name).join(', ')),
    publisher: dec((b.publishers || []).map((p) => p.name).join(', ')),
    publish_year: year4(b.publish_date),
    pages: b.number_of_pages || null,
    price: null,
    cover_url: cover.large || cover.medium || cover.small || '',
    category: dec(((b.subjects || [])[0] || {}).name),
    rating: '',
    source: 'openlibrary',
  };
}

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') return new Response(null, { headers: CORS });

    const url = new URL(request.url);
    // 支持 ?isbn=xxx 或 /isbn/xxx 两种写法
    const raw = url.searchParams.get('isbn') || (url.pathname.match(/\/isbn\/([0-9Xx]+)/) || [])[1] || '';
    const isbn = raw.toUpperCase().replace(/[^0-9X]/g, '');
    if (isbn.length !== 10 && isbn.length !== 13) {
      return json({ ok: false, error: 'ISBN 长度不正确，请传 10 或 13 位（?isbn=9787020024759）' }, 400);
    }

    const errors = [];
    const msg = (e) => (e && e.message) || '不可达';

    // 1) 豆瓣优先：中文书名/作者/出版社最准
    try {
      const b = await fromDouban(isbn);
      if (b && b.title) return json({ ok: true, source: 'douban', book: b });
      errors.push('豆瓣：未收录');
    } catch (e) {
      errors.push('豆瓣：' + msg(e));
    }

    // 2) 其余源并行查询，按「中文优先 + 完整度」择优
    const fallbacks = [
      ['google', fromGoogle],
      ['gdata', fromGoogleGData],
      ['openlibrary', fromOpenLibrary],
    ];
    const results = await Promise.all(
      fallbacks.map(async ([key, run]) => {
        try {
          const b = await run(isbn);
          return b && b.title ? b : null;
        } catch (e) {
          errors.push(key + '：' + msg(e));
          return null;
        }
      })
    );
    const best = results.filter(Boolean).sort((a, b) => score(b) - score(a))[0];
    if (best) return json({ ok: true, source: best.source, book: best });

    errors.push('Google Books / Open Library：未收录');
    return json({ ok: false, book: null, error: errors.join('；') });
  },
};
