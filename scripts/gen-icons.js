/**
 * 统一应用图标生成脚本
 *
 * 品牌来源：与 index.html 启动页 (#app-splash .sp-mark) 完全一致——
 *   蓝色渐变圆角方块 + ⛵ 帆船 emoji。
 * 通过 Electron 内置 Chromium 渲染 emoji（与启动页同一套字体），保证图标与启动页一模一样。
 *
 * 产出：
 *   build/icon.ico        16-256 多尺寸（exe/安装包/文件关联）
 *   build/icon.png        512（electron-builder mac/linux 目标）
 *   resources/icon.png    256（主窗口/任务栏，见 electron/icon.ts）
 *   resources/tray-16.png 16（托盘，macOS）
 *   resources/tray-32.png 32（托盘，Windows/Linux）
 *   src/assets/app-icon.png 256（欢迎引导页 logo）
 *   docs/logo.png         1024（正面正方形品牌 LOGO，用于 README / 仓库头像 / 宣传图）
 *
 * 运行：npx electron scripts/gen-icons.js
 */
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const root = path.join(__dirname, '..');

/** 与 index.html 启动页一致的尺寸比例 */
const RADIUS_RATIO = 16 / 56; // border-radius: 16px / 56px
const EMOJI_RATIO = 28 / 56;  // font-size: 28px / 56px
const GRAD_FROM = '#0ea5e9';
const GRAD_TO = '#2563eb';

/** 组装 ICO（PNG 压缩条目，Vista+ 全支持） */
function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + 16 * images.length;
  for (const { size, buffer } of images) {
    const e = Buffer.alloc(16);
    e.writeUInt8(size >= 256 ? 0 : size, 0);
    e.writeUInt8(size >= 256 ? 0 : size, 1);
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(buffer.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += buffer.length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...images.map(i => i.buffer)]);
}

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 64,
    height: 64,
    webPreferences: { backgroundThrottling: false },
  });
  await win.loadURL('data:text/html;charset=utf-8,<!doctype html><html><body></body></html>');

  // sizes: [输出尺寸, emoji 字号比例]；小尺寸托盘适当放大 emoji 保证可辨认
  const jobs = [
    { size: 1024, ratio: EMOJI_RATIO },
    { size: 512, ratio: EMOJI_RATIO },
    { size: 256, ratio: EMOJI_RATIO },
    { size: 128, ratio: EMOJI_RATIO },
    { size: 64, ratio: EMOJI_RATIO },
    { size: 48, ratio: EMOJI_RATIO },
    { size: 32, ratio: 0.6 },
    { size: 24, ratio: EMOJI_RATIO },
    { size: 16, ratio: 0.64 },
  ];

  const results = await win.webContents.executeJavaScript(`(() => {
    const RADIUS = ${RADIUS_RATIO}, FROM = ${JSON.stringify(GRAD_FROM)}, TO = ${JSON.stringify(GRAD_TO)};
    const jobs = ${JSON.stringify(jobs)};
    return jobs.map(({ size, ratio }) => {
      const c = document.createElement('canvas');
      c.width = size; c.height = size;
      const ctx = c.getContext('2d');
      const r = size * RADIUS;
      // 圆角方块（超椭圆近似不必，直接用圆弧圆角）
      ctx.beginPath();
      ctx.moveTo(r, 0);
      ctx.arcTo(size, 0, size, size, r);
      ctx.arcTo(size, size, 0, size, r);
      ctx.arcTo(0, size, 0, 0, r);
      ctx.arcTo(0, 0, size, 0, r);
      ctx.closePath();
      // CSS linear-gradient(135deg, ...)：由左上到右下
      const g = ctx.createLinearGradient(0, 0, size, size);
      g.addColorStop(0, FROM);
      g.addColorStop(1, TO);
      ctx.fillStyle = g;
      ctx.fill();

      // ⛵ emoji：与启动页同一字体栈
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = (size * ratio) + 'px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif';
      // 视觉居中：与启动页 flex 居中后帆船的重心位置对齐（实测重心约在方块中心下方 0.03）
      ctx.fillText('⛵', size / 2, size / 2 + size * ratio * 0.138);
      return { size, dataUrl: c.toDataURL('image/png') };
    });
  })()`);

  const png = (size) => Buffer.from(results.find(r => r.size === size).dataUrl.split(',')[1], 'base64');

  const icoImages = [16, 24, 32, 48, 64, 128, 256].map(size => ({ size, buffer: png(size) }));

  fs.writeFileSync(path.join(root, 'build', 'icon.ico'), buildIco(icoImages));
  fs.writeFileSync(path.join(root, 'build', 'icon.png'), png(512));
  fs.writeFileSync(path.join(root, 'resources', 'icon.png'), png(256));
  fs.writeFileSync(path.join(root, 'resources', 'tray-16.png'), png(16));
  fs.writeFileSync(path.join(root, 'resources', 'tray-32.png'), png(32));
  fs.writeFileSync(path.join(root, 'src', 'assets', 'app-icon.png'), png(256));
  fs.writeFileSync(path.join(root, 'docs', 'logo.png'), png(1024));

  console.log('[gen-icons] done: build/icon.ico, build/icon.png, resources/icon.png, tray-16.png, tray-32.png, src/assets/app-icon.png, docs/logo.png');
  win.destroy();
  app.quit();
});
