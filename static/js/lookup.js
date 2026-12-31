/* 图书信息查询（手机原生 / 网页双端 - 完整修复版） */
(function () {
  const REQ_TIMEOUT = 1800;
  const TOTAL_TIMEOUT = 2000;

  const UA =
    'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/122.0.0.0 Mobile Safari/537.36';

  const BASE_HEADERS = {
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    'User-Agent': UA,
  };

  /* ------------------------- 通用小工具 ------------------------- */
  const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  const year4 = (v) => { const m = String(v || '').match(/(18|19|20)\d{2}/); return m ? m[0] : ''; };
  const hasCjk = (s) => /[\u4e00-\u9fff]/.test(String(s || ''));
  const stripTags = (s) => clean(String(s == null ? '' : s).replace(/<[^>]*>/g, ' '));
  const decodeEntities = (s) => String(s == null ? '' : s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&yen;/gi, '¥')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));

  const https = (u) => {
    u = clean(u);
    if (!u) return '';
    if (u.indexOf('//') === 0) return 'https:' + u;
    return u.replace(/^http:\/\//i, 'https://');
  };

  const isNativeEnv = () =>
    !!(window.Capacitor &&
      (typeof window.Capacitor.isNativePlatform === 'function'
        ? window.Capacitor.isNativePlatform()
        : window.Capacitor.isNative));

  function getNativeHttpPlugin() {
    if (!window.Capacitor || !window.Capacitor.Plugins) return null;
    return window.Capacitor.Plugins.CapacitorHttp || window.Capacitor.Plugins.Http || null;
  }

  function base64ToBytes(b64) {
    const bin = atob(String(b64).replace(/\s+/g, ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function decodeBytes(bytes, contentType) {
    const m = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '');
    let cs = m ? m[1].toLowerCase() : 'utf-8';
    if (/gb2312|gbk|gb_2312|gb18030/i.test(cs)) cs = 'gb18030';
    for (const name of [cs, 'utf-8', 'gb18030']) {
      try { return new TextDecoder(name).decode(bytes); } catch (e) {}
    }
    return '';
  }

  function headerOf(headers, name) {
    if (!headers) return '';
    const lower = String(name).toLowerCase();
    for (const k in headers) {
      if (String(k).toLowerCase() === lower) {
        const v = headers[k];
        return Array.isArray(v) ? String(v[0] || '') : String(v == null ? '' : v);
      }
    }
    return '';
  }

  /* ------------------------- 统一 HTTP 请求 ------------------------- */
  async function nativeGet(url, extraHeaders, expectJson) {
    const headers = Object.assign({}, BASE_HEADERS, extraHeaders || {});
    const Http = getNativeHttpPlugin();

    if (isNativeEnv() && Http && typeof Http.get === 'function') {
      try {
        const res = await Http.get({
          url,
          headers,
          responseType: expectJson ? 'json' : 'arraybuffer',
          connectTimeout: REQ_TIMEOUT,
          readTimeout: REQ_TIMEOUT,
        });
        const contentType = headerOf(res && res.headers, 'content-type');
        const data = res && res.data;
        let body = '';
        if (typeof data === 'object' && data !== null) {
          body = JSON.stringify(data);
        } else if (typeof data === 'string') {
          if (!expectJson && /^[A-Za-z0-9+/=\r\n]+$/.test(data) && data.length > 60) {
            try {
              body = decodeBytes(base64ToBytes(data), contentType);
            } catch (e) {
              body = data;
            }
          } else {
            body = data;
          }
        }
        return { status: (res && res.status) || 0, contentType, body };
      } catch (e) {
        const m = clean(e && (e.message || e.errorMessage || String(e)));
        throw new Error(/timeout|timed out|SocketTimeout/i.test(m) ? '超时' : ('原生错:' + m));
      }
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT);
    try {
      const resp = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
      const contentType = resp.headers.get('content-type') || '';
      const buf = await resp.arrayBuffer();
      return { status: resp.status, contentType, body: decodeBytes(new Uint8Array(buf), contentType) };
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('超时');
      throw new Error('网络/跨域拦截');
    } finally {
      clearTimeout(timer);
    }
  }

  async function getJson(url, headers) {
    const r = await nativeGet(url, headers, true);
    if (r.status < 200 || r.status >= 400) throw new Error('HTTP ' + r.status);
    try { return JSON.parse(r.body); } catch (e) { throw new Error('非JSON响应'); }
  }
  /* --------------- 源 1：豆瓣移动端搜索接口 (直出JSON) --------------- */
  async function doubanMobile(isbn) {
    const host = 'https://' + 'https://douban.com';
    const q = encodeURIComponent(isbn);
    const url = host + '/rexxar/api/v2/search?q=' + q + '&type=book';
    const data = await getJson(url, {
      Referer: host + '/search/?query=' + q + '&type=book',
      Accept: 'application/json, text/plain, */*',
    });
    const items = (data && data.subjects && data.subjects.items) || (data && data.items) || [];
    const target = items.find((x) => (x.target_type === 'book' || (x.target && x.target.title))) || items[0];
    const b = target && (target.target || target);
    if (!b || !b.title) throw new Error('未收录');

    const sub = clean(b.card_subtitle || '');
    const parts = sub.split('/').map((s) => clean(s));
    let author = '', publisher = '', year = '', price = null;
    for (const p of parts) {
      if (!year && /(19|20)\d{2}/.test(p)) {
        year = year4(p);
      } else if (!publisher && /(出版社|出版公司|书店|印书馆|出版集团)/.test(p)) {
        publisher = p;
      } else if (price == null && /\d+(\.\d+)?\s*元?$/.test(p) && !/^\d{4}$/.test(p)) {
        const pm = p.match(/\d+(?:\.\d+)?/);
        if (pm) price = Number(pm[0]);
      } else if (!author && p && !/^\d/.test(p)) {
        author = p;
      }
    }

    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
      title: clean(b.title),
      subtitle: '',
      author,
      publisher,
      publish_year: year,
      pages: null,
      price,
      cover_url: https((b.cover_url || (b.pic && (b.pic.large || b.pic.normal)) || '')),
      category: '',
      source: 'douban',
    };
  }

  /* --------------- 源 2：当当移动版搜索接口 (覆盖教辅) --------------- */
  async function dangdangMobile(isbn) {
    const host = 'https://' + 'https://dangdang.com';
    const q = encodeURIComponent(isbn);
    const url = host + '/search_ajax.php?keyword=' + q + '&act=input';
    const data = await getJson(url, {
      Referer: host + '/search.php?keyword=' + q,
      Accept: 'application/json, text/javascript, */*; q=0.01',
    });
    const list = (data && data.products) || [];
    const p = list[0];
    if (!p || !p.name) throw new Error('未收录');

    const rawTitle = clean(decodeEntities(stripTags(p.name))).replace(/【[^】]*】/g, ' ');
    const author = clean(decodeEntities(stripTags(p.authorname || '')));
    const publisher = clean(decodeEntities(stripTags(p.publisher || '')));
    const price = p.original_price ? Number(p.original_price) : (p.price ? Number(p.price) : null);

    let title = rawTitle;
    if (author) title = title.split(author).join(' ');
    if (publisher) title = title.split(publisher).join(' ');
    title = clean(title.replace(/(正版|包邮|自营|现货|速发|新华书店|旗舰店)/g, ' ')) || rawTitle;

    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
      title,
      subtitle: '',
      author,
      publisher,
      publish_year: year4(p.publish_date || ''),
      pages: null,
      price: Number.isFinite(price) ? price : null,
      cover_url: https(p.image_url || ''),
      category: '',
      source: 'dangdang',
    };
  }

  /* --------------- 源 3：孔夫子旧书网检索 (老版教辅/奥数书) --------------- */
  async function kongfz(isbn) {
    const host = 'https://' + 'https://kongfz.com';
    const q = encodeURIComponent(isbn);
    const url = host + '/product_result/?key=' + q + '&status=0';
    const r = await nativeGet(url, { Referer: host + '/' }, false);
    if (r.status < 200 || r.status >= 400) throw new Error('HTTP ' + r.status);
    const html = r.body || '';

    const titleM = html.match(/class=["']title["'][^>]*>[\s\S]{0,120}?<a[^>]*>([\s\S]*?)<\/a>/i) ||
                   html.match(/<a[^>]*class=["'][^"']*item-title[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
    const title = titleM ? clean(decodeEntities(stripTags(titleM[1]))) : '';
    if (!title) throw new Error('未收录');

    const authorM = html.match(/作者[：:]\s*([^<\n]{1,40})/);
    const pubM = html.match(/出版社[：:]\s*([^<\n]{2,40})/);
    const yearM = html.match(/出版时间[：:]\s*((?:19|20)\d{2})/);

    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
      title,
      subtitle: '',
      author: authorM ? clean(decodeEntities(authorM[1])) : '',
      publisher: pubM ? clean(decodeEntities(pubM[1])) : '',
      publish_year: yearM ? yearM[1] : '',
      pages: null,
      price: null,
      cover_url: '',
      category: '',
      source: 'kongfz',
    };
  }

  /* --------------- 源 4 & 5：Google Books & Open Library --------------- */
  async function googleBooks(isbn) {
    const host = 'https://' + 'https://googleapis.com';
    const url = host + '/books/v1/volumes?q=isbn:' + encodeURIComponent(isbn);
    const data = await getJson(url);
    const items = data.items || [];
    if (!items.length) throw new Error('未收录');
    const it = items.find((x) => hasCjk((x.volumeInfo || {}).title)) || items[0];
    const v = it.volumeInfo || {};
    const links = v.imageLinks || {};
    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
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

  async function openLibrary(isbn) {
    const host = 'https://' + 'openlibrary.org';
    const url = host + '/api/books?bibkeys=ISBN:' + encodeURIComponent(isbn) + '&format=json&jscmd=data';
    const data = await getJson(url);
    const b = data && data['ISBN:' + isbn];
    if (!b || !b.title) throw new Error('未收录');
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
      category: '',
      source: 'openlibrary',
    };
  }

  const SOURCE_PRIO = { douban: 35, dangdang: 30, kongfz: 25, google: 10, openlibrary: 5 };
  function score(b, key) {
    let s = SOURCE_PRIO[key] || 0;
    if (hasCjk(b.title)) s += 100;
    if (b.cover_url) s += 20;
    if (b.author) s += 8;
    if (b.publisher) s += 6;
    if (b.price) s += 6;
    if (b.publish_year) s += 4;
    return s;
  }

  const SOURCE_LABEL = {
    douban: '豆瓣',
    dangdang: '当当',
    kongfz: '孔夫子',
    google: 'Google',
    openlibrary: 'OpenLib',
  };

  async function doLookup(isbn, errors) {
    const srcs = [
      { key: 'douban', label: '豆瓣', run: doubanMobile },
      { key: 'dangdang', label: '当当', run: dangdangMobile },
      { key: 'kongfz', label: '孔夫子', run: kongfz },
      { key: 'google', label: 'Google', run: googleBooks },
      { key: 'openlibrary', label: 'OpenLib', run: openLibrary },
    ];

    const settled = await Promise.all(srcs.map((s) =>
      Promise.resolve()
        .then(() => s.run(isbn))
        .then((book) => ({ s, book }), (e) => ({ s, err: (e && e.message) || '失败' }))
    ));

    const cands = [];
    for (const r of settled) {
      if (r.book && r.book.title) {
        r.book.source = r.s.key;
        cands.push({ book: r.book, key: r.s.key });
      } else {
        errors.push(r.s.label + ':' + (r.err || '空'));
      }
    }

    if (!cands.length) return { book: null, source: null };

    cands.sort((a, b) => score(b.book, b.key) - score(a.book, a.key));
    const best = cands[0];
    if (!best.book.cover_url) {
      const wc = cands.find((c) => c.book.cover_url);
      if (wc) best.book.cover_url = wc.book.cover_url;
    }
    if (!best.book.author) {
      const wa = cands.find((c) => c.book.author);
      if (wa) best.book.author = wa.book.author;
    }
    if (!best.book.publisher) {
      const wp = cands.find((c) => c.book.publisher);
      if (wp) best.book.publisher = wp.book.publisher;
    }
    return { book: best.book, source: best.key };
  }

  async function lookup(isbn) {
    const key = String(isbn || '').toUpperCase().replace(/[^0-9X]/g, '');
    if (key.length !== 10 && key.length !== 13) {
      return { book: null, source: null, errors: ['ISBN 长度不正确'] };
    }

    const errors = [];
    const work = doLookup(key, errors).catch((e) => {
      errors.push('异常:' + ((e && e.message) || e));
      return { book: null, source: null };
    });

    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        errors.push('总超时(' + (TOTAL_TIMEOUT / 1000) + 's)');
        resolve({ book: null, source: null });
      }, TOTAL_TIMEOUT);
    });

    let r;
    try {
      r = await Promise.race([work, timeout]);
    } finally {
      clearTimeout(timer);
    }

    return { book: (r && r.book) || null, source: (r && r.source) || null, errors: errors.slice() };
  }

  window.BookLookup = { lookup, SOURCE_LABEL, REQ_TIMEOUT, TOTAL_TIMEOUT, nativeGet };
})();
