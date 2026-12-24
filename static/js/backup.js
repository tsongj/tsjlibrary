/* 备份与恢复：导出 Excel / JSON 备份，导入 JSON / Excel 还原 */
(function () {
  const STATUS_TEXT = { normal: '正常', pending: '待补充', lent: '已借出' };
  const READING_TEXT = { unread: '未读', reading: '在读', read: '已读' };
  const SOURCE_TEXT = { google: 'Google Books', openlibrary: 'Open Library', manual: '手动录入', import: '导入' };

  const COLUMNS = [
    { key: 'id', label: '编号' },
    { key: 'isbn13', label: 'ISBN-13' },
    { key: 'isbn10', label: 'ISBN-10' },
    { key: 'title', label: '书名' },
    { key: 'subtitle', label: '副标题' },
    { key: 'author', label: '作者' },
    { key: 'publisher', label: '出版社' },
    { key: 'publish_year', label: '出版日期' },
    { key: 'pages', label: '页数' },
    { key: 'price', label: '定价' },
    { key: 'category', label: '分类' },
    { key: 'quantity', label: '数量' },
    { key: 'status', label: '库存状态', map: STATUS_TEXT },
    { key: 'reading_status', label: '阅读状态', map: READING_TEXT },
    { key: 'location', label: '存放位置' },
    { key: 'note', label: '备注' },
    { key: 'source', label: '信息来源', map: SOURCE_TEXT },
    { key: 'purchase_date', label: '购书日期' },
    { key: 'purchase_channel', label: '购书渠道' },
    { key: 'purchase_price', label: '购买价格' },
    { key: 'scan_count', label: '扫码次数' },
    { key: 'created_at', label: '录入时间' },
    { key: 'last_scan_at', label: '最近扫码时间' },
  ];

  const invert = (map) => {
    const r = {};
    Object.keys(map).forEach((k) => { r[map[k]] = k; });
    return r;
  };
  const STATUS_KEY = invert(STATUS_TEXT);
  const READING_KEY = invert(READING_TEXT);
  const SOURCE_KEY = invert(SOURCE_TEXT);

  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes());
  }

  function download(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function toRow(b) {
    const row = {};
    COLUMNS.forEach((c) => {
      let v = b[c.key];
      if (c.map) v = c.map[v] || v || '';
      row[c.label] = (v == null) ? '' : v;
    });
    return row;
  }

  function toBook(row) {
    const get = (label) => (row[label] == null ? '' : String(row[label]).trim());
    const num = (label) => {
      const s = get(label);
      if (s === '') return null;
      const n = Number(s);
      return Number.isNaN(n) ? null : n;
    };
    const cleanIsbn = (v) => v.replace(/[^0-9Xx]/g, '').toUpperCase();
    const st = get('库存状态');
    const rd = get('阅读状态');
    const sc = get('信息来源');
    return {
      isbn13: cleanIsbn(get('ISBN-13')),
      isbn10: cleanIsbn(get('ISBN-10')),
      title: get('书名'),
      subtitle: get('副标题'),
      author: get('作者'),
      publisher: get('出版社'),
      publish_year: get('出版日期') || get('出版年'),
      pages: num('页数'),
      price: num('定价'),
      category: get('分类'),
      quantity: num('数量') || 1,
      status: STATUS_KEY[st] || st || 'normal',
      reading_status: READING_KEY[rd] || rd || 'unread',
      location: get('存放位置'),
      note: get('备注'),
      source: SOURCE_KEY[sc] || sc || 'import',
      purchase_date: get('购书日期'),
      purchase_channel: get('购书渠道'),
      purchase_price: num('购买价格'),
      scan_count: num('扫码次数') || 1,
      created_at: get('录入时间'),
      last_scan_at: get('最近扫码时间'),
    };
  }

  // 导出为 Excel（.xlsx）
  async function exportExcel() {
    const books = await window.BookDB.all();
    const rows = books.map(toRow);
    const header = COLUMNS.map((c) => c.label);
    const ws = XLSX.utils.json_to_sheet(rows, { header });
    ws['!cols'] = COLUMNS.map((c) => {
      let max = c.label.length;
      rows.slice(0, 300).forEach((r) => { max = Math.max(max, String(r[c.label] || '').length); });
      return { wch: Math.min(42, Math.max(8, Math.ceil(max * 1.6))) };
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '藏书清单');
    XLSX.writeFile(wb, '家庭藏书-' + stamp() + '.xlsx');
    return books.length;
  }

  // 导出为 CSV（UTF-8 BOM，Excel 直接打开不乱码）
  async function exportCsv() {
    const books = await window.BookDB.all();
    const rows = books.map(toRow);
    const header = COLUMNS.map((c) => c.label);
    const ws = XLSX.utils.json_to_sheet(rows, { header });
    const csv = XLSX.utils.sheet_to_csv(ws);
    download(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }), '家庭藏书-' + stamp() + '.csv');
    return books.length;
  }

  // 导出为 JSON 备份（含扫码日志，可完整还原）
  async function exportJson() {
    const books = await window.BookDB.all();
    const logs = await window.BookDB.allLogs();
    const payload = { app: 'tsjlibrary', version: 1, exported_at: new Date().toISOString(), count: books.length, books, logs };
    download(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
      '家庭藏书备份-' + stamp() + '.json');
    return books.length;
  }

  async function parseFile(file) {
    const name = String(file.name || '').toLowerCase();
    if (name.endsWith('.json')) {
      const text = await file.text();
      const obj = JSON.parse(text);
      const arr = Array.isArray(obj) ? obj : (obj.books || []);
      return { books: arr.map((b) => Object.assign({}, b)), logs: (obj && obj.logs) || [] };
    }
    // Excel（.xlsx / .xls / .csv）
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    return { books: rows.map(toBook), logs: [] };
  }

  async function importFile(file, replace) {
    const parsed = await parseFile(file);
    const books = (parsed.books || []).filter((b) => b && (b.title || b.isbn13 || b.isbn10));
    if (!books.length) throw new Error('文件中没有可导入的书目');
    return window.BookDB.importBooks(books, parsed.logs, !!replace);
  }

  window.BookBackup = { exportExcel, exportCsv, exportJson, importFile, COLUMNS };
})();
