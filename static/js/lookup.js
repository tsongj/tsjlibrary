/* 图书信息查询：纯前端直连免费公开接口
 * 1) Google Books API  2) Open Library API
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
    const url = 'https://openlibrary.org/api/books?bibkeys=ISBN:' + encodeURIComponent(isbn) +
      '&format=json&jscmd=data';
    const data = await getJson(url);
    const b = data && data['ISBN:' + isbn];
    if (!b) return null;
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

  const PROVIDERS = [
    { key: 'google', label: 'Google Books', run: googleBooks },
    { key: 'openlibrary', label: 'Open Library', run: openLibrary },
  ];

  // 依次尝试各数据源，返回 { book, source, errors }
  async function lookup(isbn) {
    const key = String(isbn || '').toUpperCase().replace(/[^0-9X]/g, '');
    if (key.length !== 10 && key.length !== 13) {
      return { book: null, source: null, errors: ['ISBN 长度不正确'] };
    }
    const errors = [];
    for (const p of PROVIDERS) {
      try {
        const book = await p.run(key);
        if (book && book.title) return { book, source: p.key, errors };
      } catch (e) {
        errors.push(p.label + '：' + (e && e.name === 'AbortError' ? '请求超时' : (e && e.message) || '不可达'));
      }
    }
    return { book: null, source: null, errors };
  }

  window.BookLookup = { lookup, PROVIDERS };
})();
