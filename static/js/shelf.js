/* 书籍列表页：搜索筛选 / 批量管理 / 详情编辑 / 导出下载（数据来自本机 IndexedDB） */
const { createApp } = Vue;

function emptyForm() {
  return {
    isbn: '', title: '', author: '', publisher: '', publish_year: '',
    price: '', quantity: 1, category: '', note: '', cover_url: '',
  };
}

createApp({
  data() {
    return {
      items: [],
      libraryCount: 0,
      keyword: '',
      loading: false,
      manage: false,
      selected: [],
      showDetail: false,
      editingId: null,
      editingCreatedAt: '',
      editingSource: '',
      form: emptyForm(),
      showImport: false,
      importFile: null,
      importing: false,
      toast: { show: false, text: '', type: 'ok' },
    };
  },

  computed: {
    allSelected() {
      return this.items.length > 0 && this.selected.length === this.items.length;
    },
  },

  mounted() {
    this._timer = null;
    this._toastTimer = null;
    this.refresh();
  },

  methods: {
    /* ---------- 通用 ---------- */
    showToast(text, type = 'ok', ms = 2200) {
      this.toast = { show: true, text, type };
      clearTimeout(this._toastTimer);
      this._toastTimer = setTimeout(() => (this.toast.show = false), ms);
    },
    ok(text) { this.showToast(text, 'ok'); },
    err(text) { this.showToast(text, 'err', 3200); },

    async refresh() {
      try { this.libraryCount = await BookDB.count(); } catch (e) {}
      await this.loadList();
    },

    async loadList() {
      this.loading = true;
      try {
        const res = await BookDB.list({ keyword: this.keyword, sort: 'created_desc', page: 1, page_size: 100000 });
        this.items = res.items;
        const ids = this.items.map((b) => b.id);
        this.selected = this.selected.filter((id) => ids.indexOf(id) >= 0);
      } catch (e) {
        this.err('加载失败：' + (e && e.message || e));
      } finally {
        this.loading = false;
      }
    },

    onSearchInput() {
      clearTimeout(this._timer);
      this._timer = setTimeout(() => this.loadList(), 200);
    },
    doSearch() {
      clearTimeout(this._timer);
      this.loadList();
    },

    /* ---------- 批量管理 ---------- */
    toggleBatch() {
      this.manage = !this.manage;
      if (!this.manage) this.selected = [];
    },
    isSelected(id) { return this.selected.indexOf(id) >= 0; },
    toggleSelect(id) {
      const i = this.selected.indexOf(id);
      if (i >= 0) this.selected.splice(i, 1);
      else this.selected.push(id);
    },
    selectAll() {
      this.selected = this.allSelected ? [] : this.items.map((b) => b.id);
    },

    async batchDelete() {
      if (!this.selected.length) { this.err('请先选择书籍'); return; }
      if (!confirm('确定删除选中的 ' + this.selected.length + ' 本书吗？')) return;
      try {
        await BookDB.removeMany(this.selected.slice());
        this.ok('已删除 ' + this.selected.length + ' 本');
        this.selected = [];
        this.manage = false;
        await this.refresh();
      } catch (e) {
        this.err('删除失败：' + (e && e.message || e));
      }
    },

    async batchNote() {
      if (!this.selected.length) { this.err('请先选择书籍'); return; }
      const note = prompt('请输入要写入的备注（如：客厅书柜第2层）', '');
      if (note === null) return;
      try {
        await Promise.all(this.selected.map((id) => BookDB.update(id, { note: note.trim() })));
        this.ok('已更新 ' + this.selected.length + ' 本的备注');
        this.selected = [];
        this.manage = false;
        await this.refresh();
      } catch (e) {
        this.err('操作失败：' + (e && e.message || e));
      }
    },

    /* ---------- 卡片交互 ---------- */
    onCardTap(b) {
      if (this.manage) this.toggleSelect(b.id);
      else this.openDetail(b);
    },

    /* ---------- 详情 / 编辑 ---------- */
    openDetail(b) {
      this.editingId = b.id;
      this.editingCreatedAt = b.created_at;
      this.editingSource = this.sourceText(b.source);
      this.form = {
        isbn: b.isbn13 || b.isbn10 || '',
        title: b.title || '',
        author: b.author || '',
        publisher: b.publisher || '',
        publish_year: b.publish_year || '',
        price: (b.price == null || b.price === '') ? '' : String(b.price),
        quantity: Number(b.quantity) || 1,
        category: b.category || '',
        note: b.note || '',
        cover_url: b.cover_url || '',
      };
      this.showDetail = true;
    },

    async saveDetail() {
      if (!String(this.form.title || '').trim()) { this.err('请填写书名'); return; }
      const raw = String(this.form.isbn || '').trim();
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

      try {
        await BookDB.update(this.editingId, {
          isbn13,
          isbn10,
          title: String(this.form.title || '').trim(),
          author: String(this.form.author || '').trim(),
          publisher: String(this.form.publisher || '').trim(),
          publish_year: String(this.form.publish_year || '').trim(),
          price: num(this.form.price),
          quantity: Math.max(1, Number(this.form.quantity) || 1),
          category: String(this.form.category || '').trim(),
          note: String(this.form.note || '').trim(),
        });
        this.showDetail = false;
        this.ok('已保存');
        await this.refresh();
      } catch (e) {
        this.err('保存失败：' + (e && e.message || e));
      }
    },

    async removeFromDetail() {
      const ok = await this.removeBook({ id: this.editingId, title: this.form.title });
      if (ok) this.showDetail = false;
    },

    async removeBook(b) {
      if (!confirm('确定删除《' + (b.title || b.isbn13 || '') + '》吗？')) return false;
      try {
        await BookDB.remove(b.id);
        this.ok('已删除');
        await this.refresh();
        return true;
      } catch (e) {
        this.err('删除失败：' + (e && e.message || e));
        return false;
      }
    },

    /* ---------- 导出下载 ---------- */
    async downloadExcel() {
      if (!this.libraryCount) { this.err('书架为空，暂无可下载的书籍'); return; }
      try {
        const n = await BookBackup.exportExcel();
        this.ok('已下载 Excel，共 ' + n + ' 条');
      } catch (e) {
        this.err('导出失败：' + (e && e.message || e));
      }
    },

    async downloadCsv() {
      if (!this.libraryCount) { this.err('书架为空，暂无可下载的书籍'); return; }
      try {
        const n = await BookBackup.exportCsv();
        this.ok('已下载 CSV，共 ' + n + ' 条');
      } catch (e) {
        this.err('导出失败：' + (e && e.message || e));
      }
    },

    /* ---------- 备份 / 恢复 ---------- */
    async exportJson() {
      if (!this.libraryCount) { this.err('书架为空，暂无可备份的数据'); return; }
      try {
        const n = await BookBackup.exportJson();
        this.ok('已导出 JSON 备份，共 ' + n + ' 条');
      } catch (e) {
        this.err('导出失败：' + (e && e.message || e));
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
        this.ok('导入完成：' + r.books + ' 条书目');
        await this.refresh();
      } catch (err) {
        this.err('导入失败：' + (err && err.message || err));
      } finally {
        this.importing = false;
        this.importFile = null;
      }
    },

    /* ---------- 展示辅助 ---------- */
    sourceText(s) {
      return { google: 'Google Books', openlibrary: 'Open Library', manual: '手动录入', import: '导入备份', douban: '豆瓣' }[s] || s || '';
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
