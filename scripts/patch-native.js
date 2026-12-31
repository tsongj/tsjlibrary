/* 原生工程补丁脚本（Android 必需 / iOS 可选，幂等）
 * 需在 `npx cap add android` 或 `npx cap sync android` 之后运行：
 *   node scripts/patch-native.js
 *
 * Android（android/app/src/main/AndroidManifest.xml）：
 *   - 相机权限 android.permission.CAMERA
 *   - 网络权限 android.permission.INTERNET
 *   - <application> 上 android:usesCleartextTraffic="true"（允许国图 OPAC 等 http:// 接口）
 *   - ML Kit 条码识别模型元数据 com.google.mlkit.vision.DEPENDENCIES=barcode_ui
 *   （WebView 透明背景无需在这里改：@capacitor-mlkit/barcode-scanning 的
 *     startScan() 内部会自行把 WebView 背景设为透明，stopScan() 时还原。）
 * iOS（ios/App/App/Info.plist，预留支持）：
 *   - NSCameraUsageDescription 相机用途说明
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/* --------------------------- Android --------------------------- */
function patchAndroid() {
  const file = path.join(ROOT, 'android', 'app', 'src', 'main', 'AndroidManifest.xml');
  if (!fs.existsSync(file)) {
    console.error('[patch-native] 未找到 AndroidManifest.xml，请先执行 `npx cap add android`');
    return false;
  }

  let xml = fs.readFileSync(file, 'utf8');
  const before = xml;

  // 1) 权限：相机 + 网络（已存在则不重复添加）
  for (const perm of ['android.permission.CAMERA', 'android.permission.INTERNET']) {
    if (xml.indexOf('android:name="' + perm + '"') < 0) {
      xml = xml.replace(/<\/manifest>/, '    <uses-permission android:name="' + perm + '" />\n</manifest>');
    }
  }

  // 2) 允许明文 http://（国家图书馆 OPAC 等接口）
  if (xml.indexOf('usesCleartextTraffic') < 0) {
    xml = xml.replace(/<application\b/, '<application\n        android:usesCleartextTraffic="true"');
  }

  // 3) ML Kit 条码识别模型元数据（必须位于 <application> 内）
  if (xml.indexOf('com.google.mlkit.vision.DEPENDENCIES') < 0) {
    xml = xml.replace(
      /<\/application>/,
      '        <meta-data android:name="com.google.mlkit.vision.DEPENDENCIES" android:value="barcode_ui" />\n    </application>'
    );
  }

  if (xml !== before) {
    fs.writeFileSync(file, xml);
    console.log('[patch-native] 已更新 AndroidManifest.xml（相机/网络权限、明文流量、ML Kit 元数据）');
  } else {
    console.log('[patch-native] AndroidManifest.xml 已包含所需配置，无需修改');
  }
  return true;
}

/* ---------------------- iOS（预留，可选） ---------------------- */
function patchIos() {
  const file = path.join(ROOT, 'ios', 'App', 'App', 'Info.plist');
  if (!fs.existsSync(file)) {
    console.log('[patch-native] 跳过 iOS（未添加 ios 平台）');
    return;
  }
  let plist = fs.readFileSync(file, 'utf8');
  if (plist.indexOf('NSCameraUsageDescription') >= 0) {
    console.log('[patch-native] Info.plist 已包含 NSCameraUsageDescription');
    return;
  }
  const idx = plist.lastIndexOf('</dict>');
  if (idx < 0) return;
  const entry =
    '\t<key>NSCameraUsageDescription</key>\n' +
    '\t<string>用于扫描图书 ISBN 条码以录入藏书信息</string>\n';
  plist = plist.slice(0, idx) + entry + plist.slice(idx);
  fs.writeFileSync(file, plist);
  console.log('[patch-native] 已更新 iOS Info.plist（NSCameraUsageDescription）');
}

const ok = patchAndroid();
patchIos();
process.exit(ok ? 0 : 1);
