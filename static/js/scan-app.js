/* 书籍录入页：扫码自动填充 + 极速连扫 + 本地 IndexedDB 存储（纯前端、无限次、离线可用） */
const { createApp } = Vue;

function blankForm() {
  return {
    isbn: '', title: '', author: '', publisher: '', publish_year: '',
    price: '', quantity: 1, category: '', note: '', cover_url: '', source: '',
  };
}

createApp({
  data() {
    return {
      form: blankForm(),
      continuous: true,      // 极速连扫：查到信息后自动保存并清空
      scanOpen: false,
      torchOn: false,
      torchSupported: false,
      busy: false,
      saving: false,
      loading: false,          // 「正在联网中」加载态：无论成败都必须在 finally 中关闭
      diag: '',                // 诊断提示条：各数据源真实状态（HTTP 码 / 超时 / 未匹配）
      statusText: '将图书背面 ISBN 条码对准取景框',
      sessionCount: 0,
      totalBooks: 0,
      showDup: false,
      dupBook: null,
      toast: { show: false, text: '', type: 'ok' },
    };
  },

  mounted() {
    this.engine = new ScanEngine('reader', (t) => this.onDecode(t));
    this._toastTimer = null;
    this.refreshTotal();
  },

  methods: {
    /* ---------- 通用 ---------- */
    async refreshTotal() {
      try { this.totalBooks = await BookDB.count(); } catch (e) {}
    },

    showToast(text, type = 'ok', ms = 2200) {
      this.toast = { show: true, text, type };
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => (this.toast.show = false), ms);
    },
    ok(text) { this.showToast(text, 'ok'); },
    err(text) { this.showToast(text, 'err', 3000); },

    beep(freq) {
      if (window.beep) window.beep(freq || 900);
    },

    /* ---------- 扫码 ---------- */
    async openScan() {
      this.scanOpen = true;
      this.diag = '';
      this.statusText = '将图书背面 ISBN 条码对准取景框';
      await this.$nextTick();
      try {
        await this.engine.start();
        this.torchOn = false;
        this.torchSupported = !!this.engine.torchSupported;
      } catch (e) {
        this.err('摄像头启动失败：请在 https 或 localhost 下使用，并允许摄像头权限');
        this.closeScan();
      }
    },

    async closeScan() {
      try { await this.engine.stop(); } catch (e) {}
      this.scanOpen = false;
      this.torchOn = false;
      this.torchSupported = false;
    },

    async toggleTorch() {
      try {
        this.torchOn = await this.engine.setTorch(!this.torchOn);
      } catch (e) {
        this.torchSupported = false;
        this.torchOn = false;
        this.err('该设备不支持手电筒');
      }
    },

    // 摄像头解码回调
    onDecode(text) {
      const norm = window.IsbnUtil.normalize(text);
      if (!norm || !norm.isbn13) {
        this.statusText = '已忽略：不是有效的图书 ISBN 条码';
        return;
      }
      this.handleIsbn(norm.isbn13);
    },

    // 蓝牙扫码枪 / 手动输入回车
    onIsbnEnter() {
      const v = String(this.form.isbn || '').trim();
      if (!v) return;
      const norm = window.IsbnUtil.normalize(v);
      if (!norm || !norm.isbn13) { this.err('不是有效的图书 ISBN 条码'); return; }
      this.form.isbn = '';
      this.handleIsbn(norm.isbn13);
    },

    /* ---------- 查书号 → 填表 / 自动保存 ---------- */
    async handleIsbn(isbn) {
      if (this.busy) return;
      this.busy = true;
      this.loading = true;
      this.diag = '';
      this.engine.pause();

      // 全局兜底总超时：即便查询链路内部异常卡死，最长 8 秒也一定解除加载态
      let watchdogFired = false;
      const WATCHDOG_MS = 8000;
      let watchdogTimer = null;
      const watchdog = new Promise((resolve) => {
        watchdogTimer = setTimeout(() => {
          watchdogFired = true;
          resolve({ book: null, source: null, errors: ['总超时：已等待超过 ' + (WATCHDOG_MS / 1000) + ' 秒，已强制结束查询'] });
        }, WATCHDOG_MS);
      });

      try {
        const exists = await BookDB.findByIsbn(isbn);

        // 极速连扫：已存在则直接数量 +1，继续扫下一本
        if (exists && this.continuous) {
          await BookDB.increment(exists.id);
          this.sessionCount += 1;
          this.beep(940);
          this.ok('已存在《' + (exists.title || isbn) + '》，数量 +1');
          this.refreshTotal();
          return;
        }

        if (!exists) {
          this.statusText = '联网查询中：' + isbn + ' …';
          const query = BookLookup.lookup(isbn).catch((e) => ({
            book: null, source: null, errors: ['查询异常：' + ((e && e.message) || e)],
          }));
          const res = (await Promise.race([query, watchdog])) || { book: null, source: null, errors: [] };
          if (res.book) {
            this.fillForm(isbn, res.book);
          } else {
            this.fillForm(isbn, null);
            const errs = (res.errors && res.errors.length) ? res.errors.join(' / ') : '全部数据源均无结果';
            this.diag = '未找到书籍（' + errs + '）';
          }
        } else {
          this.fillFormFromBook(exists);
        }

        if (this.continuous) {
          if (!exists && this.form.title) {
            const saved = await this.persist();
            this.sessionCount += 1;
            this.beep(940);
            this.ok('已录入《' + (saved.title || isbn) + '》');
            this.refreshTotal();
            this.form = blankForm();
          } else {
            // 未查到公开信息：不自动保存，交给人工补全
            if (this.scanOpen) await this.closeScan();
            this.err('未查到该书信息，请手动补全后保存');
          }
        } else {
          if (this.scanOpen) await this.closeScan();
          if (this.form.title) this.ok('已自动填入，请核对后保存');
          else this.err('未查到该书信息，请手动补全后保存');
        }
      } catch (e) {
        this.err('查询失败：' + (e && e.message || e));
      } finally {
        // 强制关闭「正在联网中」加载态：成功、失败、超时都必须走到这里
        clearTimeout(watchdogTimer);
        this.loading = false;
        this.busy = false;
        if (watchdogFired && !this.diag) this.diag = '未找到书籍（总超时：已等待超过 8 秒，已强制结束查询）';
        if (!this.diag && /^联网查询中/.test(this.statusText)) {
          this.statusText = '将图书背面 ISBN 条码对准取景框';
        }
        this.scheduleResume();
      }
    },

    fillForm(isbn, b) {
      b = b || {};
      this.form = {
        isbn,
        title: b.title || '',
        author: b.author || '',
        publisher: b.publisher || '',
        publish_year: b.publish_year || '',
        price: (b.price == null || b.price === '') ? '' : String(b.price),
        quantity: 1,
        category: b.category || '',
        note: '',
        cover_url: b.cover_url || '',
        source: b.source || 'manual',
      };
    },

    fillFormFromBook(book) {
      this.form = {
        isbn: book.isbn13 || book.isbn10 || '',
        title: book.title || '',
        author: book.author || '',
        publisher: book.publisher || '',
        publish_year: book.publish_year || '',
        price: (book.price == null || book.price === '') ? '' : String(book.price),
        quantity: 1,
        category: book.category || '',
        note: book.note || '',
        cover_url: book.cover_url || '',
        source: book.source || '',
      };
    },

    // 连扫模式下给下一本留出取走书籍的时间，避免同一本被重复识别
    scheduleResume() {
      if (!this.scanOpen) return;
      setTimeout(() => {
        if (!this.scanOpen) return;
        this.engine.resume();
        this.statusText = '将图书背面 ISBN 条码对准取景框';
      }, 900);
    },

    /* ---------- 保存 ---------- */
    buildPayload() {
      const f = this.form;
      const raw = String(f.isbn || '').trim();
      const norm = BookDB.normalizeIsbn(raw);
      let isbn13 = '', isbn10 = '';
      if (norm.length === 13) isbn13 = norm;
      else if (norm.length === 10) isbn10 = norm;
      else isbn13 = raw;

      const num = (v) => {
        if (v === '' || v == null) return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };

      return {
        isbn13,
        isbn10,
        title: String(f.title || '').trim(),
        author: String(f.author || '').trim(),
        publisher: String(f.publisher || '').trim(),
        publish_year: String(f.publish_year || '').trim(),
        price: num(f.price),
        quantity: Math.max(1, Number(f.quantity) || 1),
        category: String(f.category || '').trim(),
        note: String(f.note || '').trim(),
        cover_url: f.cover_url || '',
        source: f.source || 'manual',
        status: 'normal',
      };
    },

    persist() {
      return BookDB.add(this.buildPayload());
    },

    missingFields() {
      const f = this.form;
      const miss = [];
      if (!String(f.isbn || '').trim()) miss.push('书号');
      if (!String(f.title || '').trim()) miss.push('书名');
      if (!String(f.author || '').trim()) miss.push('作者');
      if (!String(f.publisher || '').trim()) miss.push('出版社');
      if (!String(f.publish_year || '').trim()) miss.push('出版日期');
      return miss;
    },

    async save() {
      const miss = this.missingFields();
      if (miss.length) { this.err('请填写：' + miss.join('、')); return; }

      const raw = String(this.form.isbn).trim();
      const norm = BookDB.normalizeIsbn(raw);
      const exists = await BookDB.findByIsbn(norm || raw);
      if (exists) {
        this.dupBook = exists;
        this.showDup = true;
        return;
      }

      this.saving = true;
      try {
        const saved = await this.persist();
        this.sessionCount += 1;
        this.beep(940);
        this.ok('已保存《' + (saved.title || raw) + '》');
        this.form = blankForm();
        this.refreshTotal();
      } catch (e) {
        this.err('保存失败：' + (e && e.message || e));
      } finally {
        this.saving = false;
      }
    },

    async dupInc() {
      try {
        await BookDB.increment(this.dupBook.id);
        this.beep(940);
        this.ok('已存在，数量 +1');
        this.showDup = false;
        this.dupBook = null;
        this.form = blankForm();
        this.refreshTotal();
      } catch (e) {
        this.err('操作失败：' + (e && e.message || e));
      }
    },

    dupCancel() {
      this.showDup = false;
      this.dupBook = null;
    },
  },
}).mount('#app');
