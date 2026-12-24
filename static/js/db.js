/* 本地数据层：IndexedDB（Dexie）—— 取代原 Python + SQLite 后端
 * 全部数据保存在手机浏览器本地，断网可用，支持数千本书。
 */
(function () {
  const db = new Dexie('tsjlibrary');

  // 只给需要查询/排序的字段建索引，其余字段正常存储
  db.version(1).stores({
    books: '++id, isbn13, isbn10, title, status, reading_status, category, created_at, updated_at, last_scan_at',
    scan_logs: '++id, isbn13, book_id, action, created_at',
  });

  const nowIso = () => new Date().toISOString();

  // ISBN 归一化：仅保留数字与结尾 X，长度必须是 10 或 13
  function normalizeIsbn(raw) {
    const s = String(raw || '').toUpperCase().replace(/[^0-9X]/g, '');
    return (s.length === 10 || s.length === 13) ? s : '';
  }

  const DEFAULTS = () => ({
    isbn13: '', isbn10: '', title: '', subtitle: '', author: '', publisher: '',
    publish_year: '', pages: null, price: null, cover_url: '', category: '',
    quantity: 1, status: 'normal', reading_status: 'unread', location: '', note: '',
    source: '', purchase_date: '', purchase_channel: '', purchase_price: null,
    scan_count: 1, created_at: '', updated_at: '', last_scan_at: '',
  });

  const SORTS = {
    created_desc: (a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')),
    scan_desc: (a, b) => String(b.last_scan_at || '').localeCompare(String(a.last_scan_at || '')),
    title_asc: (a, b) => String(a.title || '').localeCompare(String(b.title || ''), 'zh-Hans-CN'),
    qty_desc: (a, b) => (Number(b.quantity) || 1) - (Number(a.quantity) || 1),
  };

  function normRecord(b) {
    const rec = Object.assign(DEFAULTS(), b);
    delete rec.id;
    rec.quantity = Number(rec.quantity) > 0 ? Number(rec.quantity) : 1;
    rec.scan_count = Number(rec.scan_count) > 0 ? Number(rec.scan_count) : 1;
    return rec;
  }

  const BookDB = {
    db,
    normalizeIsbn,

    // 按 ISBN 查重（13 位或 10 位都可）
    async findByIsbn(isbn) {
      const key = normalizeIsbn(isbn);
      if (!key) return null;
      const by13 = await db.books.where('isbn13').equals(key).first();
      if (by13) return by13;
      const by10 = await db.books.where('isbn10').equals(key).first();
      return by10 || null;
    },

    async count() {
      return db.books.count();
    },

    async get(id) {
      return db.books.get(id);
    },

    async all() {
      return db.books.toArray();
    },

    // 新增一本，返回带 id 的记录
    async add(data) {
      const ts = nowIso();
      const rec = normRecord(data);
      rec.created_at = ts;
      rec.updated_at = ts;
      rec.last_scan_at = ts;
      const id = await db.books.add(rec);
      rec.id = id;
      return rec;
    },

    // 复本 +1
    async increment(id) {
      const b = await db.books.get(id);
      if (!b) return null;
      const ts = nowIso();
      await db.books.update(id, {
        quantity: (Number(b.quantity) || 1) + 1,
        scan_count: (Number(b.scan_count) || 1) + 1,
        last_scan_at: ts,
        updated_at: ts,
      });
      return db.books.get(id);
    },

    async update(id, patch) {
      const clean = Object.assign({}, patch, { updated_at: nowIso() });
      delete clean.id;
      await db.books.update(id, clean);
      return db.books.get(id);
    },

    async remove(id) {
      return db.books.delete(id);
    },

    async removeMany(ids) {
      return db.books.bulkDelete(ids);
    },

    // 搜索 / 筛选 / 排序 / 分页
    async list(params) {
      const p = Object.assign({ keyword: '', status: '', reading_status: '', sort: 'created_desc', page: 1, page_size: 50 }, params || {});
      const kw = String(p.keyword || '').trim().toLowerCase();
      let col = db.books.toCollection();
      if (kw) {
        col = col.filter((b) => [b.title, b.subtitle, b.author, b.publisher, b.category, b.location, b.note, b.isbn13, b.isbn10]
          .join(' ').toLowerCase().includes(kw));
      }
      if (p.status) col = col.filter((b) => b.status === p.status);
      if (p.reading_status) col = col.filter((b) => b.reading_status === p.reading_status);

      const total = await col.count();
      const arr = await col.toArray();
      arr.sort(SORTS[p.sort] || SORTS.created_desc);

      const size = Number(p.page_size) || 50;
      const page = Math.max(1, Number(p.page) || 1);
      const start = (page - 1) * size;
      return { items: arr.slice(start, start + size), total, page, page_size: size };
    },

    async stats() {
      const all = await db.books.toArray();
      let total_copies = 0, pending = 0, read = 0, spent = 0;
      all.forEach((b) => {
        const q = Number(b.quantity) || 1;
        total_copies += q;
        if (b.status === 'pending') pending += 1;
        if (b.reading_status === 'read') read += 1;
        spent += (Number(b.purchase_price) || 0) * q;
      });
      return { titles: all.length, total_copies, pending, read, total_spent: Math.round(spent * 100) / 100 };
    },

    async addLog(entry) {
      const ts = nowIso();
      const rec = Object.assign({ isbn13: '', book_id: null, action: 'new', device: 'camera' }, entry);
      rec.created_at = ts;
      return db.scan_logs.add(rec);
    },

    async allLogs() {
      return db.scan_logs.toArray();
    },

    async clearLogs() {
      return db.scan_logs.clear();
    },

    // 导入还原：replace=true 覆盖全部，false 追加
    async importBooks(books, logs, replace) {
      return db.transaction('rw', db.books, db.scan_logs, async () => {
        if (replace) {
          await db.books.clear();
          await db.scan_logs.clear();
        }
        const rows = (books || []).map(normRecord);
        if (rows.length) await db.books.bulkAdd(rows);
        const logRows = (logs || []).map((l) => { const r = Object.assign({}, l); delete r.id; return r; });
        if (logRows.length) await db.scan_logs.bulkAdd(logRows);
        return { books: rows.length, logs: logRows.length };
      });
    },
  };

  window.BookDB = BookDB;
})();
