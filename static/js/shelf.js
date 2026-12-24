/* 书架盘点页 Vue 逻辑（IndexedDB 版本） */
const { createApp } = Vue;

createApp({
  data() {
    return {
      stats: { titles: 0, total_copies: 0, pending: 0, read: 0, total_spent: 0 },
      items: [],
      total: 0,
      page: 1,
      pageSize: 50,
      keyword: '',
      status: '',
      reading: '',
      sort: 'created_desc',
      loading: false,
      showEdit: false,
      form: {},
      showDetail: false,
      detail: {},
      showImport: false,
      importFile: null,
      importing: false,
      toast: { show: false, text: '', type: 'ok' },
    };
  },

  computed: {
    maxPage() {
      return Math.max(1, Math.ceil(this.total / this.pageSize));
    },
  },

  mounted() {
    this._toastTimer = null;
    this.loadStats();
    this.reload();
  },

  methods: {
    showToast(text, type = 'ok', ms = 2000) {
      this.toast = { show: true, text, type };
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => (this.toast.show = false), ms);
    },

    async loadStats() {
      try { this.stats = await BookDB.stats(); } catch (e) {}
    },

    async reload() {
      this.page = 1;
      await this.fetch();
    },

    async fetch() {
      this.loading = true;
      try {
        const res = await BookDB.list({
          keyword: this.keyword,
          status: this.status,
          reading_status: this.reading,
          sort: this.sort,
          page: this.page,
          page_size: this.pageSize,
        });
        this.items = res.items;
        this.total = res.total;
      } catch (e) {
        this.showToast('加载失败：' + e.message, 'err');
      } finally {
        this.loading = false;
      }
    },

    goto(p) {
      if (p < 1 || p > this.maxPage) return;
      this.page = p;
      this.fetch();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    },

    filterPending() {
      this.status = 'pending';
      this.reload();
    },

    openEdit(b) {
      this.form = Object.assign({}, b);
      this.showEdit = true;
    },

    // —— 详情视图 ——
    openDetail(b) {
      this.detail = b;
      this.showDetail = true;
    },

    editFromDetail() {
      const b = this.detail;
      this.showDetail = false;
      this.openEdit(b);
    },

    async removeFromDetail() {
      const ok = await this.removeBook(this.detail);
      if (ok) this.showDetail = false;
    },

    async save() {
      try {
        await BookDB.update(this.form.id, {
          title: this.form.title,
          author: this.form.author,
          publisher: this.form.publisher,
          publish_year: this.form.publish_year,
          pages: this.form.pages,
          price: this.form.price,
          category: this.form.category,
          quantity: this.form.quantity,
          location: this.form.location,
          status: this.form.status,
          reading_status: this.form.reading_status,
          purchase_date: this.form.purchase_date,
          purchase_channel: this.form.purchase_channel,
          purchase_price: this.form.purchase_price,
          note: this.form.note,
        });
        this.showEdit = false;
        this.showToast('已保存');
        await this.loadStats();
        await this.fetch();
      } catch (e) {
        this.showToast('保存失败：' + e.message, 'err');
      }
    },

    async removeBook(b) {
      if (!confirm('确定删除《' + (b.title || b.isbn13) + '》吗？')) return false;
      try {
        await BookDB.remove(b.id);
        this.showToast('已删除');
        await this.loadStats();
        await this.fetch();
        return true;
      } catch (e) {
        this.showToast('删除失败：' + e.message, 'err');
        return false;
      }
    },

    // —— 备份导出 / 导入 ——
    async exportExcel() {
      if (!this.stats.titles) { this.showToast('书架为空，无需导出', 'info'); return; }
      try {
        const n = await BookBackup.exportExcel();
        this.showToast('已导出 Excel，共 ' + n + ' 条');
      } catch (e) {
        this.showToast('导出失败：' + e.message, 'err', 4000);
      }
    },

    async exportJson() {
      if (!this.stats.titles) { this.showToast('书架为空，无需导出', 'info'); return; }
      try {
        const n = await BookBackup.exportJson();
        this.showToast('已导出 JSON 备份，共 ' + n + ' 条');
      } catch (e) {
        this.showToast('导出失败：' + e.message, 'err', 4000);
      }
    },

    onImport(e) {
      const f = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!f) return;
      this.importFile = f;
      this.showImport = true;
    },

    async doImport(replace) {
      if (!this.importFile) return;
      this.showImport = false;
      this.importing = true;
      try {
        const r = await BookBackup.importFile(this.importFile, replace);
        this.showToast('导入完成：' + r.books + ' 条书目');
        await this.loadStats();
        await this.fetch();
      } catch (err) {
        this.showToast('导入失败：' + err.message, 'err', 4500);
      } finally {
        this.importing = false;
        this.importFile = null;
      }
    },

    statusText(s) {
      return { normal: '正常', pending: '待补充', lent: '已借出' }[s] || s;
    },
    statusClass(s) {
      return {
        normal: 'bg-green-100 text-green-700',
        pending: 'bg-amber-100 text-amber-700',
        lent: 'bg-blue-100 text-blue-700',
      }[s] || 'bg-slate-100 text-slate-600';
    },
    readingText(r) {
      return { unread: '未读', reading: '在读', read: '已读' }[r] || r;
    },
    sourceText(s) {
      return { douban: '豆瓣', google: 'Google Books', openlibrary: 'Open Library', manual: '手动录入' }[s] || s || '—';
    },
    fmtTime(v) {
      if (!v) return '—';
      const d = new Date(v);
      if (isNaN(d.getTime())) return String(v);
      const p = (n) => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    },
  },
}).mount('#app');
