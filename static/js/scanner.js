/* 摄像头扫码引擎（网页 + Capacitor 原生双端）
 * 1) 原生环境（Capacitor）：优先使用 @capacitor-mlkit/barcode-scanning 原生扫描，
 *    锁定 EAN_13 / EAN_8，支持手电筒与连续扫码；
 * 2) 网页环境：优先浏览器原生 BarcodeDetector（硬件加速，仅 ean_13），
 *    设备不支持时自动降级到 html5-qrcode。
 * 另提供：ISBN 严格校验、后置摄像头高清 + 连续对焦、手电筒（torch）控制、提示音。
 */

// ---------- ISBN 严格校验 ----------
(function () {
  const digits = (s) => String(s == null ? '' : s).toUpperCase().replace(/[^0-9X]/g, '');

  // ISBN-13：13 位纯数字、以 978/979 开头、校验位正确
  function isValidIsbn13(s) {
    const t = digits(s);
    if (!/^97[89]\d{10}$/.test(t)) return false;
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += (i % 2 ? 3 : 1) * (+t[i]);
    const check = (10 - (sum % 10)) % 10;
    return check === +t[12];
  }

  // ISBN-10：10 位（末位可为 X），校验位正确
  function isValidIsbn10(s) {
    const t = digits(s);
    if (!/^\d{9}[\dX]$/.test(t)) return false;
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += (i + 1) * (t[i] === 'X' ? 10 : +t[i]);
    return sum % 11 === 0;
  }

  // 归一化：合法返回 { isbn13, isbn10 }，否则 null
  function normalize(raw) {
    const t = digits(raw);
    if (t.length === 13 && isValidIsbn13(t)) return { isbn13: t, isbn10: '' };
    if (t.length === 10 && isValidIsbn10(t)) return { isbn13: '', isbn10: t };
    return null;
  }

  window.IsbnUtil = { normalize, isValidIsbn13, isValidIsbn10, digits };
})();

/* 播放提示音：手机需先有一次用户点击（如“开启摄像头”）才能出声 */
window.beep = function (freq, dur) {
  try {
    const ctx =
      window.__audioCtx ||
      (window.__audioCtx = new (window.AudioContext || window.webkitAudioContext)());
    if (ctx.state === 'suspended') ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq || 900;
    osc.connect(gain);
    gain.connect(ctx.destination);
    const t = ctx.currentTime;
    const d = dur || 0.12;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.35, t + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + d);
    osc.start(t);
    osc.stop(t + d + 0.03);
  } catch (e) {}
};

window.ScanEngine = class ScanEngine {
  constructor(elementId, onDecoded) {
    this.elementId = elementId;
    this.onDecoded = onDecoded;
    this.instance = null;      // html5-qrcode 实例（降级用）
    this.fileInstance = null;  // 图片识别用
    this.running = false;
    this.paused = false;
    this.mode = null;          // 'mlkit' | 'native' | 'html5'
    this.video = null;
    this.stream = null;
    this.detector = null;
    this.timer = null;
    this.torchOn = false;
    this._lastText = '';
    this._lastAt = 0;
    this._barcodeListener = null; // ML Kit 扫码监听句柄
    this._torchAvailable = false; // ML Kit 手电筒是否可用
  }

  /* ---------- 原生环境判定 ---------- */
  get isNative() {
    return !!(
      window.Capacitor &&
      typeof window.Capacitor.isNativePlatform === 'function' &&
      window.Capacitor.isNativePlatform()
    );
  }

  // Capacitor 内置的插件代理：无需打包即可访问原生 BarcodeScanner 插件
  get mlkit() {
    try {
      return (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.BarcodeScanner) || null;
    } catch (e) {
      return null;
    }
  }

  /* ---------- 通用：取当前视频轨 ---------- */
  _track() {
    try {
      let video = this.video;
      if (!video) video = document.querySelector('#' + this.elementId + ' video');
      const stream = video && video.srcObject;
      return stream ? stream.getVideoTracks()[0] : null;
    } catch (e) {
      return null;
    }
  }

  get torchSupported() {
    if (this.mode === 'mlkit') return !!this._torchAvailable;
    const track = this._track();
    if (!track || !track.getCapabilities) return false;
    try {
      return !!track.getCapabilities().torch;
    } catch (e) {
      return false;
    }
  }

  async setTorch(on) {
    // 原生 ML Kit：走插件手电筒接口
    if (this.mode === 'mlkit') {
      const S = this.mlkit;
      if (!S) throw new Error('原生扫码不可用');
      if (on) await S.enableTorch();
      else await S.disableTorch();
      this.torchOn = !!on;
      return this.torchOn;
    }

    const track = this._track();
    if (!track || !track.getCapabilities || !track.getCapabilities().torch) {
      throw new Error('设备不支持手电筒');
    }
    await track.applyConstraints({ advanced: [{ torch: !!on }] });
    this.torchOn = !!on;
    return this.torchOn;
  }

  /* ---------- 启动 ---------- */
  async start() {
    if (this.running) return;

    // 1) Capacitor 原生：ML Kit（双端高精度）
    if (this.isNative && this.mlkit) {
      try {
        await this._startMlkit();
        return;
      } catch (e) {
        await this._cleanupMlkit(); // 原生不可用 → 继续尝试网页方案
      }
    }

    // 2) 网页原生 BarcodeDetector
    if (typeof window.BarcodeDetector === 'function') {
      try {
        await this._startNative();
        return;
      } catch (e) {
        await this._cleanupNative();
      }
    }

    // 3) 网页降级 html5-qrcode
    await this._startHtml5();
  }

  /* ---------- Capacitor + ML Kit 原生扫码（相机渲染在 WebView 之下） ---------- */
  async _startMlkit() {
    const S = this.mlkit;

    // 相机权限
    if (S.checkPermissions && S.requestPermissions) {
      try {
        const st = await S.checkPermissions();
        if (!st || st.camera !== 'granted') {
          const req = await S.requestPermissions();
          if (req && req.camera !== 'granted') throw new Error('相机权限被拒绝');
        }
      } catch (e) {
        /* 旧版本可能没有权限接口，交给 startScan 触发系统授权 */
      }
    }

    // 监听识别结果（锁定 EAN_13 / EAN_8）
    this._barcodeListener = await S.addListener('barcodesScanned', (event) => {
      if (!this.running || this.mode !== 'mlkit' || this.paused) return;
      const list = (event && event.barcodes) || [];
      const pick =
        list.find((b) => b.format === 'EAN_13') ||
        list.find((b) => b.format === 'EAN_8') ||
        list[0];
      if (pick && pick.rawValue) this._emit(pick.rawValue);
    });

    // 让 WebView 透出底层原生相机。html 与 body 都要加：
    // body 的背景会传播到整个文档 canvas，只隐藏 body 仍会留下浅色底遮住相机。
    document.documentElement.classList.add('barcode-scanner-active');
    document.body.classList.add('barcode-scanner-active');
    const el = document.getElementById(this.elementId);
    if (el) el.classList.add('scanner-native');

    await S.startScan({ formats: ['EAN_13', 'EAN_8'], lensFacing: 'BACK' });

    this.mode = 'mlkit';
    this.running = true;
    this.paused = false;

    // 手电筒可用性
    try {
      const t = await S.isTorchAvailable();
      this._torchAvailable = !!(t && t.available);
    } catch (e) {
      this._torchAvailable = false;
    }
  }

  async _cleanupMlkit() {
    const S = this.mlkit;
    try {
      if (S && this.running && S.stopScan) await S.stopScan();
    } catch (e) {}
    if (this._barcodeListener) {
      try {
        await this._barcodeListener.remove();
      } catch (e) {}
      this._barcodeListener = null;
    }
    document.documentElement.classList.remove('barcode-scanner-active');
    document.body.classList.remove('barcode-scanner-active');
    const el = document.getElementById(this.elementId);
    if (el) el.classList.remove('scanner-native');
    this.torchOn = false;
    this._torchAvailable = false;
    this.mode = null;
  }

  /* 网页原生 BarcodeDetector：自管摄像头，可精确控制分辨率/对焦/手电筒 */
  async _startNative() {
    if (BarcodeDetector.getSupportedFormats) {
      const fmts = await BarcodeDetector.getSupportedFormats();
      if (fmts.indexOf('ean_13') < 0) throw new Error('不支持 ean_13');
    }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
    });

    // 尽量开启连续自动对焦
    await this._tweakFocus(this.stream.getVideoTracks()[0]);

    const container = document.getElementById(this.elementId);
    container.innerHTML = '';
    const video = document.createElement('video');
    video.setAttribute('playsinline', 'true');
    video.setAttribute('muted', 'true');
    video.muted = true;
    video.autoplay = true;
    container.appendChild(video);

    this.video = video;
    this.detector = new BarcodeDetector({ formats: ['ean_13'] });
    await video.play().catch(() => {});

    this.mode = 'native';
    this.running = true;
    this.paused = false;
    this._loop();
  }

  _loop() {
    const tick = async () => {
      if (!this.running || this.mode !== 'native') return;
      if (!this.paused && this.video && this.video.readyState >= 2) {
        try {
          const codes = await this.detector.detect(this.video);
          if (codes && codes.length && codes[0].rawValue) this._emit(codes[0].rawValue);
        } catch (e) {}
      }
      this.timer = setTimeout(tick, this.paused ? 250 : 110);
    };
    this.timer = setTimeout(tick, 110);
  }

  /* 降级 html5-qrcode */
  async _startHtml5() {
    if (!this.instance) this.instance = new Html5Qrcode(this.elementId, { verbose: false });
    await this.instance.start(
      { facingMode: 'environment' },
      {
        fps: 15,
        aspectRatio: 1.7777,
        qrbox: (w, h) => {
          const width = Math.floor(w * 0.86);
          const height = Math.max(80, Math.floor(Math.min(h * 0.42, width * 0.45)));
          return { width, height };
        },
        formatsToSupport: [Html5QrcodeSupportedFormats.EAN_13],
        experimentalFeatures: { useBarCodeDetectorIfSupported: true },
      },
      (text) => {
        if (!this.paused) this._emit(text);
      },
      () => {}
    );
    await this._tweakFocus(this._track());
    this.mode = 'html5';
    this.running = true;
    this.paused = false;
  }

  async _tweakFocus(track) {
    if (!track || !track.getCapabilities) return;
    try {
      const caps = track.getCapabilities();
      const modes = caps.focusMode || [];
      if (modes.indexOf('continuous') >= 0) {
        await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
      }
    } catch (e) {}
  }

  /* 去抖动：同一码 1.2 秒内只上报一次 */
  _emit(text) {
    if (!text) return;
    if (text === this._lastText && Date.now() - this._lastAt < 1200) return;
    this._lastText = text;
    this._lastAt = Date.now();
    this.onDecoded(text);
  }

  /* ---------- 停止 / 暂停 ---------- */
  async stop() {
    if (this.mode === 'mlkit') {
      await this._cleanupMlkit();
    } else if (this.mode === 'native') {
      await this._cleanupNative();
    } else if (this.instance) {
      try {
        if (this.running) await this.instance.stop();
        this.instance.clear();
      } catch (e) {}
    }
    this.running = false;
    this.paused = false;
    this.torchOn = false;
  }

  async _cleanupNative() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    if (this.video && this.video.parentNode) this.video.parentNode.removeChild(this.video);
    this.video = null;
    this.detector = null;
    this.mode = null;
    this.torchOn = false;
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
  }

  /* 识别本地图片：不依赖摄像头权限 */
  async scanFile(file) {
    if (!this.fileInstance) {
      this.fileInstance = new Html5Qrcode('reader-file', { verbose: false });
    }
    return this.fileInstance.scanFile(file, false);
  }
};
