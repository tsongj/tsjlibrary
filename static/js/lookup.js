/* 图书信息查询（手机原生 / 网页双端）
 *
 * 设计目标：
 *  1) 绝不无限等待：单个 HTTP 请求 4.5 秒超时；整轮查询 8 秒硬上限，
 *     到点一定返回（调用方 scan-app.js 还会再兜一层，保证 UI 不卡在「联网查询中」）。
 *  2) 原生端显式调用 CapacitorHttp（绕过 WebView 的 CORS / CSP 拦截），并按
 *     响应头 charset 自行解码。
 *     ★ 关键：Capacitor Android 的 readStreamAsString() 用 new InputStreamReader(in)
 *       不带 charset，即按 UTF-8 解码；而当当搜索页是 gb2312，直接取 text 会乱码。
 *       因此这里统一用 responseType:'arraybuffer' 取原始字节，再用 TextDecoder 解码。
 *  3) 手机直连国内书库：当当网(主力) → 国家图书馆 OPAC(带中图分类号) → 豆瓣读书；
 *     Google Books / Open Library 作最后兜底（网页端只有这两个可用）。
 *  4) 全部未命中时，返回每个源的真实状态（HTTP 状态码 / 超时 / 未匹配到标题），
 *     由页面底部「诊断提示条」展示。
 */
(function () {
  const REQ_TIMEOUT = 4500;   // 单个 HTTP 请求超时（毫秒）
  const TOTAL_TIMEOUT = 8000; // 整轮查询硬上限（毫秒）

  const UA =
    'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
    'Chrome/120.0.0.0 Mobile Safari/537.36';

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

  // 取 HTML 标签的属性值（兼容单/双引号）
  const attrOf = (tag, name) => {
    const m = String(tag || '').match(new RegExp(name + "\\s*=\\s*(['\"])([\\s\\S]*?)\\1", 'i'));
    return m ? decodeEntities(m[2]) : '';
  };

  const isNativeEnv = () =>
    !!(window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === 'function' &&
      window.Capacitor.isNativePlatform());

  /* --------------------- 字节读取 & 字符集解码 --------------------- */
  function base64ToBytes(b64) {
    const bin = atob(String(b64).replace(/\s+/g, ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function toBytes(data) {
    if (!data) return null;
    if (data instanceof Uint8Array) return data;
    if (typeof ArrayBuffer !== 'undefined' && data instanceof ArrayBuffer) return new Uint8Array(data);
    if (typeof data === 'string') { try { return base64ToBytes(data); } catch (e) { return null; } }
    return null;
  }

  function charsetOf(contentType) {
    const m = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '');
    return m ? m[1].toLowerCase() : '';
  }

  // 按响应头 charset 解码；gb2312/gbk 统一用 gb18030（超集）解码
  function decodeBytes(bytes, contentType) {
    let cs = charsetOf(contentType) || 'utf-8';
    if (/gb2312|gbk|gb_2312|gb18030/i.test(cs)) cs = 'gb18030';
    for (const name of [cs, 'gb18030', 'utf-8']) {
      try { return new TextDecoder(name).decode(bytes); } catch (e) { /* 试下一个 */ }
    }
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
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

  const isTimeoutMsg = (m) => /timeout|timed out|ERR_TIMED_OUT|SocketTimeout|aborted/i.test(String(m || ''));

  /* ------------------------------------------------------------------
   * 统一 GET 请求：nativeGet(url, headers) => { status, contentType, body }
   *  - 原生环境：直接调用 window.Capacitor.Plugins.CapacitorHttp.get(...)，
   *    不走 fetch 的「自动拦截」（部分安卓 WebView 拦截会失效或返回空体）。
   *  - 网页环境：带 AbortController 的 fetch 回退（4.5 秒超时）。
   *  - 网络失败 / 超时 => throw Error，message 直接用于诊断提示条。
   * ------------------------------------------------------------------ */
  async function nativeGet(url, extraHeaders) {
    const headers = Object.assign({}, BASE_HEADERS, extraHeaders || {});
    const Http = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorHttp;

    if (isNativeEnv() && Http && typeof Http.get === 'function') {
      let res;
      try {
        res = await Http.get({
          url,
          headers,
          responseType: 'arraybuffer',     // 取原始字节，自行按 charset 解码
          connectTimeout: REQ_TIMEOUT,
          readTimeout: REQ_TIMEOUT,
        });
      } catch (e) {
        const m = clean(e && (e.message || e.errorMessage || String(e)));
        throw new Error(isTimeoutMsg(m) ? '超时' : ('请求失败(' + m + ')'));
      }

      const contentType = headerOf(res && res.headers, 'content-type');
      const data = res && res.data;
      let body = '';
      if (typeof data === 'string') {
        const bytes = toBytes(data);
        body = bytes ? decodeBytes(bytes, contentType) : data;
      } else if (data != null && typeof data === 'object') {
        // 响应头是 application/json 时，Capacitor 会直接返回已解析的对象
        body = JSON.stringify(data);
      }
      return { status: (res && res.status) || 0, contentType, body };
    }

    // 网页端回退
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQ_TIMEOUT);
    try {
      const resp = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
      const contentType = resp.headers.get('content-type') || '';
      const buf = await resp.arrayBuffer();
      return { status: resp.status, contentType, body: decodeBytes(new Uint8Array(buf), contentType) };
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('超时');
      throw new Error('网络不可达');
    } finally {
      clearTimeout(timer);
    }
  }

  async function getJson(url, headers) {
    const r = await nativeGet(url, headers);
    if (r.status < 200 || r.status >= 400) throw new Error('HTTP ' + r.status);
    try { return JSON.parse(r.body); } catch (e) { throw new Error('HTTP ' + r.status + ' 返回非 JSON'); }
  }

  function ensureHtml(r) {
    if (r.status < 200 || r.status >= 400) throw new Error('HTTP ' + r.status);
    return r.body || '';
  }

  /* ------------------------- 源 1：当当网 -------------------------
   * 覆盖率最高，教材 / 教辅 / 新旧书基本都能命中。
   * 搜索页为 gb2312 编码（已在 nativeGet 中处理）。
   */
  async function dangdang(isbn) {
    const url = 'https://search.dangdang.com/?key=' + encodeURIComponent(isbn) + '&act=input';
    const r = await nativeGet(url, { Referer: 'https://search.dangdang.com/' });
    const html = ensureHtml(r);

    // 第一条商品的图片链接（dd_name="单品图片" 在结果中按顺序出现，第一条即最优匹配）
    let raw = '';
    let cover = '';
    const picTag = html.match(/<a\b[^>]*dd_name=["']单品图片["'][^>]*>/i);
    if (picTag) {
      raw = attrOf(picTag[0], 'title');
      const region = html.slice(html.search(/dd_name=["']单品图片["']/i), html.search(/dd_name=["']单品图片["']/i) + 900);
      const img = region.match(/<img\b[^>]*>/i);
      if (img) cover = attrOf(img[0], 'data-original') || attrOf(img[0], 'src') || '';
    }
    // 兜底：直接取标题块的 a[title]
    if (!raw) {
      const nameM = html.match(/<p\b[^>]*class=["']name["'][^>]*>([\s\S]*?)<\/p>/i);
      if (nameM) {
        const a = nameM[1].match(/<a\b[^>]*>/i);
        raw = a ? attrOf(a[0], 'title') : stripTags(nameM[1]);
      }
    }
    if (!clean(raw)) throw new Error('HTTP ' + r.status + ' 未匹配到标题');

    // 作者 / 出版社 / 出版时间：位于 <p class="search_book_author">
    const blockM = html.match(/<p\b[^>]*class=["']search_book_author["'][^>]*>([\s\S]*?)<\/p>/i);
    const block = blockM ? blockM[1] : '';
    const ddTitle = (name) => {
      const m =
        block.match(new RegExp("dd_name\\s*=\\s*['\"]" + name + "['\"][^>]*title\\s*=\\s*['\"]([^'\"]*)['\"]", 'i')) ||
        block.match(new RegExp("title\\s*=\\s*['\"]([^'\"]*)['\"][^>]*dd_name\\s*=\\s*['\"]" + name + "['\"]", 'i'));
      return m ? decodeEntities(m[1]) : '';
    };
    let author = clean(ddTitle('单品作者').replace(/[\s,，]*(著|编著|编|译|主编|著者|等)+$/g, ''));
    const publisher = clean(ddTitle('单品出版社'));
    const year = (block.match(/(18|19|20)\d{2}/) || [''])[0];

    // 定价：优先「定价」(search_pre_price)，其次「售价」(search_now_price)
    const preM = html.match(/<span\b[^>]*class=["']search_pre_price["'][^>]*>[\s\S]{0,30}?(\d+(?:\.\d+)?)/i);
    const nowM = html.match(/<span\b[^>]*class=["']search_now_price["'][^>]*>[\s\S]{0,30}?(\d+(?:\.\d+)?)/i);
    const pm = preM || nowM;
    const price = pm ? Number(pm[1]) : null;

    // 书名清理：去掉【正版包邮】等营销词，并剔除拼接进来的作者 / 出版社
    let title = clean(decodeEntities(raw)).replace(/【[^】]*】/g, ' ');
    if (author) title = title.split(author).join(' ');
    if (publisher) title = title.split(publisher).join(' ');
    title = title
      .replace(/(正版|包邮|自营|现货|速发|旧书|二手|保证质量|单本而非一套|电子发票|速开发票|优质售后|支持7天无理由退换|新华书店|旗舰店|专营店)/g, ' ')
      .replace(/[\s·]*(著|编著|主编|编|译|著者)(?=\s|$)/g, ' ')
      .replace(/^[\s,，、/|·\-]+|[\s,，、/|·\-]+$/g, '');
    title = clean(title) || clean(decodeEntities(raw));

    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
      title,
      subtitle: '',
      author,
      publisher,
      publish_year: year,
      pages: null,
      price: Number.isFinite(price) ? price : null,
      cover_url: https(cover),
      category: '',
      source: 'dangdang',
    };
  }

  /* --------------- 源 2：国家图书馆 OPAC（含中图分类号） --------------- */
  // 按“标签：值”从表格式页面提取字段
  function fieldByLabel(html, labels) {
    const text = String(html || '').replace(/[\r\n\t]+/g, ' ');
    for (const label of labels) {
      const re = new RegExp(label + '\\s*[:：]?\\s*(?:<[^>]*>\\s*)*([^<>]{1,120})', 'i');
      const m = text.match(re);
      if (m && clean(m[1])) return clean(decodeEntities(m[1]));
    }
    return '';
  }

  function nlcTitleFallback(html) {
    const m =
      html.match(/class=["']find_acc["'][^>]*>([\s\S]*?)<\/a>/i) ||
      html.match(/<a\b[^>]*doc_number=\d+[^>]*>([\s\S]*?)<\/a>/i);
    return m ? clean(decodeEntities(stripTags(m[1]))) : '';
  }

  async function nlcOpac(isbn) {
    const url = 'http://opac.nlc.cn/F?func=find-b&find_code=ISB&request=' +
      encodeURIComponent(isbn) + '&local_base=NLC01';
    let r;
    try {
      r = await nativeGet(url, { Referer: 'http://opac.nlc.cn/' });
    } catch (e) {
      throw new Error(e && e.message === '网络不可达' ? '超时/不可达' : ((e && e.message) || '不可达'));
    }
    const html = ensureHtml(r);

    const title = fieldByLabel(html, ['题名与责任者', '正题名', '题名', '书名']) || nlcTitleFallback(html);
    if (!title) throw new Error('HTTP ' + r.status + ' 未匹配到标题');

    const pubInfo = fieldByLabel(html, ['出版发行项', '出版发行', '出版信息']);
    let publisher = fieldByLabel(html, ['出版社', '出版者', '出版单位']);
    if (!publisher && pubInfo) {
      const m = pubInfo.match(/([^,，;；:：\s]{2,30}?(?:出版社|出版公司|出版集团))/);
      if (m) publisher = m[1];
    }
    const priceStr = fieldByLabel(html, ['定价', '价格']);
    const priceM = priceStr.match(/\d+(?:\.\d+)?/);

    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
      title,
      subtitle: '',
      author: fieldByLabel(html, ['著者', '主要责任者', '责任者', '作者']),
      publisher,
      publish_year: year4(pubInfo) || year4(fieldByLabel(html, ['出版年', '出版时间', '出版日期'])),
      pages: null,
      price: priceM ? Number(priceM[0]) : null,
      cover_url: '',
      category: fieldByLabel(html, ['中图分类号', '分类号', '中图法分类号']),
      source: 'nlc',
    };
  }

  /* ------------------------- 源 3：豆瓣读书 ------------------------- */
  async function douban(isbn) {
    const url = 'https://book.douban.com/isbn/' + encodeURIComponent(isbn) + '/';
    const r = await nativeGet(url, { Referer: 'https://book.douban.com/' });
    const html = ensureHtml(r);

    if (/检测到有异常请求|禁止访问|没有权限|sec\.douban/.test(html)) {
      throw new Error('HTTP ' + r.status + ' 被反爬拦截');
    }
    const titleM = html.match(/<span\b[^>]*property=["']v:itemreviewed["'][^>]*>([\s\S]*?)<\/span>/i);
    const title = titleM ? clean(decodeEntities(stripTags(titleM[1]))) : '';
    if (!title) throw new Error('HTTP ' + r.status + ' 未匹配到标题');

    const infoM = html.match(/<div\b[^>]*id=["']info["'][^>]*>([\s\S]*?)<\/div>/i);
    const info = infoM ? infoM[1] : '';
    const field = (labels) => {
      for (const lb of labels) {
        const re = new RegExp(lb + '\\s*[:：]?\\s*(?:<[^>]*>\\s*)*([^<]{1,120})', 'i');
        const m = info.match(re);
        if (m && clean(m[1])) return clean(decodeEntities(m[1]));
      }
      return '';
    };

    const author = clean(field(['作者']).split('/')[0]);
    const priceStr = field(['定价']);
    const priceM = priceStr.match(/\d+(?:\.\d+)?/);
    let cover = '';
    const coverM = html.match(/<div\b[^>]*id=["']mainpic["'][^>]*>[\s\S]{0,400}?<img\b[^>]*>/i);
    if (coverM) cover = attrOf(coverM[0], 'src');

    return {
      isbn13: isbn.length === 13 ? isbn : '',
      isbn10: isbn.length === 10 ? isbn : '',
      title,
      subtitle: '',
      author,
      publisher: field(['出版社']),
      publish_year: year4(field(['出版年'])),
      pages: null,
      price: priceM ? Number(priceM[0]) : null,
      cover_url: https(cover),
      category: '',
      source: 'douban',
    };
  }

  /* ------------------ 源 4：Google Books（兜底） ------------------ */
  async function googleBooks(isbn) {
    const url = 'https://www.googleapis.com/books/v1/volumes?q=isbn:' +
      encodeURIComponent(isbn) + '&country=US&maxResults=20';
    const data = await getJson(url);
    const items = data.items || [];
    if (!items.length) return null;
    // 同一 ISBN 可能返回多个版本：优先选标题为中文的条目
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

  /* ---------------- 源 5：Open Library（兜底） ---------------- */
  async function openLibrary(isbn) {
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

  // 结果打分：中文标题优先，其次信息完整度；国内源同分优先
  const SOURCE_PRIO = { dangdang: 30, nlc: 30, douban: 25, google: 10, openlibrary: 5 };
  function score(b, key) {
    let s = SOURCE_PRIO[key] || 0;
    if (hasCjk(b.title)) s += 100;
    if (b.cover_url) s += 20;
    if (b.author) s += 8;
    if (b.publisher) s += 6;
    if (b.price) s += 6;
    if (b.category) s += 5;
    if (b.publish_year) s += 4;
    if (b.pages) s += 3;
    return s;
  }


  const SOURCE_LABEL = {
    dangdang: '当当',
    nlc: '国图',
    douban: '豆瓣',
    google: 'Google',
    openlibrary: 'OpenLib',
  };

  // 手机原生端：国内三源优先；网页端：只有海外两源可用（受 CORS 限制）
  function buildSources() {
    const cn = [
      { key: 'dangdang', label: '当当', run: dangdang },
      { key: 'nlc', label: '国图', run: nlcOpac },
      { key: 'douban', label: '豆瓣', run: douban },
    ];
    const intl = [
      { key: 'google', label: 'Google', run: googleBooks },
      { key: 'openlibrary', label: 'OpenLib', run: openLibrary },
    ];
    return isNativeEnv() ? cn.concat(intl) : intl;
  }

  async function doLookup(isbn, errors) {
    const srcs = buildSources();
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
      } else if (r.err) {
        errors.push(r.s.label + ': ' + r.err);
      } else {
        errors.push(r.s.label + ': HTTP 200 未匹配到标题');
      }
    }

    if (!cands.length) return { book: null, source: null };

    cands.sort((a, b) => score(b.book, b.key) - score(a.book, a.key));
    const best = cands[0];
    if (!best.book.cover_url) {
      const wc = cands.find((c) => c.book.cover_url);
      if (wc) best.book.cover_url = wc.book.cover_url;
    }
    if (!best.book.category) {
      const wcat = cands.find((c) => c.book.category);
      if (wcat) best.book.category = wcat.book.category;
    }
    return { book: best.book, source: best.key };
  }

  /* ------------------------------------------------------------------
   * lookup(isbn) => { book, source, errors }
   * 整轮查询 8 秒硬上限：无论成功 / 失败 / 超时都一定返回。
   * ------------------------------------------------------------------ */
  async function lookup(isbn) {
    const key = String(isbn || '').toUpperCase().replace(/[^0-9X]/g, '');
    if (key.length !== 10 && key.length !== 13) {
      return { book: null, source: null, errors: ['ISBN 长度不正确'] };
    }

    const errors = [];
    const work = doLookup(key, errors).catch((e) => {
      errors.push('查询异常: ' + ((e && e.message) || e));
      return { book: null, source: null };
    });

    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        errors.push('总超时: 等待超过 ' + (TOTAL_TIMEOUT / 1000) + ' 秒，已强制结束');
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
