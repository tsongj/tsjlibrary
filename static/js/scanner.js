/* 摄像头扫码引擎（基于 html5-qrcode）+ “滴”声提示 */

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
    this.instance = null;
    this.fileInstance = null;
    this.running = false;
    this.paused = false;
  }

  _config() {
    return {
      fps: 10,
      qrbox: { width: 260, height: 150 },
      // 只识别图书常见的商品条码格式
      formatsToSupport: [
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.UPC_A,
        Html5QrcodeSupportedFormats.CODE_128,
      ],
    };
  }

  async start() {
    if (this.running) return;
    if (!this.instance) {
      this.instance = new Html5Qrcode(this.elementId, { verbose: false });
    }
    await this.instance.start(
      { facingMode: 'environment' },
      this._config(),
      (text) => {
        if (this.paused) return;
        this.onDecoded(text);
      },
      () => {}
    );
    this.running = true;
    this.paused = false;
  }

  async stop() {
    if (!this.instance) return;
    try {
      if (this.running) await this.instance.stop();
      this.instance.clear();
    } catch (e) {}
    this.running = false;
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
