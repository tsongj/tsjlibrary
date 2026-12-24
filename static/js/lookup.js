/* 图书信息查询：优先走自建中转（Cloudflare Worker，可拿豆瓣中文数据），
 * 中转不可用时直连 Google Books API + Open Library；
 * 多源择优：优先标题含中文的结果，避免国内书显示成英文；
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

  // 自建中转地址（Cloudflare Worker，部署后填此处）；留空则只用上面的直连源
  const PROXY_BASE = '';

  const SOURCE_LABEL = { douban: '豆瓣', google: 'Google Books', gdata: 'Google Books', openlibrary: 'Open Library' };

  // 走自建中转：可拿到豆瓣中文数据（豆瓣不允许浏览器跨域直读）
  async function viaProxy(isbn) {
    if (!PROXY_BASE) return null;
    const data = await getJson(PROXY_BASE.replace(/\/+$/, '') + '/?isbn=' + encodeURIComponent(isbn));
    if (data && data.ok && data.book && data.book.title) {
      return { book: data.book, source: data.source || 'proxy' };
    }
    return null;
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

  // 两个源并行查询，择优返回 { book, source, errors }
  async function lookup(isbn) {
    const key = String(isbn || '').toUpperCase().replace(/[^0-9X]/g, '');
    if (key.length !== 10 && key.length !== 13) {
      return { book: null, source: null, errors: ['ISBN 长度不正确'] };
    }

    const errors = [];

    // 0) 优先走自建中转（豆瓣中文数据最准）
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
    if (!candidates.length) return { book: null, source: null, errors };

    candidates.sort((a, b) => score(b.book) - score(a.book));
    const best = candidates[0];
    // 用另一个源的封面补全
    if (!best.book.cover_url) {
      const withCover = candidates.find((c) => c.book.cover_url);
      if (withCover) best.book.cover_url = withCover.book.cover_url;
    }
    return { book: best.book, source: best.source, errors };
  }

  window.BookLookup = { lookup, PROVIDERS, SOURCE_LABEL };
})();
