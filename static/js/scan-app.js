/* 扫码入库页 Vue 逻辑（纯前端：IndexedDB + 在线查询 + 手动兜底） */
const { createApp } = Vue;

const CATEGORIES = ['教材教辅', '课外读物', '小说文学', '绘本童书', '人文社科', '科普百科', '工具书', '其他'];

createApp({
  data() {
    return {
      continuous: true,      // 连扫模式
      sound: true,           // 声音提示
      cameraOn: false,
      torchOn: false,
      torchSupported: false,
      busy: false,
      statusText: '待机中，等待扫码',
      sessionCount: 0,
      totalBooks: 0,
      gunInput: '',
      logs: [],
      showConfirm: false,
      confirmBook: null,
      showDup: false,
      dupBook: null,
      showManual: false,
      showMore: false,
      categories: CATEGORIES,
      manual: { isbn: '', title: '', category: '', author: '', publisher: '' },
      pending: { isbn: '', device: '' },
      toast: { show: false, text: '', type: 'ok' },
    };
  },

  mounted() {
    // engine 与定时器不放进 data，避免被响应式包裹
    this.engine = new ScanEngine('reader', (t) => this.onDecode(t));
    this._toastTimer = null;

    // 点击空白处自动把焦点交回扫码枪输入框
    document.addEventListener('click', (e) => {
      if (this.showConfirm || this.showDup || this.showManual) return;
      if (e.target.closest && e.target.closest('input,textarea,select,button,a,label')) return;
      this.focusGun();
    });

    this.refreshTotal();
    // 首次进入即聚焦手动输入框，外接蓝牙扫码枪可开箱即扫
    this.focusGun();
  },

  methods: {
    async refreshTotal() {
      try { this.totalBooks = await BookDB.count(); } catch (e) {}
    },

    setStatus(t) { this.statusText = t; },

    showToast(text, type = 'ok', ms = 2200) {
      this.toast = { show: true, text, type };
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => (this.toast.show = false), ms);
    },

    beep(freq) {
      if (this.sound && window.beep) window.beep(freq || 900);
    },

    focusGun() {
      this.$nextTick(() => {
        const el = this.$refs.gun;
        if (el) el.focus();
      });
    },

    toggleCamera() {
      this.cameraOn ? this.stopCamera() : this.startCamera();
    },

    async startCamera() {
      try {
        await this.engine.start();
        this.cameraOn = true;
        this.torchOn = false;
        this.torchSupported = !!this.engine.torchSupported;
        this.setStatus('扫描中… 请将图书背面 ISBN 条码对准框内');
      } catch (err) {
        this.showToast('摄像头启动失败：请在 https 或 localhost 下使用，并允许摄像头权限', 'err', 5000);
      }
    },

    async stopCamera() {
      await this.engine.stop();
      this.cameraOn = false;
      this.torchOn = false;
      this.torchSupported = false;
      this.setStatus('摄像头已关闭');
    },

    async toggleTorch() {
      try {
        this.torchOn = await this.engine.setTorch(!this.torchOn);
      } catch (err) {
        this.torchSupported = false;
        this.torchOn = false;
        this.showToast('该设备不支持手电筒', 'err');
      }
    },

    onDecode(text) {
      // 摄像头只接受合法的图书 ISBN-13（978/979 开头且校验位正确），杜绝扫错码
      const norm = window.IsbnUtil.normalize(text);
      if (!norm || !norm.isbn13) {
        this.setStatus('已忽略：不是有效的图书 ISBN 条码');
        return;
      }
      this.processIsbn(norm.isbn13, 'camera');
    },

    gunSubmit() {
      const v = this.gunInput.trim();
      this.gunInput = '';
      this.focusGun();
      if (v) this.processIsbn(v, 'gun');
    },

    async processIsbn(raw, device) {
      if (this.busy) return;
      const norm = window.IsbnUtil.normalize(raw);
      if (!norm) {
        this.showToast('不是有效的图书 ISBN（需 978/979 开头且校验位正确）', 'err');
        return;
      }
      const isbn = norm.isbn13 || norm.isbn10;

      this.busy = true;
      if (this.engine) this.engine.pause();
      try {
        // 1) 先查本地是否已有
        const exists = await BookDB.findByIsbn(isbn);
        if (exists) {
          this.pending = { isbn, device };
          this.dupBook = exists;
          this.showDup = true;
          this.setStatus('重复书籍：' + (exists.title || isbn));
          this.beep(560);
          return;
        }

        // 2) 联网查询公开接口
        this.setStatus('联网查询中：' + isbn + ' …');
        const res = await BookLookup.lookup(isbn);
        this.pending = { isbn, device };

        if (res.book) {
          this.confirmBook = res.book;
          if (this.continuous) {
            await this.commit('new');
          } else {
            this.showConfirm = true;
            this.setStatus('待确认入库：' + (res.book.title || isbn));
          }
        } else {
          // 3) 查不到 → 弹手动录入
          this.openManual(isbn);
        }
      } catch (err) {
        this.showToast('查询失败：' + err.message, 'err');
        this.setStatus('待机中，等待扫码');
        if (this.engine) this.engine.resume();
      } finally {
        this.busy = false;
      }
    },

    openManual(isbn) {
      this.manual = { isbn, title: '', category: '', author: '', publisher: '' };
      this.showMore = false;
      this.showManual = true;
      this.setStatus('未查到信息，请手动录入：' + isbn);
      this.$nextTick(() => {
        const el = this.$refs.mTitle;
        if (el) el.focus();
      });
    },

    saveManual() {
      const m = this.manual;
      if (!m.title.trim()) {
        this.showToast('请至少填写书名', 'err');
        return;
      }
      this.commit('new', {
        isbn13: m.isbn.length === 13 ? m.isbn : '',
        isbn10: m.isbn.length === 10 ? m.isbn : '',
        title: m.title.trim(),
        category: m.category.trim(),
        author: m.author.trim(),
        publisher: m.publisher.trim(),
        status: 'normal',
        source: 'manual',
      });
    },

    skipManual() { this.commit('pending'); },

    async commit(action, override) {
      const { isbn, device } = this.pending;
      const book = override || this.confirmBook || null;
      this.showConfirm = false;
      this.showDup = false;
      this.showManual = false;

      try {
        let res;
        if (action === 'increment') {
          const updated = await BookDB.increment(this.dupBook.id);
          await BookDB.addLog({ isbn13: isbn, book_id: this.dupBook.id, action: 'increment', device });
          res = { action: 'increment', book: updated };
        } else if (action === 'skip') {
          await BookDB.addLog({ isbn13: isbn, book_id: this.dupBook ? this.dupBook.id : null, action: 'skip', device });
          res = { action: 'skip', book: this.dupBook };
        } else if (action === 'pending') {
          const created = await BookDB.add({
            isbn13: isbn.length === 13 ? isbn : '',
            isbn10: isbn.length === 10 ? isbn : '',
            title: '', status: 'pending', source: 'manual',
          });
          await BookDB.addLog({ isbn13: isbn, book_id: created.id, action: 'pending', device });
          res = { action: 'pending', book: created };
        } else {
          const payload = Object.assign({}, book, {
            isbn13: (book && book.isbn13) || (isbn.length === 13 ? isbn : ''),
            isbn10: (book && book.isbn10) || (isbn.length === 10 ? isbn : ''),
          });
          const created = await BookDB.add(payload);
          await BookDB.addLog({ isbn13: isbn, book_id: created.id, action: 'new', device });
          res = { action: 'new', book: created };
        }

        let label = '';
        if (res.action === 'new') { label = '✅ 已入库：' + ((res.book && res.book.title) || isbn); this.beep(940); }
        else if (res.action === 'pending') { label = '⚠️ 已存为待补充书目'; this.beep(700); }
        else if (res.action === 'increment') { label = '✅ 已存在，数量 +1'; this.beep(940); }
        else if (res.action === 'skip') { label = '已跳过'; this.beep(520); }

        if (res.action !== 'skip') this.sessionCount += 1;
        this.logs.unshift({ isbn, title: res.book ? res.book.title : '', action: res.action });
        this.showToast(label, res.action === 'skip' ? 'info' : 'ok');
        this.refreshTotal();
      } catch (err) {
        this.showToast('入库失败：' + err.message, 'err');
      } finally {
        this.confirmBook = null;
        this.afterFlow();
      }
    },

    confirmNew() { this.commit('new'); },

    cancelConfirm() {
      this.showConfirm = false;
      this.showToast('已取消', 'info');
      this.afterFlow();
    },

    dupInc() { this.commit('increment'); },

    dupSkip() { this.commit('skip'); },

    afterFlow() {
      if (this.cameraOn && this.continuous) {
        this.setStatus('2 秒后自动继续扫描…');
        setTimeout(() => {
          if (this.engine) this.engine.resume();
          if (this.cameraOn) this.setStatus('扫描中… 请将图书背面 ISBN 条码对准框内');
        }, 2000);
      } else if (this.cameraOn) {
        if (this.engine) this.engine.resume();
        this.setStatus('扫描中… 请将图书背面 ISBN 条码对准框内');
      } else {
        this.setStatus('待机中，等待扫码');
      }
      this.focusGun();
    },

    async onFile(e) {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      this.setStatus('识别图片中…');
      try {
        const text = await this.engine.scanFile(file);
        if (text) {
          this.processIsbn(text, 'image');
        } else {
          this.showToast('图片中未识别到条码', 'err');
          this.setStatus('待机中，等待扫码');
        }
      } catch (err) {
        this.showToast('图片识别失败：' + err, 'err');
        this.setStatus('待机中，等待扫码');
      }
    },

    resetSession() {
      this.sessionCount = 0;
      this.logs = [];
    },

    actionText(a) {
      return { new: '新增', increment: '数量+1', pending: '待补充', skip: '跳过' }[a] || a;
    },
    actionClass(a) {
      return {
        new: 'bg-green-100 text-green-700',
        increment: 'bg-blue-100 text-blue-700',
        pending: 'bg-amber-100 text-amber-700',
        skip: 'bg-slate-100 text-slate-500',
      }[a] || 'bg-slate-100 text-slate-500';
    },
  },
}).mount('#app');
