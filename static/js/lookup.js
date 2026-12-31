/* 图书信息查询：
 * 1) 第一优先级：自建中转（Cloudflare Worker，可拿豆瓣中文数据）；
 * 2) 直连源：Google Books API + Open Library，多源择优（优先标题含中文的结果）；
 * 3) 原生环境兜底：未查到时由 CapacitorHttp 绕过跨域，直连
 *    「国家图书馆 OPAC」与「当当网搜索页」，解析书名/作者/出版社/出版年/定价/中图分类号。
 * 查询失败或查不到时由页面弹出「手动录入」框兜底。
 */
(function () {
  const TIMEOUT_MS = 9000;

  async function getJson(url, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms || TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  const year4 = (v) => { const m = String(v || '').match(/(18|19|20)\d{2}/); return m ? m[0] : ''; };
  const https = (u) => (u ? String(u).replace(/^http:\/\//i, 'https://') : '');
  const hasCjk = (s) => /[\u4e00-\u9fff]/.test(String(s || ''));

  // —— 数据源 1：Google Books ——
  async function googleBooks(isbn) {
    const url = 'https://www.googleapis.com/books/v1/volumes?q=isbn:' + encodeURIComponent(isbn) +
      '&country=US&maxResults=20';
    const data = await getJson(url);
    const items = data.items || [];
    if (!items.length) return null;
    // 同一 ISBN 可能返回多个版本：优先选标题为中文的条目，避免国内书显示成英文
    const it = items.find((x) => hasCjk((x.volumeInfo || {}).title) || hasCjk((x.volumeInfo || {}).subtitle)) || items[0];
    const v = it.volumeInfo || {};
    const ids = v.industryIdentifiers || [];
    const pick = (t) => { const f = ids.find((x) => x.type === t); return f ? f.identifier : ''; };
    const links = v.imageLinks || {};
    return {
      isbn13: pick('ISBN_13') || (isbn.length === 13 ? isbn : ''),
      isbn10: pick('ISBN_10') || (isbn.length === 10 ? isbn : ''),
      title: clean(v.title),
      subtitle: clean(v.subtitle),
      author: clean((v.authors || []).join(', ')),
      publisher: clean(v.publisher),
      publish_year: year4(v.publishedDate),
      pages: v.pageCount || null,
      price: (it.saleInfo && it.saleInfo.listPrice && it.saleInfo.listPrice.amount) || null,
      cover_url: https(links.thumbnail || links.smallThumbnail || ''),
      category: clean((v.categories || [])[0]),
      source: 'google',
    };
  }

  // —— 数据源 2：Open Library ——
  async function openLibrary(isbn) {
    // 精确查询
    try {
      const url = 'https://openlibrary.org/api/books?bibkeys=ISBN:' + encodeURIComponent(isbn) +
        '&format=json&jscmd=data';
      const data = await getJson(url);
      const b = data && data['ISBN:' + isbn];
      if (b && b.title) {
        const cover = b.cover || {};
        return {
          isbn13: isbn.length === 13 ? isbn : '',
          isbn10: isbn.length === 10 ? isbn : '',
          title: clean(b.title),
          subtitle: clean(b.subtitle),
          author: clean((b.authors || []).map((a) => a.name).join(', ')),
          publisher: clean((b.publishers || []).map((p) => p.name).join(', ')),
          publish_year: year4(b.publish_date),
          pages: b.number_of_pages || null,
          price: null,
          cover_url: cover.large || cover.medium || cover.small || '',
          category: clean(((b.subjects || [])[0] || {}).name),
          source: 'openlibrary',
        };
      }
    } catch (e) { /* 继续尝试搜索接口 */ }

    // 搜索接口兜底（覆盖更多中文版本）
    const s = await getJson('https://openlibrary.org/search.json?q=isbn:' + encodeURIComponent(isbn) +
      '&fields=title,subtitle,author_name,publisher,first_publish_year,number_of_pages_median,cover_i&limit=1');
    const d = (s.docs || [])[0];
    if (!d || !d.title) return null;
    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
      title: clean(d.title),
      subtitle: clean(d.subtitle),
      author: clean((d.author_name || []).join(', ')),
      publisher: clean((d.publisher || []).slice(0, 2).join(', ')),
      publish_year: d.first_publish_year || '',
      pages: d.number_of_pages_median || null,
      price: null,
      cover_url: d.cover_i ? 'https://covers.openlibrary.org/b/id/' + d.cover_i + '-L.jpg' : '',
      category: '',
      source: 'openlibrary',
    };
  }

  const PROVIDERS = [
    { key: 'google', label: 'Google Books', run: googleBooks },
    { key: 'openlibrary', label: 'Open Library', run: openLibrary },
  ];

  // 自建中转地址（Cloudflare Worker，部署后填此处）；留空则只用后面的直连源
  const PROXY_BASE = '';

  const SOURCE_LABEL = {
    douban: '豆瓣',
    google: 'Google Books',
    gdata: 'Google Books',
    openlibrary: 'Open Library',
    nlc: '国家图书馆',
    dangdang: '当当网',
  };

  // 走自建中转：可拿到豆瓣中文数据（豆瓣不允许浏览器跨域直读）
  async function viaProxy(isbn) {
    if (!PROXY_BASE) return null;
    const data = await getJson(PROXY_BASE.replace(/\/+$/, '') + '/?isbn=' + encodeURIComponent(isbn));
    if (data && data.ok && data.book && data.book.title) {
      return { book: data.book, source: data.source || 'proxy' };
    }
    return null;
  }

  /* ================= 原生环境专属：绕过 CORS 直连国内书源 ================= */

  const isNativeEnv = () =>
    !!(window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === 'function' &&
      window.Capacitor.isNativePlatform());

  // 拉取 HTML 文本：优先直接调用 CapacitorHttp，回退到（已被原生接管跨域的）fetch。
  // 仅在原生环境下调用。
  async function nativeText(url) {
    const C = window.Capacitor;
    const Http = C && C.Plugins && C.Plugins.CapacitorHttp;
    const headers = {
      Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
      'User-Agent': 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Mobile Safari/537.36',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    };

    if (Http && typeof Http.get === 'function') {
      const res = await Http.get({
        url,
        headers,
        responseType: 'text',
        connectTimeout: TIMEOUT_MS,
        readTimeout: TIMEOUT_MS,
      });
      if (res && res.status >= 200 && res.status < 400) {
        return typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
      }
      return '';
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers, signal: ctrl.signal });
      return res.ok ? await res.text() : '';
    } finally {
      clearTimeout(timer);
    }
  }

  const stripTags = (s) => clean(String(s == null ? '' : s).replace(/<[^>]*>/g, ' '));
  const decodeEntities = (s) => String(s == null ? '' : s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));

  // 按“标签：值”从 HTML 中提取字段（适用于国图 OPAC 等表格式页面）
  function fieldByLabel(html, labels) {
    const text = html.replace(/[\r\n]+/g, ' ');
    for (const label of labels) {
      const re = new RegExp(label + '\\s*[:：]?\\s*(?:<[^>]*>\\s*)*([^<>\\n]{1,80})', 'i');
      const m = text.match(re);
      if (m && m[1]) {
        const v = decodeEntities(stripTags(m[1]));
        if (v) return v;
      }
    }
    return '';
  }

  // —— 国家图书馆 OPAC（http://，依赖 Android usesCleartextTraffic）——
  async function nlcOpac(isbn) {
    const url = 'http://opac.nlc.cn/F?func=find-b&find_code=ISB&request=' +
      encodeURIComponent(isbn) + '&local_base=NLC01';
    const html = await nativeText(url);
    if (!html) return null;

    const title = fieldByLabel(html, ['书名', '正题名', '题名', '题名/责任者']);
    if (!title) return null;

    const priceStr = fieldByLabel(html, ['定价', '价格']);
    const priceM = priceStr.match(/[\d.]+/);

    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
      title,
      subtitle: '',
      author: fieldByLabel(html, ['著者', '作者', '责任者']),
      publisher: fieldByLabel(html, ['出版社', '出版者', '出版发行']),
      publish_year: year4(fieldByLabel(html, ['出版年', '出版时间', '出版日期'])),
      pages: null,
      price: priceM ? Number(priceM[0]) : null,
      cover_url: '',
      category: fieldByLabel(html, ['中图分类号', '分类号']),
      source: 'nlc',
    };
  }

  // —— 当当网搜索页（http://，依赖 Android usesCleartextTraffic）——
  async function dangdang(isbn) {
    const url = 'http://search.dangdang.com/?key=' + encodeURIComponent(isbn) + '&act=input';
    const html = await nativeText(url);
    if (!html) return null;

    // 书名：优先商品名块的 a[title]
    const titleM =
      html.match(/<p class="name">[\s\S]*?<a[^>]*title="([^"]+)"/i) ||
      html.match(/<a[^>]*title="([^"]{2,60})"[^>]*class="pic"/i);
    const title = titleM ? decodeEntities(stripTags(titleM[1])) : '';
    if (!title) return null;

    let author = '', publisher = '', year = '', price = null, category = '';

    // 作者 / 出版社 / 出版时间 位于 <p class="search_book_author">
    const authM = html.match(/<p class="search_book_author">([\s\S]*?)<\/p>/i);
    if (authM) {
      const block = authM[1];
      const aM = block.match(/<a[^>]*>([\s\S]*?)<\/a>/i);
      if (aM) author = decodeEntities(stripTags(aM[1]));
      const spans = (block.match(/<span[^>]*>([\s\S]*?)<\/span>/gi) || [])
        .map((s) => decodeEntities(stripTags(s)))
        .filter(Boolean);
      const y = spans.map((s) => year4(s)).find(Boolean);
      if (y) year = y;
      publisher = spans.find((s) => s && s !== author && !year4(s)) || '';
    }

    // 定价
    const priceM =
      html.match(/<span class="search_now_price">[^0-9]*([\d.]+)/i) ||
      html.match(/class="price[^"]*"[^>]*>[^0-9¥]*¥?\s*([\d.]+)/i);
    if (priceM) price = Number(priceM[1]);

    // 中图分类号（多数搜索结果页不含，尽力而为）
    const catM = stripTags(html).match(/中图分类号\s*[:：]?\s*([A-Za-z][A-Za-z0-9.\-/]{0,14})/);
    if (catM) category = clean(catM[1]);

    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
      title,
      subtitle: '',
      author,
      publisher,
      publish_year: year,
      pages: null,
      price,
      cover_url: '',
      category,
      source: 'dangdang',
    };
  }

  const NATIVE_SOURCES = [
    { key: 'nlc', label: '国家图书馆', run: nlcOpac },
    { key: 'dangdang', label: '当当网', run: dangdang },
  ];

  // 结果打分：中文标题优先，其次信息完整度
  function score(b) {
    let s = 0;
    if (hasCjk(b.title)) s += 100;
    if (b.cover_url) s += 20;
    if (b.author) s += 8;
    if (b.publisher) s += 4;
    if (b.price) s += 6;
    if (b.category) s += 3;
    if (b.pages) s += 3;
    if (b.publish_year) s += 2;
    return s;
  }

  async function lookup(isbn) {
    const key = String(isbn || '').toUpperCase().replace(/[^0-9X]/g, '');
    if (key.length !== 10 && key.length !== 13) {
      return { book: null, source: null, errors: ['ISBN 长度不正确'] };
    }

    const errors = [];

    // 0) 第一优先级：自建中转（豆瓣中文数据最准）
    try {
      const p = await viaProxy(key);
      if (p) return { book: p.book, source: p.source, errors };
    } catch (e) {
      errors.push('中转：' + (e && e.name === 'AbortError' ? '请求超时' : (e && e.message) || '不可达'));
    }

    // 1) 直连源兜底：两个源并行查询
    const settled = await Promise.all(PROVIDERS.map((p) => p.run(key).catch((e) => {
      errors.push(p.label + '：' + (e && e.name === 'AbortError' ? '请求超时' : (e && e.message) || '不可达'));
      return null;
    })));

    const candidates = settled
      .map((book, i) => (book && book.title ? { book, source: PROVIDERS[i].key } : null))
      .filter(Boolean);

    if (candidates.length) {
      candidates.sort((a, b) => score(b.book) - score(a.book));
      const best = candidates[0];
      // 用另一个源的封面补全
      if (!best.book.cover_url) {
        const withCover = candidates.find((c) => c.book.cover_url);
        if (withCover) best.book.cover_url = withCover.book.cover_url;
      }
      return { book: best.book, source: best.source, errors };
    }

    // 2) 原生环境兜底：直连国图 OPAC + 当当网（绕过跨域，中文数据更全）
    if (isNativeEnv()) {
      const nres = await Promise.all(NATIVE_SOURCES.map((s) => s.run(key).catch((e) => {
        errors.push(s.label + '：' + (e && e.name === 'AbortError' ? '请求超时' : (e && e.message) || '不可达'));
        return null;
      })));
      const nc = nres
        .map((book, i) => (book && book.title ? { book, source: NATIVE_SOURCES[i].key } : null))
        .filter(Boolean);
      if (nc.length) {
        nc.sort((a, b) => score(b.book) - score(a.book));
        return { book: nc[0].book, source: nc[0].source, errors };
      }
    }

    return { book: null, source: null, errors };
  }

  window.BookLookup = { lookup, PROVIDERS, SOURCE_LABEL };
})();
