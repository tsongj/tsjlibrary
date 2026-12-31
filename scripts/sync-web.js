/* 构建同步脚本：把纯前端静态资源复制到 Capacitor 的 webDir（www/）
 * 只同步 App 运行所需的文件，绝不把 node_modules / android / ios / 后端脚本打进包里。
 * 用法：npm run sync:web   或   node scripts/sync-web.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'www');

// 需要同步的单个文件
const FILES = ['index.html', 'shelf.html', 'manifest.json', 'sw.js'];
// 需要整目录同步的资源目录
const DIRS = ['static', 'icons'];

function rmrf(p) {
  if (fs.existsSync(p)) fs.rmSync(p, { recursive: true, force: true });
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDir(s, d);
    else fs.copyFileSync(s, d);
  }
}

function main() {
  // 清空并重建 www/，保证不残留上一次构建的旧文件
  rmrf(OUT);
  fs.mkdirSync(OUT, { recursive: true });

  for (const f of FILES) {
    const src = path.join(ROOT, f);
    if (!fs.existsSync(src)) {
      console.warn('[sync-web] 跳过（不存在）:', f);
      continue;
    }
    fs.copyFileSync(src, path.join(OUT, f));
  }

  for (const d of DIRS) {
    const src = path.join(ROOT, d);
    if (!fs.existsSync(src)) {
      console.warn('[sync-web] 跳过（不存在）:', d);
      continue;
    }
    copyDir(src, path.join(OUT, d));
  }

  console.log('[sync-web] 已同步静态资源到 www/');
}

main();
