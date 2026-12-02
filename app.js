/* =========================================================================
 * Miaopaper E2 Web 蓝牙全功能控制台 (app.js)
 * - 零外部依赖：内置 GB2312 完整编解码表、CRC32、SHA-256、5种墨水屏抖动、MQZ1打包与E2模拟器
 * - 严格对齐 firmware/e2_e2s_mp BLE 协议 (0x10..0x35, 0x50..0x54, 0xDD, 预留题库 0x60..0x62)
 * ========================================================================= */

(() => {
  "use strict";

  const LOCK_W = 250;
  const LOCK_H = 122;
  const LOCK_Y_OFFSET = 6;
  const LOCK_BYTES = 4000;

  const PAPER_HEX = "#fafaf5";
  const INK_HEX = "#161618";

  const SVC_MAIN = 0x221f;
  const CHR_MAIN = 0x331f;
  const SVC_RXTX = 0x1f10;
  const CHR_RXTX = 0x1f1f;
  const SVC_BATT = 0x180f;
  const CHR_BATT = 0x2a19;
  const SVC_STOCK_A5 = 0xff00;

  // -------------------- 日志输出 --------------------
  const logBox = document.getElementById("logBox");
  function log(msg, level = "info") {
    const line = document.createElement("div");
    line.className = "log-line" + (level === "err" ? " err" : level === "ok" ? " ok" : "");
    const now = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    line.textContent = `[${now}] ${msg}`;
    logBox.appendChild(line);
    logBox.scrollTop = logBox.scrollHeight;
  }

  if (location.protocol === "file:") {
    document.getElementById("secureHint").style.display = "block";
  } else if (!window.isSecureContext) {
    const hint = document.getElementById("secureHint");
    hint.style.display = "block";
    hint.innerHTML = `当前通过局域网 HTTP (<code>${location.origin}</code>) 访问：推荐使用我为你生成的 <strong>HTTPS 安全隧道网址</strong> 直接打开；若在局域网离线使用，请在安卓 Chrome 地址栏输入 <code>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>，填入 <code>${location.origin}</code> 并设为 Enabled 重启浏览器即可启用蓝牙。`;
  }

  // -------------------- 零依赖 GB2312 完整编解码器 --------------------
  const gbkDecoder = new TextDecoder("gbk", { fatal: false });
  const unicodeToGb2312 = new Map();
  (function initGb2312Table() {
    const pair = new Uint8Array(2);
    for (let hi = 0xa1; hi <= 0xf7; hi++) {
      for (let lo = 0xa1; lo <= 0xfe; lo++) {
        pair[0] = hi;
        pair[1] = lo;
        const ch = gbkDecoder.decode(pair);
        if (ch && ch.length === 1 && ch.charCodeAt(0) !== 0xfffd) {
          const cp = ch.codePointAt(0);
          if (!unicodeToGb2312.has(cp)) {
            unicodeToGb2312.set(cp, (hi << 8) | lo);
          }
        }
      }
    }
  })();

  const CHAR_NORM = {
    "\u00a0": " ",
    "\u2002": " ",
    "\u2003": " ",
    "\u2022": "·",
    "\u2212": "-",
    "\u2013": "-",
    "\u2014": "—",
    "✓": "对",
    "✔": "对",
    "✗": "错",
    "✘": "错",
  };

  function encodeHzkGb2312(str, maxBytes = Infinity) {
    const clean = String(str || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const out = [];
    for (const rawCh of clean) {
      const ch = CHAR_NORM[rawCh] || rawCh;
      const cp = ch.codePointAt(0);
      if (cp === 0x0a) {
        if (out.length + 1 > maxBytes) break;
        out.push(0x0a);
      } else if (cp >= 0x20 && cp <= 0x7e) {
        if (out.length + 1 > maxBytes) break;
        out.push(cp);
      } else if (cp < 0x20 || cp === 0xfeff) {
        continue;
      } else {
        const gb = unicodeToGb2312.get(cp);
        if (out.length + 2 > maxBytes) break;
        if (gb !== undefined) {
          out.push((gb >> 8) & 0xff, gb & 0xff);
        } else {
          out.push(0xa1, 0xa1); // 全角空格安全占位
        }
      }
    }
    return new Uint8Array(out);
  }

  function decodeBookBytesToText(rawBytes) {
    if (
      rawBytes.length >= 3 &&
      rawBytes[0] === 0xef &&
      rawBytes[1] === 0xbb &&
      rawBytes[2] === 0xbf
    ) {
      return { text: new TextDecoder("utf-8").decode(rawBytes.subarray(3)), encName: "UTF-8 BOM" };
    }
    if (rawBytes.length >= 2 && rawBytes[0] === 0xff && rawBytes[1] === 0xfe) {
      return { text: new TextDecoder("utf-16le").decode(rawBytes.subarray(2)), encName: "UTF-16LE" };
    }
    if (rawBytes.length >= 2 && rawBytes[0] === 0xfe && rawBytes[1] === 0xff) {
      return { text: new TextDecoder("utf-16be").decode(rawBytes.subarray(2)), encName: "UTF-16BE" };
    }
    let hasHigh = false;
    for (let i = 0; i < rawBytes.length; i++) {
      if (rawBytes[i] >= 0x80) {
        hasHigh = true;
        break;
      }
    }
    if (!hasHigh) {
      return { text: new TextDecoder("ascii").decode(rawBytes), encName: "ASCII" };
    }
    try {
      const strictUtf8 = new TextDecoder("utf-8", { fatal: true }).decode(rawBytes);
      return { text: strictUtf8, encName: "UTF-8" };
    } catch (_) {
      return { text: gbkDecoder.decode(rawBytes), encName: "GBK/GB2312" };
    }
  }

  // -------------------- IEEE CRC-32 --------------------
  const CRC32_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32Ieee(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  // -------------------- 标签页切换 --------------------
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(btn.dataset.tab).classList.add("active");
    });
  });

  // ====================================================================
  // 模块 A: BLE 通信管理 (GATT 0x221F / 0x331F)
  // ====================================================================
  const ble = {
    device: null,
    server: null,
    mainChr: null,
    rxtxChr: null,
    battChr: null,
    mtu: 244, // Web Bluetooth payload estimate (updated via 0x19)
    notifyQueue: [],
    waiters: [],
  };

  function setBleUiState(connected, name = "") {
    const pill = document.getElementById("bleStatusPill");
    const txt = document.getElementById("bleStatusText");
    pill.classList.toggle("connected", connected);
    txt.textContent = connected ? `已连接 ${name || "MPP_E2S"}` : "未连接设备";
    document.getElementById("btnConnect").disabled = connected;
    document.getElementById("btnDisconnect").disabled = !connected;
    document.getElementById("btnUploadLock").disabled = !connected;
    document.getElementById("btnReadbackLock").disabled = !connected;
    document.getElementById("btnUploadBook").disabled = !connected || !bookState.preparedBytes;
    document.getElementById("btnRefreshBooks").disabled = !connected;
    document.getElementById("btnSyncClock").disabled = !connected;
    document.getElementById("btnSaveSettings").disabled = !connected;
    document.getElementById("btnStartOta").disabled = !connected || !otaState.binBytes;
    document.getElementById("btnUploadMqzBle").disabled = !connected;
  }

  function onMainNotify(ev) {
    const dv = ev.target.value;
    const pkt = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
    for (let i = 0; i < ble.waiters.length; i++) {
      const w = ble.waiters[i];
      if (w.op === null || pkt[0] === w.op) {
        ble.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(pkt);
        return;
      }
    }
    ble.notifyQueue.push(pkt);
    if (ble.notifyQueue.length > 128) ble.notifyQueue.shift();
  }

  function clearBleQueue() {
    ble.notifyQueue.length = 0;
  }

  function pollNotify(op) {
    for (let i = 0; i < ble.notifyQueue.length; i++) {
      if (op === null || ble.notifyQueue[i][0] === op) {
        return ble.notifyQueue.splice(i, 1)[0];
      }
    }
    return null;
  }

  function awaitNotify(op, timeoutMs = 5000) {
    const queued = pollNotify(op);
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const w = {
        op,
        resolve,
        timer: setTimeout(() => {
          const idx = ble.waiters.indexOf(w);
          if (idx >= 0) ble.waiters.splice(idx, 1);
          reject(new Error(`等待设备指令 0x${(op || 0).toString(16).toUpperCase()} 响应超时`));
        }, timeoutMs),
      };
      ble.waiters.push(w);
    });
  }

  async function writeMain(bytes, withResponse = true) {
    if (!ble.mainChr) throw new Error("蓝牙未连接");
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        if (withResponse && ble.mainChr.writeValueWithResponse) {
          await ble.mainChr.writeValueWithResponse(u8);
        } else if (!withResponse && ble.mainChr.writeValueWithoutResponse) {
          await ble.mainChr.writeValueWithoutResponse(u8);
        } else {
          await ble.mainChr.writeValue(u8);
        }
        return;
      } catch (err) {
        const msg = String((err && err.message) || err);
        if (attempt < 3 && /in progress|busy|GATT Error/i.test(msg)) {
          await new Promise((r) => setTimeout(r, 18 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
  }

  async function syncDeviceClock() {
    if (!ble.rxtxChr) return;
    const now = new Date();
    const localUnix = Math.floor((now.getTime() - now.getTimezoneOffset() * 60000) / 1000) >>> 0;
    const year = now.getFullYear();
    const month = now.getMonth() + 1;
    const day = now.getDate();
    const dow = now.getDay();
    const week = dow === 0 ? 7 : dow;

    const pkt = new Uint8Array([
      0xdd,
      (localUnix >>> 24) & 0xff,
      (localUnix >>> 16) & 0xff,
      (localUnix >>> 8) & 0xff,
      localUnix & 0xff,
      (year >>> 8) & 0xff,
      year & 0xff,
      month,
      day,
      week,
    ]);
    if (ble.rxtxChr.writeValueWithoutResponse) {
      await ble.rxtxChr.writeValueWithoutResponse(pkt);
    } else {
      await ble.rxtxChr.writeValue(pkt);
    }
    log(`已同步本地时间至设备: ${now.toLocaleString("zh-CN")}`, "ok");
  }

  async function queryDeviceTelemetry() {
    try {
      clearBleQueue();
      await writeMain([0x19], true);
      const st = await awaitNotify(0x19, 2500);
      const bookCnt = st[2];
      const lockOk = st[3];
      const attMtu = st[4] || 247;
      ble.mtu = Math.max(23, attMtu);
      document.getElementById("devStoreStatus").textContent =
        `${bookCnt} 本电子书 · 锁屏图: ${lockOk ? "已配置" : "未上传"}`;
      document.getElementById("devMtuInfo").textContent = `${ble.mtu} Bytes`;
    } catch (e) {
      log(`读取 0x19 状态跳过: ${e.message}`);
    }

    try {
      clearBleQueue();
      await writeMain([0x34], true);
      const cfg = await awaitNotify(0x34, 2000);
      if (cfg.length >= 6) {
        document.getElementById("selSleepIdx").value = String(cfg[2]);
        document.getElementById("devFwVer").textContent = `v${cfg[3]}.${cfg[4]}.${cfg[5]}`;
      }
    } catch (_) {}

    try {
      clearBleQueue();
      await writeMain([0x50], true);
      const ota = await awaitNotify(0x50, 2000);
      if (ota.length >= 10 && ota[1] === 0x00) {
        const slot = ota[7];
        const flags = ota[8];
        const batt = ota[9];
        const charging = (flags & 1) !== 0;
        const hasStock = (flags & 4) !== 0;
        const locked = (flags & 8) !== 0;
        const hasBl = (flags & 16) !== 0;
        document.getElementById("devSlotInfo").textContent =
          `ota_${slot} (${hasBl ? "E2S 带背光" : "E2 无背光"} · 原厂备份槽: ${hasStock ? "完好" : "未知"}${locked ? " · 当前已锁屏" : ""})`;
        document.getElementById("devBattery").textContent =
          `${batt}% ${charging ? "⚡充电中" : "(放电中)"}`;
      }
    } catch (_) {}
  }

  document.getElementById("btnConnect").addEventListener("click", async () => {
    if (!navigator.bluetooth) {
      log("当前浏览器环境不支持 Web Bluetooth！请用 Chrome 或 Edge 打开启动脚本提供的 http://127.0.0.1:8765 地址。", "err");
      return;
    }
    try {
      const showAll = document.getElementById("chkAllBle").checked;
      const reqOpts = {
        optionalServices: [SVC_MAIN, SVC_RXTX, SVC_BATT, SVC_STOCK_A5],
      };
      if (showAll) {
        reqOpts.acceptAllDevices = true;
      } else {
        reqOpts.filters = [{ namePrefix: "MPP" }, { namePrefix: "Paperang" }];
      }

      log("正在扫描蓝牙设备…");
      const device = await navigator.bluetooth.requestDevice(reqOpts);
      device.addEventListener("gattserverdisconnected", () => {
        log("蓝牙连接已断开");
        ble.server = null;
        ble.mainChr = null;
        ble.rxtxChr = null;
        setBleUiState(false);
      });

      const server = await device.gatt.connect();
      ble.device = device;
      ble.server = server;

      let mainSvc = null;
      try {
        mainSvc = await server.getPrimaryService(SVC_MAIN);
      } catch (_) {
        // 检测是否连上了还没刷过机的原厂 Paperang_E2
        try {
          await server.getPrimaryService(SVC_STOCK_A5);
          server.disconnect();
          log("检测到你的 E2 当前运行的是【原厂单词卡固件 (Paperang_E2)】！首次刷入请先用开源仓库 Release 里的 E2SFlash 安卓 App 无线刷入一次 Miaopaper 固件（无需拆机），之后即可用本网页全功能直连！", "err");
          return;
        } catch (e2) {
          server.disconnect();
          throw new Error("未找到 Miaopaper 0x221F 服务，请确认设备已开启蓝牙");
        }
      }

      ble.mainChr = await mainSvc.getCharacteristic(CHR_MAIN);
      await ble.mainChr.startNotifications();
      ble.mainChr.addEventListener("characteristicvaluechanged", onMainNotify);

      try {
        const rxSvc = await server.getPrimaryService(SVC_RXTX);
        ble.rxtxChr = await rxSvc.getCharacteristic(CHR_RXTX);
      } catch (_) {
        ble.rxtxChr = null;
      }

      setBleUiState(true, device.name || "MPP_E2S");
      log(`蓝牙连接成功: ${device.name || "MPP_E2S"}`, "ok");

      setTimeout(async () => {
        if (!ble.mainChr) return;
        await syncDeviceClock().catch(() => {});
        await queryDeviceTelemetry();
      }, 600);
    } catch (err) {
      log(`连接失败: ${err.message}`, "err");
    }
  });

  document.getElementById("btnDisconnect").addEventListener("click", () => {
    if (ble.device && ble.device.gatt.connected) {
      ble.device.gatt.disconnect();
    }
  });

  document.getElementById("btnSyncClock").addEventListener("click", () => {
    syncDeviceClock().catch((e) => log(e.message, "err"));
  });

  document.getElementById("btnSaveSettings").addEventListener("click", async () => {
    try {
      const sleepIdx = parseInt(document.getElementById("selSleepIdx").value, 10) || 2;
      clearBleQueue();
      await writeMain([0x35, 1, sleepIdx], true);
      const ack = await awaitNotify(0x35, 3000);
      if (ack[1] !== 0x00) throw new Error("设备拒绝保存设置（是否处于锁屏状态？）");
      log("设备自动锁屏时长设置已保存！", "ok");
    } catch (e) {
      log(`保存设置失败: ${e.message}`, "err");
    }
  });

  // ====================================================================
  // 模块 B: 墨水屏壁纸工坊 (250×122 裁剪 + 锐化 + 5种抖动 + 4000B打包)
  // ====================================================================
  const BAYER_4X4 = [
    1, 9, 3, 11,
    13, 5, 15, 7,
    4, 12, 2, 10,
    16, 8, 14, 6,
  ];

  const wpState = {
    img: null,
    fileName: "wallpaper",
    offsetX: 0,
    offsetY: 0,
    zoom: 1.0,
    rotation: 0,
    fit: "fill",     // fill | contain
    portrait: false, // false=250x122, true=122x250 竖握
    dither: "atkinson",
    brightness: 0,
    contrast: 10,
    sharpen: 0.65,
    invert: false,
    payload: new Uint8Array(LOCK_BYTES),
    bits: new Uint8Array(LOCK_W * LOCK_H),
  };

  const cropCanvas = document.getElementById("cropCanvas");
  const cropCtx = cropCanvas.getContext("2d");
  const epdCanvas = document.getElementById("epdPreviewCanvas");
  const epdCtx = epdCanvas.getContext("2d");

  function createDemoArtwork() {
    const c = document.createElement("canvas");
    c.width = 500;
    c.height = 244;
    const ctx = c.getContext("2d");
    const grad = ctx.createLinearGradient(0, 0, 500, 244);
    grad.addColorStop(0, "#1e3c72");
    grad.addColorStop(0.55, "#f3904f");
    grad.addColorStop(1, "#fff6e5");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 500, 244);

    // 远山与落日插画风示例，直观展示抖动过渡
    ctx.fillStyle = "#ffdf85";
    ctx.beginPath();
    ctx.arc(365, 82, 42, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = "#35495e";
    ctx.beginPath();
    ctx.moveTo(0, 244);
    ctx.lineTo(110, 118);
    ctx.lineTo(235, 195);
    ctx.lineTo(340, 128);
    ctx.lineTo(500, 210);
    ctx.lineTo(500, 244);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#19222d";
    ctx.beginPath();
    ctx.moveTo(0, 244);
    ctx.lineTo(70, 165);
    ctx.lineTo(185, 222);
    ctx.lineTo(290, 168);
    ctx.lineTo(430, 232);
    ctx.lineTo(500, 195);
    ctx.lineTo(500, 244);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 28px 'Microsoft YaHei', sans-serif";
    ctx.fillText("上岸必胜 · E2", 26, 56);
    ctx.font = "16px 'Microsoft YaHei', sans-serif";
    ctx.fillText("拖入任意彩色图片实时预览墨水屏壁纸", 26, 86);

    const img = new Image();
    img.onload = () => {
      wpState.img = img;
      renderAllWallpaperViews();
    };
    img.src = c.toDataURL("image/png");
  }

  function getTargetSize() {
    return wpState.portrait ? { w: LOCK_H, h: LOCK_W } : { w: LOCK_W, h: LOCK_H };
  }

  function computeLogicalScale(img) {
    const { w: tw, h: th } = getTargetSize();
    const swap = Math.abs(wpState.rotation % 180) === 90;
    const rw = Math.max(1, swap ? img.naturalHeight || img.height : img.naturalWidth || img.width);
    const rh = Math.max(1, swap ? img.naturalWidth || img.width : img.naturalHeight || img.height);
    const base = wpState.fit === "fill" ? Math.max(tw / rw, th / rh) : Math.min(tw / rw, th / rh);
    return base * wpState.zoom;
  }

  function composeGrayFrame() {
    const img = wpState.img;
    if (!img) return new Float32Array(LOCK_W * LOCK_H).fill(255);

    const { w: tw, h: th } = getTargetSize();
    const off = document.createElement("canvas");
    off.width = tw;
    off.height = th;
    const octx = off.getContext("2d");
    octx.fillStyle = "#ffffff";
    octx.fillRect(0, 0, tw, th);

    const scale = computeLogicalScale(img);
    octx.save();
    octx.translate(tw / 2 + wpState.offsetX, th / 2 + wpState.offsetY);
    if (wpState.rotation) octx.rotate((wpState.rotation * Math.PI) / 180);
    octx.scale(scale, scale);
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    octx.drawImage(img, -iw / 2, -ih / 2);
    octx.restore();

    // 若为竖握壁纸 (122x250)，逆时针转 90° 写入 250x122 逻辑帧
    let finalCanvas = off;
    if (wpState.portrait) {
      finalCanvas = document.createElement("canvas");
      finalCanvas.width = LOCK_W;
      finalCanvas.height = LOCK_H;
      const fctx = finalCanvas.getContext("2d");
      fctx.translate(0, LOCK_H);
      fctx.rotate(-Math.PI / 2);
      fctx.drawImage(off, 0, 0);
    }

    const rgba = finalCanvas.getContext("2d").getImageData(0, 0, LOCK_W, LOCK_H).data;
    const n = LOCK_W * LOCK_H;
    const rawGray = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      rawGray[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
    }

    // 3x3 UnsharpMask 锐化增强
    const sharpAmt = wpState.sharpen;
    const sharpGray = new Float32Array(n);
    if (sharpAmt > 0.01) {
      for (let y = 0; y < LOCK_H; y++) {
        for (let x = 0; x < LOCK_W; x++) {
          const idx = y * LOCK_W + x;
          if (x === 0 || x === LOCK_W - 1 || y === 0 || y === LOCK_H - 1) {
            sharpGray[idx] = rawGray[idx];
            continue;
          }
          const blur =
            (rawGray[idx - LOCK_W - 1] +
              2 * rawGray[idx - LOCK_W] +
              rawGray[idx - LOCK_W + 1] +
              2 * rawGray[idx - 1] +
              4 * rawGray[idx] +
              2 * rawGray[idx + 1] +
              rawGray[idx + LOCK_W - 1] +
              2 * rawGray[idx + LOCK_W] +
              rawGray[idx + LOCK_W + 1]) /
            16;
          sharpGray[idx] = rawGray[idx] + (rawGray[idx] - blur) * (sharpAmt * 1.4);
        }
      }
    } else {
      sharpGray.set(rawGray);
    }

    const cv = wpState.contrast * 1.6;
    const cFactor = (259 * (cv + 255)) / (255 * (259 - cv));
    const bDelta = wpState.brightness * 1.25;

    for (let i = 0; i < n; i++) {
      let v = sharpGray[i];
      if (wpState.contrast !== 0) v = (v - 128) * cFactor + 128;
      if (wpState.brightness !== 0) v += bDelta;
      v = Math.max(0, Math.min(255, v));
      sharpGray[i] = wpState.invert ? 255 - v : v;
    }
    return sharpGray;
  }

  function otsuThreshold(gray) {
    const hist = new Int32Array(256);
    for (let i = 0; i < gray.length; i++) hist[Math.round(gray[i])]++;
    let sumTotal = 0;
    for (let t = 0; t < 256; t++) sumTotal += t * hist[t];
    let sumB = 0;
    let wB = 0;
    let maxVar = -1;
    let bestT = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = gray.length - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const mB = sumB / wB;
      const mF = (sumTotal - sumB) / wF;
      const v = wB * wF * (mB - mF) * (mB - mF);
      if (v > maxVar) {
        maxVar = v;
        bestT = t;
      }
    }
    return bestT;
  }

  function runDither(graySrc, mode) {
    const n = LOCK_W * LOCK_H;
    const work = new Float32Array(graySrc);
    const isBlack = new Uint8Array(n);

    if (mode === "threshold") {
      const t = wpState.brightness === 0 ? otsuThreshold(work) : Math.max(8, Math.min(248, 128 - wpState.brightness * 1.1));
      for (let i = 0; i < n; i++) isBlack[i] = work[i] < t ? 1 : 0;
      return isBlack;
    }

    if (mode === "bayer") {
      for (let y = 0; y < LOCK_H; y++) {
        const row = y * LOCK_W;
        const by = (y & 3) << 2;
        for (let x = 0; x < LOCK_W; x++) {
          const thr = BAYER_4X4[by | (x & 3)] * 16 - 8;
          isBlack[row + x] = work[row + x] < thr ? 1 : 0;
        }
      }
      return isBlack;
    }

    if (mode === "atkinson") {
      for (let y = 0; y < LOCK_H; y++) {
        const row = y * LOCK_W;
        for (let x = 0; x < LOCK_W; x++) {
          const idx = row + x;
          const old = work[idx];
          const nv = old < 128 ? 0 : 255;
          isBlack[idx] = nv === 0 ? 1 : 0;
          const err = (old - nv) / 8;
          if (x + 1 < LOCK_W) work[idx + 1] += err;
          if (x + 2 < LOCK_W) work[idx + 2] += err;
          if (y + 1 < LOCK_H) {
            const nr = idx + LOCK_W;
            if (x > 0) work[nr - 1] += err;
            work[nr] += err;
            if (x + 1 < LOCK_W) work[nr + 1] += err;
          }
          if (y + 2 < LOCK_H) work[idx + LOCK_W * 2] += err;
        }
      }
      return isBlack;
    }

    if (mode === "floyd") {
      for (let y = 0; y < LOCK_H; y++) {
        const row = y * LOCK_W;
        for (let x = 0; x < LOCK_W; x++) {
          const idx = row + x;
          const old = work[idx];
          const nv = old < 128 ? 0 : 255;
          isBlack[idx] = nv === 0 ? 1 : 0;
          const err = old - nv;
          if (x + 1 < LOCK_W) work[idx + 1] += (err * 7) / 16;
          if (y + 1 < LOCK_H) {
            const nr = idx + LOCK_W;
            if (x > 0) work[nr - 1] += (err * 3) / 16;
            work[nr] += (err * 5) / 16;
            if (x + 1 < LOCK_W) work[nr + 1] += err / 16;
          }
        }
      }
      return isBlack;
    }

    // stucki
    for (let y = 0; y < LOCK_H; y++) {
      const row = y * LOCK_W;
      for (let x = 0; x < LOCK_W; x++) {
        const idx = row + x;
        const old = work[idx];
        const nv = old < 128 ? 0 : 255;
        isBlack[idx] = nv === 0 ? 1 : 0;
        const err = (old - nv) / 42;
        if (x + 1 < LOCK_W) work[idx + 1] += err * 8;
        if (x + 2 < LOCK_W) work[idx + 2] += err * 4;
        if (y + 1 < LOCK_H) {
          const r1 = idx + LOCK_W;
          if (x > 1) work[r1 - 2] += err * 2;
          if (x > 0) work[r1 - 1] += err * 4;
          work[r1] += err * 8;
          if (x + 1 < LOCK_W) work[r1 + 1] += err * 4;
          if (x + 2 < LOCK_W) work[r1 + 2] += err * 2;
        }
        if (y + 2 < LOCK_H) {
          const r2 = idx + LOCK_W * 2;
          if (x > 1) work[r2 - 2] += err;
          if (x > 0) work[r2 - 1] += err * 2;
          work[r2] += err * 4;
          if (x + 1 < LOCK_W) work[r2 + 1] += err * 2;
          if (x + 2 < LOCK_W) work[r2 + 2] += err;
        }
      }
    }
    return isBlack;
  }

  function packLockPayload(isBlack) {
    const payload = new Uint8Array(LOCK_BYTES);
    for (let y = 0; y < LOCK_H; y++) {
      const sy = y + LOCK_Y_OFFSET;
      const bandBase = (sy >> 3) * LOCK_W;
      const mask = 1 << (sy & 7);
      const row = y * LOCK_W;
      for (let x = 0; x < LOCK_W; x++) {
        if (isBlack[row + x]) {
          payload[bandBase + x] |= mask;
        }
      }
    }
    return payload;
  }

  function unpackLockPayload(payload) {
    const isBlack = new Uint8Array(LOCK_W * LOCK_H);
    for (let y = 0; y < LOCK_H; y++) {
      const sy = y + LOCK_Y_OFFSET;
      const bandBase = (sy >> 3) * LOCK_W;
      const mask = 1 << (sy & 7);
      const row = y * LOCK_W;
      for (let x = 0; x < LOCK_W; x++) {
        isBlack[row + x] = payload[bandBase + x] & mask ? 1 : 0;
      }
    }
    return isBlack;
  }

  function drawBitsToCanvas(isBlack, canvas, scale = 1, portraitUpright = false) {
    const tmp = document.createElement("canvas");
    tmp.width = LOCK_W;
    tmp.height = LOCK_H;
    const tctx = tmp.getContext("2d");
    const id = tctx.createImageData(LOCK_W, LOCK_H);
    const d = id.data;
    for (let i = 0; i < isBlack.length; i++) {
      const p = i * 4;
      if (isBlack[i]) {
        d[p] = 22;
        d[p + 1] = 22;
        d[p + 2] = 24;
        d[p + 3] = 255;
      } else {
        d[p] = 250;
        d[p + 1] = 250;
        d[p + 2] = 245;
        d[p + 3] = 255;
      }
    }
    tctx.putImageData(id, 0, 0);

    if (portraitUpright) {
      canvas.width = LOCK_H * scale;
      canvas.height = LOCK_W * scale;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = false;
      ctx.save();
      ctx.translate(canvas.width, 0);
      ctx.rotate(Math.PI / 2);
      ctx.drawImage(tmp, 0, 0, LOCK_W * scale, LOCK_H * scale);
      ctx.restore();
    } else {
      canvas.width = LOCK_W * scale;
      canvas.height = LOCK_H * scale;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(tmp, 0, 0, canvas.width, canvas.height);
    }
  }

  function drawCropStage() {
    const cw = cropCanvas.width;
    const ch = cropCanvas.height;
    cropCtx.fillStyle = "#181b20";
    cropCtx.fillRect(0, 0, cw, ch);
    if (!wpState.img) return;

    const { w: tw, h: th } = getTargetSize();
    const ratio = tw / th;
    let boxW = cw * 0.82;
    let boxH = boxW / ratio;
    if (boxH > ch * 0.82) {
      boxH = ch * 0.82;
      boxW = boxH * ratio;
    }
    const bx = (cw - boxW) / 2;
    const by = (ch - boxH) / 2;
    const k = boxW / tw;

    cropCtx.fillStyle = PAPER_HEX;
    cropCtx.fillRect(bx, by, boxW, boxH);

    const scale = computeLogicalScale(wpState.img) * k;
    const iw = wpState.img.naturalWidth || wpState.img.width;
    const ih = wpState.img.naturalHeight || wpState.img.height;

    cropCtx.save();
    cropCtx.translate(cw / 2 + wpState.offsetX * k, ch / 2 + wpState.offsetY * k);
    if (wpState.rotation) cropCtx.rotate((wpState.rotation * Math.PI) / 180);
    cropCtx.scale(scale, scale);
    cropCtx.drawImage(wpState.img, -iw / 2, -ih / 2);
    cropCtx.restore();

    // 外部半透明遮罩
    cropCtx.fillStyle = "rgba(12, 14, 18, 0.58)";
    cropCtx.fillRect(0, 0, cw, by);
    cropCtx.fillRect(0, by + boxH, cw, ch - (by + boxH));
    cropCtx.fillRect(0, by, bx, boxH);
    cropCtx.fillRect(bx + boxW, by, cw - (bx + boxW), boxH);

    // 三分网格与边框
    cropCtx.strokeStyle = "rgba(255,255,255,0.25)";
    cropCtx.lineWidth = 1;
    for (let i = 1; i <= 2; i++) {
      cropCtx.beginPath();
      cropCtx.moveTo(bx + (boxW * i) / 3, by);
      cropCtx.lineTo(bx + (boxW * i) / 3, by + boxH);
      cropCtx.moveTo(bx, by + (boxH * i) / 3);
      cropCtx.lineTo(bx + boxW, by + (boxH * i) / 3);
      cropCtx.stroke();
    }
    cropCtx.strokeStyle = "#ffffff";
    cropCtx.lineWidth = 1.5;
    cropCtx.strokeRect(bx, by, boxW, boxH);
  }

  function renderAllWallpaperViews() {
    drawCropStage();
    const gray = composeGrayFrame();
    const mainBits = runDither(gray, wpState.dither);
    wpState.bits = mainBits;
    wpState.payload = packLockPayload(mainBits);

    drawBitsToCanvas(mainBits, epdCanvas, 2, wpState.portrait);

    let blackCount = 0;
    for (let i = 0; i < mainBits.length; i++) blackCount += mainBits[i];
    const inkPct = Math.round((blackCount * 100) / mainBits.length);
    document.getElementById("wpInfoBadge").textContent =
      `4000 B · 墨点覆盖 ${inkPct}% · ${wpState.portrait ? "竖屏 122×250" : "横屏 250×122"}`;

    // 四宫格实时对比
    const cmpMap = [
      ["atkinson", "cmpAtkinson"],
      ["floyd", "cmpFloyd"],
      ["bayer", "cmpBayer"],
      ["threshold", "cmpThreshold"],
    ];
    for (const [m, cid] of cmpMap) {
      const b = m === wpState.dither ? mainBits : runDither(gray, m);
      drawBitsToCanvas(b, document.getElementById(cid), 1, wpState.portrait);
    }
  }

  // 裁剪拖拽、双指捏合缩放（安卓触屏原生支持）与鼠标滚轮缩放
  const activePointers = new Map();
  let lastPinchDist = 0;
  let lastCenter = null;

  function getPointersInfo() {
    const pts = Array.from(activePointers.values());
    if (pts.length === 1) {
      return { cx: pts[0].x, cy: pts[0].y, dist: 0 };
    }
    const dx = pts[1].x - pts[0].x;
    const dy = pts[1].y - pts[0].y;
    return {
      cx: (pts[0].x + pts[1].x) / 2,
      cy: (pts[0].y + pts[1].y) / 2,
      dist: Math.hypot(dx, dy),
    };
  }

  cropCanvas.addEventListener("pointerdown", (e) => {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    cropCanvas.setPointerCapture(e.pointerId);
    const info = getPointersInfo();
    lastCenter = { x: info.cx, y: info.cy };
    lastPinchDist = info.dist;
  });

  cropCanvas.addEventListener("pointermove", (e) => {
    if (!activePointers.has(e.pointerId)) return;
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const info = getPointersInfo();
    const rect = cropCanvas.getBoundingClientRect();
    const cssScale = cropCanvas.width / Math.max(1, rect.width);
    const { w: tw, h: th } = getTargetSize();
    const k = Math.min((cropCanvas.width * 0.82) / tw, (cropCanvas.height * 0.82) / th);

    if (lastCenter) {
      const dx = (info.cx - lastCenter.x) * cssScale;
      const dy = (info.cy - lastCenter.y) * cssScale;
      wpState.offsetX += dx / k;
      wpState.offsetY += dy / k;
    }
    if (activePointers.size >= 2 && lastPinchDist > 8 && info.dist > 8) {
      const ratio = info.dist / lastPinchDist;
      wpState.zoom = Math.max(0.25, Math.min(4.0, wpState.zoom * ratio));
      document.getElementById("rngZoom").value = String(Math.round(wpState.zoom * 100));
      document.getElementById("valZoom").textContent = `${wpState.zoom.toFixed(2)}×`;
    }
    lastCenter = { x: info.cx, y: info.cy };
    lastPinchDist = info.dist;
    renderAllWallpaperViews();
  });

  const endPointer = (e) => {
    activePointers.delete(e.pointerId);
    if (activePointers.size > 0) {
      const info = getPointersInfo();
      lastCenter = { x: info.cx, y: info.cy };
      lastPinchDist = info.dist;
    } else {
      lastCenter = null;
      lastPinchDist = 0;
    }
  };
  cropCanvas.addEventListener("pointerup", endPointer);
  cropCanvas.addEventListener("pointercancel", endPointer);
  cropCanvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.08 : 0.92;
    wpState.zoom = Math.max(0.25, Math.min(4.0, wpState.zoom * factor));
    document.getElementById("rngZoom").value = String(Math.round(wpState.zoom * 100));
    document.getElementById("valZoom").textContent = `${wpState.zoom.toFixed(2)}×`;
    renderAllWallpaperViews();
  }, { passive: false });

  function loadUserImageFile(file) {
    if (!file) return;
    wpState.fileName = (file.name || "wallpaper").replace(/\.[^.]+$/, "") || "wallpaper";
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      wpState.img = img;
      wpState.offsetX = 0;
      wpState.offsetY = 0;
      wpState.zoom = 1.0;
      document.getElementById("rngZoom").value = "100";
      document.getElementById("valZoom").textContent = "1.00×";
      renderAllWallpaperViews();
      log(`已载入图片: ${file.name} (${img.naturalWidth}×${img.naturalHeight})`, "ok");
    };
    img.src = url;
  }

  const imgDropzone = document.getElementById("imgDropzone");
  const imgFileInput = document.getElementById("imgFileInput");
  imgDropzone.addEventListener("click", () => imgFileInput.click());
  imgFileInput.addEventListener("change", (e) => loadUserImageFile(e.target.files[0]));
  imgDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    imgDropzone.classList.add("dragover");
  });
  imgDropzone.addEventListener("dragleave", () => imgDropzone.classList.remove("dragover"));
  imgDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    imgDropzone.classList.remove("dragover");
    if (e.dataTransfer.files[0]) loadUserImageFile(e.dataTransfer.files[0]);
  });
  window.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items || [];
    for (const it of items) {
      if (it.type.startsWith("image/")) {
        loadUserImageFile(it.getAsFile());
        break;
      }
    }
  });

  function selectDitherMode(mode) {
    wpState.dither = mode;
    document.querySelectorAll("#ditherSegGroup .seg-btn").forEach((b) =>
      b.classList.toggle("active", b.dataset.mode === mode)
    );
    document.querySelectorAll(".mini-card").forEach((c) =>
      c.classList.toggle("active", c.dataset.mode === mode)
    );
    document.getElementById("lblBrightness").textContent = mode === "threshold" ? "阈值偏移" : "亮度";
    renderAllWallpaperViews();
  }

  document.querySelectorAll("#ditherSegGroup .seg-btn").forEach((b) =>
    b.addEventListener("click", () => selectDitherMode(b.dataset.mode))
  );
  document.querySelectorAll(".mini-card").forEach((c) =>
    c.addEventListener("click", () => selectDitherMode(c.dataset.mode))
  );

  document.getElementById("rngBrightness").addEventListener("input", (e) => {
    wpState.brightness = parseInt(e.target.value, 10);
    document.getElementById("valBrightness").textContent =
      wpState.brightness > 0 ? `+${wpState.brightness}` : String(wpState.brightness);
    renderAllWallpaperViews();
  });
  document.getElementById("rngContrast").addEventListener("input", (e) => {
    wpState.contrast = parseInt(e.target.value, 10);
    document.getElementById("valContrast").textContent =
      wpState.contrast > 0 ? `+${wpState.contrast}` : String(wpState.contrast);
    renderAllWallpaperViews();
  });
  document.getElementById("rngSharpen").addEventListener("input", (e) => {
    wpState.sharpen = parseInt(e.target.value, 10) / 100;
    document.getElementById("valSharpen").textContent = wpState.sharpen.toFixed(2);
    renderAllWallpaperViews();
  });
  document.getElementById("rngZoom").addEventListener("input", (e) => {
    wpState.zoom = parseInt(e.target.value, 10) / 100;
    document.getElementById("valZoom").textContent = `${wpState.zoom.toFixed(2)}×`;
    renderAllWallpaperViews();
  });

  document.getElementById("btnRotateImg").addEventListener("click", () => {
    wpState.rotation = (wpState.rotation + 90) % 360;
    wpState.offsetX = 0;
    wpState.offsetY = 0;
    renderAllWallpaperViews();
  });
  document.getElementById("btnFitToggle").addEventListener("click", () => {
    wpState.fit = wpState.fit === "fill" ? "contain" : "fill";
    wpState.offsetX = 0;
    wpState.offsetY = 0;
    wpState.zoom = 1.0;
    renderAllWallpaperViews();
  });
  document.getElementById("btnOrientToggle").addEventListener("click", (e) => {
    wpState.portrait = !wpState.portrait;
    wpState.offsetX = 0;
    wpState.offsetY = 0;
    e.target.textContent = wpState.portrait ? "方向：竖屏 (122×250)" : "方向：横屏 (250×122)";
    renderAllWallpaperViews();
  });
  document.getElementById("btnInvertImg").addEventListener("click", () => {
    wpState.invert = !wpState.invert;
    renderAllWallpaperViews();
  });
  document.getElementById("btnResetImg").addEventListener("click", () => {
    wpState.offsetX = 0;
    wpState.offsetY = 0;
    wpState.zoom = 1.0;
    wpState.rotation = 0;
    wpState.fit = "fill";
    wpState.brightness = 0;
    wpState.contrast = 10;
    wpState.sharpen = 0.65;
    wpState.invert = false;
    document.getElementById("rngBrightness").value = "0";
    document.getElementById("valBrightness").textContent = "0";
    document.getElementById("rngContrast").value = "10";
    document.getElementById("valContrast").textContent = "+10";
    document.getElementById("rngSharpen").value = "65";
    document.getElementById("valSharpen").textContent = "0.65";
    document.getElementById("rngZoom").value = "100";
    document.getElementById("valZoom").textContent = "1.00×";
    renderAllWallpaperViews();
  });

  function downloadBlob(bytes, filename, mime = "application/octet-stream") {
    const blob = new Blob([bytes], { type: mime });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1500);
  }

  document.getElementById("btnDownloadLockBin").addEventListener("click", () => {
    downloadBlob(wpState.payload, `${wpState.fileName}_${wpState.dither}_4000B.bin`);
    log(`已下载 4000B 壁纸数据包: ${wpState.fileName}_${wpState.dither}_4000B.bin`, "ok");
  });

  document.getElementById("btnDownloadLockPng").addEventListener("click", () => {
    epdCanvas.toBlob((blob) => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${wpState.fileName}_${wpState.dither}_preview.png`;
      a.click();
    });
  });

  // BLE 上传 4000B 锁屏壁纸 (0x30 -> 0x31 -> 0x32)
  document.getElementById("btnUploadLock").addEventListener("click", async () => {
    const wrap = document.getElementById("wpProgressWrap");
    const fill = document.getElementById("wpProgressFill");
    const txt = document.getElementById("wpProgressText");
    wrap.style.display = "block";
    fill.style.width = "0%";
    try {
      clearBleQueue();
      await writeMain([0x30, 0x00, (LOCK_BYTES >> 8) & 0xff, LOCK_BYTES & 0xff], true);
      const bAck = await awaitNotify(0x30, 5000);
      if (bAck[1] !== 0x00) {
        throw new Error(bAck[1] === 0xff ? "设备已锁屏或拒绝写入，请先按住 ○ 1秒解锁 E2" : `错误码 0x${bAck[1].toString(16)}`);
      }

      const chunkMax = Math.max(20, Math.min(200, ble.mtu - 6));
      let off = 0;
      while (off < LOCK_BYTES) {
        const take = Math.min(chunkMax, LOCK_BYTES - off);
        const pkt = new Uint8Array(3 + take);
        pkt[0] = 0x31;
        pkt[1] = (off >> 8) & 0xff;
        pkt[2] = off & 0xff;
        pkt.set(wpState.payload.subarray(off, off + take), 3);

        clearBleQueue();
        await writeMain(pkt, true);
        const dAck = await awaitNotify(0x31, 5000);
        if (dAck[1] !== 0x00) throw new Error(`分片写入失败 @ ${off}`);
        off += take;
        const pct = Math.round((off * 100) / LOCK_BYTES);
        fill.style.width = `${pct}%`;
        txt.textContent = `正在写入壁纸: ${off} / ${LOCK_BYTES} B (${pct}%)`;
      }

      clearBleQueue();
      await writeMain([0x32], true);
      const eAck = await awaitNotify(0x32, 5000);
      if (eAck[1] !== 0x00) throw new Error("提交保存壁纸失败");

      txt.textContent = "壁纸上传完成！在 E2【设置 -> 锁屏展示】切为【锁屏图】即可生效。";
      log("4000B 墨水屏壁纸已成功刷入 E2！", "ok");
      await queryDeviceTelemetry();
    } catch (e) {
      txt.textContent = `上传失败: ${e.message}`;
      log(`上传壁纸失败: ${e.message}`, "err");
    }
  });

  // BLE 回读机内壁纸 (0x33)
  document.getElementById("btnReadbackLock").addEventListener("click", async () => {
    try {
      log("正在从 E2 回读机内锁屏图 (4000 B)…");
      const buf = new Uint8Array(LOCK_BYTES);
      let off = 0;
      while (off < LOCK_BYTES) {
        clearBleQueue();
        await writeMain([0x33, (off >> 8) & 0xff, off & 0xff], true);
        const rsp = await awaitNotify(0x33, 4000);
        if (rsp.length === 2 && rsp[1] === 0xfe) {
          throw new Error("当前连接 MTU 过小，不支持分块回读");
        }
        if (rsp.length >= 3 && rsp[1] === 0xff && rsp[2] === 0xff) break;
        const dlen = rsp.length - 3;
        if (dlen <= 0) break;
        buf.set(rsp.subarray(3, 3 + Math.min(dlen, LOCK_BYTES - off)), off);
        off += dlen;
      }
      const bits = unpackLockPayload(buf);
      wpState.bits = bits;
      wpState.payload = buf;
      drawBitsToCanvas(bits, epdCanvas, 2, false);
      log("已成功回读 E2 机内锁屏壁纸并显示在预览屏！", "ok");
    } catch (e) {
      log(`回读锁屏图失败: ${e.message}`, "err");
    }
  });

  // ====================================================================
  // 模块 C: 考公 / 计算机 / 法规题库编辑器 + MQZ1 打包 + E2 五键模拟器
  // ====================================================================
  const SAMPLE_QUIZ_TXT = `Q: 【行政法】根据《行政处罚法》，下列哪一项属于行政处罚中的行为罚（能力罚）？
A: 行政拘留
B: 责令停产停业
C: 没收违法所得
D: 通报批评
ANS: B
EXP: 责令停产停业、暂扣或吊销许可证件属于限制或剥夺行为能力的行为罚；A为人身罚，C为财产罚，D为声誉罚。

Q: 【计算机408】在 TCP 协议中，客户端主动发起关闭连接（四次挥手）时发送的首个报文段标志位是？
A: SYN=1, ACK=0
B: FIN=1, RST=1
C: FIN=1, ACK=1（或FIN=1）
D: SYN=1, FIN=1
ANS: C
EXP: 主动关闭方发送 FIN=1 报文段表示本端无数据再发，但仍可接收对端数据（半关闭状态）。

Q: 【民法典】不满八周岁的未成年人为无民事行为能力人，由其法定代理人代理实施民事法律行为。但可以独立实施纯获利益的民事法律行为吗？
A: 可以独立实施
B: 一律无效，必须由法定代理人代理
C: 经法定代理人追认后有效
D: 视金额大小而定
ANS: B
EXP: 易错考点！“独立实施纯获利益的民事法律行为”仅适用于【限制民事行为能力人】（8周岁以上），不满8周岁的无民事行为能力人必须由法定代理人代理！

Q: 【操作系统】下列页面置换算法中，可能会产生 Belady 异常（分配物理块增多但缺页率反而升高）的是？
A: 最佳置换算法 (OPT)
B: 先进先出算法 (FIFO)
C: 最近最久未使用 (LRU)
D: 时钟置换算法 (OPT栈类)
ANS: B
EXP: 只有 FIFO 属于队列型非栈类算法，会出现物理页框增加缺页次数反而上升的 Belady 现象。`;

  const quizSim = {
    items: [],
    idx: 0,
    page: 0,           // 长题干/长选项多页滚屏页号
    totalPages: 1,
    cursor: 0,         // 方案 B 光标 0..3
    stepMode: "read",  // 方案 C: read | pick
    answered: false,
    chosenMask: 0,
    showExp: false,
    correctCnt: 0,
    doneCnt: 0,
  };

  function parseQuizText(raw) {
    const lines = String(raw || "").replace(/\r\n/g, "\n").split("\n");
    const items = [];
    let stem = [];
    let opts = {};
    let ans = "";
    let exp = [];
    let state = "idle";

    const flush = () => {
      const s = stem.join("\n").trim();
      if (!s) return;
      const oList = ["A", "B", "C", "D"]
        .filter((k) => opts[k] && opts[k].join("\n").trim())
        .map((k) => opts[k].join("\n").trim());
      if (oList.length === 0 && /^(对|错|正确|错误|T|F|√|×)$/i.test(ans.trim())) {
        oList.push("正确", "错误");
      }
      if (oList.length >= 2 && ans.trim()) {
        items.push({
          stem: s,
          options: oList.slice(0, 4),
          answer: ans.trim().toUpperCase(),
          explain: exp.join("\n").trim(),
        });
      }
      stem = [];
      opts = {};
      ans = "";
      exp = [];
      state = "idle";
    };

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith("---") || line.startsWith("===")) {
        flush();
        continue;
      }
      let m;
      if ((m = line.match(/^(?:ANS|ANSWER|答案|正确答案)\s*[:：]\s*(.*)$/i))) {
        ans = m[1].trim();
        state = "after_ans";
        continue;
      }
      if ((m = line.match(/^(?:EXP|EXPLAIN|解析|答案解析)\s*[:：]\s*(.*)$/i))) {
        exp = m[1].trim() ? [m[1].trim()] : [];
        state = "exp";
        continue;
      }
      if ((m = line.match(/^([A-D])[\.、:：\s\)）]\s*(.*)$/i)) && (state === "stem" || state.startsWith("opt_"))) {
        const k = m[1].toUpperCase();
        opts[k] = [m[2].trim()];
        state = `opt_${k}`;
        continue;
      }
      if ((m = line.match(/^(?:Q|题目|题干|\d+[\.、\)）])\s*[:：]?\s*(.*)$/i)) && (state === "idle" || state === "after_ans" || state === "exp" || ans)) {
        if (stem.length) flush();
        stem = m[1].trim() ? [m[1].trim()] : [];
        state = "stem";
        continue;
      }
      if (state === "idle") {
        stem = [line];
        state = "stem";
      } else if (state === "stem") {
        stem.push(line);
      } else if (state.startsWith("opt_")) {
        opts[state.slice(4)].push(line);
      } else if (state === "exp") {
        exp.push(line);
      }
    }
    if (stem.length) flush();
    return items;
  }

  function answerToMask(ansStr, optCount) {
    const s = ansStr.trim().toUpperCase();
    if (["对", "正确", "TRUE", "T", "√"].includes(s)) return { mask: 1, qtype: 2 };
    if (["错", "错误", "FALSE", "F", "×"].includes(s)) return { mask: 2, qtype: 2 };
    let mask = 0;
    for (const ch of s) {
      if ("ABCD".includes(ch)) mask |= 1 << (ch.charCodeAt(0) - 65);
    }
    if (!mask) mask = 1;
    const bits = (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1) + ((mask >> 3) & 1);
    const qtype = bits > 1 ? 1 : optCount === 2 ? 2 : 0;
    return { mask, qtype };
  }

  function packMqz1Binary(title, items) {
    if (!items.length) throw new Error("题库为空，请先输入至少 1 道题目");
    let titleGb = encodeHzkGb2312(title || "未命名题库", 19);
    if (titleGb.length < 2) titleGb = new Uint8Array([0x51, 0x5a]); // "QZ"
    const count = items.length;
    const headerSize = 40;
    const indexSize = count * 8;
    const recordsStart = headerSize + indexSize;

    const indexBuf = new Uint8Array(indexSize);
    const indexDv = new DataView(indexBuf.buffer);
    const recChunks = [];
    let recOffset = recordsStart;

    for (let i = 0; i < count; i++) {
      const it = items[i];
      const optCnt = Math.min(4, Math.max(2, it.options.length));
      const { mask, qtype } = answerToMask(it.answer, optCnt);

      const stemB = encodeHzkGb2312(it.stem, 1200);
      const optB = [0, 1, 2, 3].map((k) =>
        k < optCnt ? encodeHzkGb2312(it.options[k], 400) : new Uint8Array(0)
      );
      const expB = it.explain ? encodeHzkGb2312(it.explain, 1600) : new Uint8Array(0);

      let recLen = 12 + (stemB.length + 1);
      for (const ob of optB) if (ob.length > 0) recLen += ob.length + 1;
      if (expB.length > 0) recLen += expB.length + 1;

      const rec = new Uint8Array(recLen);
      const rdv = new DataView(rec.buffer);
      rdv.setUint16(0, stemB.length, true);
      rdv.setUint16(2, optB[0].length, true);
      rdv.setUint16(4, optB[1].length, true);
      rdv.setUint16(6, optB[2].length, true);
      rdv.setUint16(8, optB[3].length, true);
      rdv.setUint16(10, expB.length, true);

      let p = 12;
      rec.set(stemB, p);
      p += stemB.length;
      rec[p++] = 0;
      for (const ob of optB) {
        if (ob.length > 0) {
          rec.set(ob, p);
          p += ob.length;
          rec[p++] = 0;
        }
      }
      if (expB.length > 0) {
        rec.set(expB, p);
        p += expB.length;
        rec[p++] = 0;
      }

      const meta = (qtype & 0x03) | ((optCnt & 0x07) << 2);
      const ioff = i * 8;
      indexDv.setUint32(ioff, recOffset, true);
      indexDv.setUint16(ioff + 4, recLen, true);
      indexDv.setUint8(ioff + 6, meta);
      indexDv.setUint8(ioff + 7, mask);

      recChunks.push(rec);
      recOffset += recLen;
    }

    const totalBytes = recOffset;
    const out = new Uint8Array(totalBytes);
    out.set(indexBuf, headerSize);
    let pos = recordsStart;
    for (const rc of recChunks) {
      out.set(rc, pos);
      pos += rc.length;
    }

    const crc = crc32Ieee(out.subarray(headerSize));
    const hdv = new DataView(out.buffer, 0, headerSize);
    out[0] = 0x4d; // 'M'
    out[1] = 0x51; // 'Q'
    out[2] = 0x5a; // 'Z'
    out[3] = 0x31; // '1'
    hdv.setUint8(4, 1);
    hdv.setUint8(5, 1);
    hdv.setUint16(6, count, true);
    hdv.setUint32(8, totalBytes, true);
    hdv.setUint32(12, crc, true);
    out.set(titleGb, 16);
    hdv.setUint32(36, 0, true);
    return out;
  }

  // ---- E2 250×122 1-bit 刷题屏渲染与五键模拟器 ----
  const quizCanvas = document.getElementById("quizSimCanvas");

  function wrapLinesPx(ctx, text, maxW) {
    const out = [];
    for (const para of String(text || "").split("\n")) {
      let cur = "";
      for (const ch of para) {
        const test = cur + ch;
        if (ctx.measureText(test).width > maxW && cur.length > 0) {
          out.push(cur);
          cur = ch;
        } else {
          cur = test;
        }
      }
      if (cur) out.push(cur);
    }
    return out.length ? out : [""];
  }

  function updateHardwareKeyLabels() {
    const scheme = document.getElementById("selKeyScheme").value;
    const lp = document.getElementById("chkHoldLongPress").checked;
    if (lp) {
      document.getElementById("lblKeyPrev").textContent = "上一题";
      document.getElementById("lblKeyNext").textContent = "看解析";
      document.getElementById("lblKeyFunc").textContent = "加错题";
      document.getElementById("lblKeyOk").textContent = "锁屏";
      document.getElementById("lblKeyMenu").textContent = "退题库";
      return;
    }
    if (scheme === "direct_abcd") {
      document.getElementById("lblKeyPrev").textContent = "选 A";
      document.getElementById("lblKeyNext").textContent = "选 B";
      document.getElementById("lblKeyFunc").textContent = quizSim.answered ? "看解析" : "选 C";
      document.getElementById("lblKeyMenu").textContent = quizSim.answered ? "重做" : "选 D";
      document.getElementById("lblKeyOk").textContent =
        quizSim.totalPages > 1 && quizSim.page + 1 < quizSim.totalPages && !quizSim.answered
          ? "翻下页"
          : "下一题";
    } else if (scheme === "cursor_nav") {
      document.getElementById("lblKeyPrev").textContent = "上移◀";
      document.getElementById("lblKeyNext").textContent = "下移▶";
      document.getElementById("lblKeyFunc").textContent = "看解析";
      document.getElementById("lblKeyOk").textContent = quizSim.answered ? "下一题" : "确认○";
      document.getElementById("lblKeyMenu").textContent = "返回×";
    } else {
      if (quizSim.stepMode === "read" && !quizSim.answered) {
        document.getElementById("lblKeyPrev").textContent = "上翻页";
        document.getElementById("lblKeyNext").textContent = "下翻页";
        document.getElementById("lblKeyFunc").textContent = "看解析";
        document.getElementById("lblKeyOk").textContent = "去作答";
        document.getElementById("lblKeyMenu").textContent = "退题库";
      } else {
        document.getElementById("lblKeyPrev").textContent = "选 A";
        document.getElementById("lblKeyNext").textContent = "选 B";
        document.getElementById("lblKeyFunc").textContent = quizSim.answered ? "看解析" : "选 C";
        document.getElementById("lblKeyMenu").textContent = quizSim.answered ? "回读题" : "选 D";
        document.getElementById("lblKeyOk").textContent = "下一题";
      }
    }
  }

  function renderQuizSimulator() {
    const raw = document.createElement("canvas");
    raw.width = LOCK_W;
    raw.height = LOCK_H;
    const ctx = raw.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, LOCK_W, LOCK_H);

    const fontPx = parseInt(document.getElementById("selQuizFont").value, 10) || 12;
    const lineH = fontPx === 12 ? 14 : 17;
    const scheme = document.getElementById("selKeyScheme").value;
    ctx.font = `${fontPx}px 'SimSun', 'NSimSun', 'Microsoft YaHei', monospace`;
    ctx.textBaseline = "top";
    ctx.fillStyle = "#000000";

    if (!quizSim.items.length) {
      ctx.fillText("请在左侧输入或导入题目", 48, 52);
    } else {
      const item = quizSim.items[quizSim.idx % quizSim.items.length];
      const { mask: rightMask } = answerToMask(item.answer, item.options.length);
      const title = document.getElementById("quizTitleInput").value.trim() || "题库";
      const acc = quizSim.doneCnt > 0 ? Math.round((quizSim.correctCnt * 100) / quizSim.doneCnt) : 100;

      // 1) 顶部 18px 状态栏
      ctx.font = "12px 'Microsoft YaHei', monospace";
      ctx.fillText(`${title.slice(0, 6)} ${quizSim.idx + 1}/${quizSim.items.length}`, 6, 3);
      ctx.fillText(`正确${acc}%`, 132, 3);
      ctx.strokeRect(216, 3, 26, 11);
      ctx.fillRect(218, 5, 19, 7);
      ctx.fillRect(242, 6, 2, 5);
      ctx.fillRect(0, 17, LOCK_W, 1);

      // 2) 构建正文流（解析弹窗态 vs 题干+选项态）
      ctx.font = `${fontPx}px 'Microsoft YaHei', sans-serif`;
      const contentLines = [];
      if (quizSim.showExp) {
        const rightLetters = ["A", "B", "C", "D"].filter((_, i) => rightMask & (1 << i)).join("");
        const chosenLetters = ["A", "B", "C", "D"].filter((_, i) => quizSim.chosenMask & (1 << i)).join("") || "-";
        contentLines.push({ text: `【答案】${rightLetters}（你选: ${chosenLetters}）`, inv: true });
        for (const l of wrapLinesPx(ctx, item.explain || "本题暂无详细解析。", 236)) {
          contentLines.push({ text: l, inv: false });
        }
      } else {
        for (const l of wrapLinesPx(ctx, item.stem, 236)) {
          contentLines.push({ text: l, inv: false, kind: "stem" });
        }
        const keyBadges =
          scheme === "direct_abcd" || (scheme === "split_two_step" && quizSim.stepMode === "pick")
            ? ["◀A", "▶B", "▭C", "×D"]
            : ["A.", "B.", "C.", "D."];

        item.options.forEach((optText, oi) => {
          const isChosen = (quizSim.chosenMask & (1 << oi)) !== 0;
          const isRight = (rightMask & (1 << oi)) !== 0;
          let mark = keyBadges[oi];
          if (quizSim.answered) {
            if (isRight) mark = `✓${"ABCD"[oi]}`;
            else if (isChosen) mark = `×${"ABCD"[oi]}`;
          }
          const wrapped = wrapLinesPx(ctx, `${mark} ${optText}`, 232);
          wrapped.forEach((wl, wi) => {
            const highlight =
              (!quizSim.answered && scheme === "cursor_nav" && quizSim.cursor === oi) ||
              (quizSim.answered && (isChosen || isRight));
            contentLines.push({
              text: wi === 0 ? wl : `   ${wl}`,
              inv: highlight && isChosen,
              boxRight: quizSim.answered && isRight && !isChosen,
              cursorRow: !quizSim.answered && scheme === "cursor_nav" && quizSim.cursor === oi,
            });
          });
        });
      }

      const maxRows = Math.floor((103 - 19) / lineH); // 12px->6行, 16px->4~5行
      quizSim.totalPages = Math.max(1, Math.ceil(contentLines.length / maxRows));
      if (quizSim.page >= quizSim.totalPages) quizSim.page = quizSim.totalPages - 1;

      const slice = contentLines.slice(quizSim.page * maxRows, (quizSim.page + 1) * maxRows);
      slice.forEach((row, ri) => {
        const y = 20 + ri * lineH;
        if (row.inv || row.cursorRow) {
          ctx.fillStyle = "#000000";
          ctx.fillRect(4, y - 1, 242, lineH);
          ctx.fillStyle = "#ffffff";
          ctx.fillText(row.text, 7, y);
          ctx.fillStyle = "#000000";
        } else {
          if (row.boxRight) {
            ctx.strokeRect(4, y - 1, 242, lineH);
          }
          ctx.fillStyle = "#000000";
          ctx.fillText(row.text, 7, y);
        }
      });

      // 3) 底部 18px 提示/反馈栏 (y=104..121)
      ctx.fillRect(0, 104, LOCK_W, 1);
      ctx.font = "12px 'Microsoft YaHei', sans-serif";
      let footer = "";
      if (quizSim.showExp) {
        footer = `[◀▶]翻页(${quizSim.page + 1}/${quizSim.totalPages})  [▭]回题目  [○]下一题`;
      } else if (quizSim.answered) {
        const ok = quizSim.chosenMask === rightMask;
        const rightLetters = ["A", "B", "C", "D"].filter((_, i) => rightMask & (1 << i)).join("");
        footer = ok
          ? `✓ 回答正确！  [▭]看解析  [○]下一题`
          : `× 答错(正解 ${rightLetters})  [▭]解析  [○]下题`;
      } else if (scheme === "direct_abcd") {
        footer =
          quizSim.totalPages > 1
            ? `页${quizSim.page + 1}/${quizSim.totalPages} [○]翻页  [◀A ▶B ▭C ×D]直选`
            : `[◀]A  [▶]B  [▭]C  [×]D   [○]跳过`;
      } else if (scheme === "cursor_nav") {
        footer = `[◀][▶]选${"ABCD"[quizSim.cursor]}  [○]确定  [▭]解析`;
      } else {
        footer =
          quizSim.stepMode === "read"
            ? `读题(${quizSim.page + 1}/${quizSim.totalPages}) [◀▶]翻页  [○]开始选答案`
            : `作答态: [◀]A [▶]B [▭]C [×]D  [○]下题`;
      }
      ctx.fillText(footer, 6, 107);
    }

    // 二值化为纯粹的 1-bit 墨水屏点阵输出到 2x 画布
    const id = ctx.getImageData(0, 0, LOCK_W, LOCK_H).data;
    const bits = new Uint8Array(LOCK_W * LOCK_H);
    for (let i = 0; i < bits.length; i++) {
      bits[i] = id[i * 4] < 155 ? 1 : 0;
    }
    drawBitsToCanvas(bits, quizCanvas, 2, false);
    updateHardwareKeyLabels();
  }

  function submitChoice(optIdx) {
    const item = quizSim.items[quizSim.idx % quizSim.items.length];
    if (!item || optIdx >= item.options.length) return;
    const { mask: rightMask } = answerToMask(item.answer, item.options.length);
    quizSim.chosenMask = 1 << optIdx;
    if (!quizSim.answered) {
      quizSim.answered = true;
      quizSim.doneCnt++;
      if (quizSim.chosenMask === rightMask) quizSim.correctCnt++;
    }
    // 自动翻到包含选项的尾页以展示对错标记
    quizSim.page = Math.max(0, quizSim.totalPages - 1);
  }

  function goNextQuestion(delta = 1) {
    if (!quizSim.items.length) return;
    quizSim.idx = (quizSim.idx + delta + quizSim.items.length) % quizSim.items.length;
    quizSim.page = 0;
    quizSim.cursor = 0;
    quizSim.stepMode = "read";
    quizSim.answered = false;
    quizSim.chosenMask = 0;
    quizSim.showExp = false;
  }

  function handleSimKey(key, isLong = false) {
    if (!quizSim.items.length) return;
    const item = quizSim.items[quizSim.idx % quizSim.items.length];
    const scheme = document.getElementById("selKeyScheme").value;

    if (isLong) {
      if (key === "PREV") goNextQuestion(-1);
      else if (key === "NEXT") {
        quizSim.showExp = !quizSim.showExp;
        quizSim.page = 0;
      } else if (key === "FUNC") {
        log(`已将第 ${quizSim.idx + 1} 题加入错题本星标！`, "ok");
      } else if (key === "MENU") {
        log("模拟长按 ×：保存刷题进度并返回题库列表");
      }
      renderQuizSimulator();
      return;
    }

    if (quizSim.showExp) {
      if (key === "PREV" && quizSim.page > 0) quizSim.page--;
      else if (key === "NEXT" && quizSim.page + 1 < quizSim.totalPages) quizSim.page++;
      else if (key === "FUNC" || key === "MENU") {
        quizSim.showExp = false;
        quizSim.page = 0;
      } else if (key === "OK") goNextQuestion(1);
      renderQuizSimulator();
      return;
    }

    if (scheme === "direct_abcd") {
      if (!quizSim.answered) {
        if (key === "PREV") submitChoice(0);
        else if (key === "NEXT") submitChoice(1);
        else if (key === "FUNC") submitChoice(2);
        else if (key === "MENU") submitChoice(3);
        else if (key === "OK") {
          if (quizSim.page + 1 < quizSim.totalPages) quizSim.page++;
          else goNextQuestion(1);
        }
      } else {
        if (key === "PREV" && quizSim.page > 0) quizSim.page--;
        else if (key === "NEXT" && quizSim.page + 1 < quizSim.totalPages) quizSim.page++;
        else if (key === "FUNC") {
          quizSim.showExp = true;
          quizSim.page = 0;
        } else if (key === "MENU") {
          quizSim.answered = false;
          quizSim.chosenMask = 0;
          quizSim.page = 0;
        } else if (key === "OK") goNextQuestion(1);
      }
    } else if (scheme === "cursor_nav") {
      if (!quizSim.answered) {
        if (key === "PREV") {
          quizSim.cursor = (quizSim.cursor - 1 + item.options.length) % item.options.length;
        } else if (key === "NEXT") {
          quizSim.cursor = (quizSim.cursor + 1) % item.options.length;
        } else if (key === "OK") {
          submitChoice(quizSim.cursor);
        } else if (key === "FUNC") {
          quizSim.showExp = true;
          quizSim.page = 0;
        } else if (key === "MENU") {
          if (quizSim.page + 1 < quizSim.totalPages) quizSim.page++;
          else quizSim.page = 0;
        }
      } else {
        if (key === "FUNC") {
          quizSim.showExp = true;
          quizSim.page = 0;
        } else if (key === "OK" || key === "NEXT") goNextQuestion(1);
        else if (key === "PREV") goNextQuestion(-1);
        else if (key === "MENU") {
          quizSim.answered = false;
          quizSim.chosenMask = 0;
        }
      }
    } else {
      // split_two_step
      if (quizSim.stepMode === "read" && !quizSim.answered) {
        if (key === "PREV" && quizSim.page > 0) quizSim.page--;
        else if (key === "NEXT" && quizSim.page + 1 < quizSim.totalPages) quizSim.page++;
        else if (key === "FUNC") {
          quizSim.showExp = true;
          quizSim.page = 0;
        } else if (key === "OK") {
          quizSim.stepMode = "pick";
          quizSim.page = Math.max(0, quizSim.totalPages - 1);
        }
      } else if (!quizSim.answered) {
        if (key === "PREV") submitChoice(0);
        else if (key === "NEXT") submitChoice(1);
        else if (key === "FUNC") submitChoice(2);
        else if (key === "MENU") submitChoice(3);
        else if (key === "OK") quizSim.stepMode = "read";
      } else {
        if (key === "FUNC") {
          quizSim.showExp = true;
          quizSim.page = 0;
        } else if (key === "MENU") {
          quizSim.answered = false;
          quizSim.stepMode = "read";
          quizSim.page = 0;
        } else if (key === "OK") goNextQuestion(1);
      }
    }
    renderQuizSimulator();
  }

  function refreshQuizFromEditor() {
    const raw = document.getElementById("quizEditorText").value;
    quizSim.items = parseQuizText(raw);
    quizSim.idx = 0;
    quizSim.page = 0;
    quizSim.answered = false;
    quizSim.showExp = false;
    document.getElementById("quizParseSummary").textContent =
      `已成功解析 ${quizSim.items.length} 道题（可在右侧真机屏直接点击按键试刷！）`;
    renderQuizSimulator();
  }

  document.getElementById("quizEditorText").value = SAMPLE_QUIZ_TXT;
  document.getElementById("btnLoadSampleQuiz").addEventListener("click", () => {
    document.getElementById("quizEditorText").value = SAMPLE_QUIZ_TXT;
    refreshQuizFromEditor();
  });
  document.getElementById("btnSyncQuizSim").addEventListener("click", refreshQuizFromEditor);
  document.getElementById("quizEditorText").addEventListener("input", () => {
    quizSim.items = parseQuizText(document.getElementById("quizEditorText").value);
    document.getElementById("quizParseSummary").textContent = `已实时解析 ${quizSim.items.length} 道题`;
    renderQuizSimulator();
  });
  document.getElementById("selKeyScheme").addEventListener("change", () => {
    quizSim.page = 0;
    quizSim.stepMode = "read";
    renderQuizSimulator();
  });
  document.getElementById("selQuizFont").addEventListener("change", () => {
    quizSim.page = 0;
    renderQuizSimulator();
  });
  document.getElementById("chkHoldLongPress").addEventListener("change", updateHardwareKeyLabels);

  document.querySelectorAll(".hw-key").forEach((btn) => {
    let holdTimer = null;
    let longTriggered = false;

    btn.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      longTriggered = false;
      btn.classList.add("pressed");
      holdTimer = setTimeout(() => {
        longTriggered = true;
        if (navigator.vibrate) navigator.vibrate(35);
        handleSimKey(btn.dataset.hwkey, true);
      }, 650);
    });

    const release = (e) => {
      if (holdTimer) {
        clearTimeout(holdTimer);
        holdTimer = null;
      }
      btn.classList.remove("pressed");
      if (e.type === "pointerup" && !longTriggered) {
        if (navigator.vibrate) navigator.vibrate(12);
        const lp = document.getElementById("chkHoldLongPress").checked;
        handleSimKey(btn.dataset.hwkey, lp);
      }
    };

    btn.addEventListener("pointerup", release);
    btn.addEventListener("pointerleave", release);
    btn.addEventListener("pointercancel", release);
    btn.addEventListener("contextmenu", (e) => e.preventDefault());
  });

  window.addEventListener("keydown", (e) => {
    const activePanel = document.getElementById("tab-quiz").classList.contains("active");
    if (!activePanel) return;
    const tag = (e.target && e.target.tagName) || "";
    if (tag === "TEXTAREA" || tag === "INPUT") return;
    const lp = document.getElementById("chkHoldLongPress").checked;
    if (e.key === "1" || e.key === "ArrowLeft") { e.preventDefault(); handleSimKey("PREV", lp); }
    else if (e.key === "2" || e.key === "ArrowRight") { e.preventDefault(); handleSimKey("NEXT", lp); }
    else if (e.key === "3" || e.key === " ") { e.preventDefault(); handleSimKey("FUNC", lp); }
    else if (e.key === "4" || e.key === "Backspace") { e.preventDefault(); handleSimKey("MENU", lp); }
    else if (e.key === "Enter") { e.preventDefault(); handleSimKey("OK", lp); }
  });

  // 导入 TXT / JSON / CSV 题库
  const quizFileInput = document.getElementById("quizFileInput");
  document.getElementById("btnImportQuizFile").addEventListener("click", () => quizFileInput.click());
  quizFileInput.addEventListener("change", async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const raw = new Uint8Array(await f.arrayBuffer());
    const { text } = decodeBookBytesToText(raw);
    document.getElementById("quizTitleInput").value = f.name.replace(/\.[^.]+$/, "").slice(0, 9);

    if (f.name.toLowerCase().endsWith(".json")) {
      const arr = JSON.parse(text);
      const blocks = arr.map((r) => {
        const opts = r.options || ["A", "B", "C", "D"].filter((k) => r[k]).map((k) => r[k]);
        const optLines = opts.slice(0, 4).map((o, i) => `${"ABCD"[i]}: ${o}`).join("\n");
        return `Q: ${r.q || r.stem || r.question}\n${optLines}\nANS: ${r.answer || r.ans || "A"}\nEXP: ${r.explain || r.exp || ""}`;
      });
      document.getElementById("quizEditorText").value = blocks.join("\n\n");
    } else {
      document.getElementById("quizEditorText").value = text;
    }
    refreshQuizFromEditor();
    log(`已导入题库文件: ${f.name} (${quizSim.items.length} 题)`, "ok");
  });

  document.getElementById("btnDownloadMqz").addEventListener("click", () => {
    try {
      const title = document.getElementById("quizTitleInput").value.trim() || "考公题库";
      const blob = packMqz1Binary(title, quizSim.items);
      downloadBlob(blob, `${title}.mqz.bin`);
      log(`已打包下载 MQZ1 题库: 《${title}》 共 ${quizSim.items.length} 题, ${blob.length} B`, "ok");
    } catch (e) {
      log(e.message, "err");
    }
  });

  document.getElementById("btnUploadMqzBle").addEventListener("click", async () => {
    try {
      const title = document.getElementById("quizTitleInput").value.trim() || "考公题库";
      const blob = packMqz1Binary(title, quizSim.items);
      clearBleQueue();
      const begin = new Uint8Array([
        0x60,
        (blob.length >>> 24) & 0xff,
        (blob.length >>> 16) & 0xff,
        (blob.length >>> 8) & 0xff,
        blob.length & 0xff,
      ]);
      await writeMain(begin, true);
      const ack = await awaitNotify(0x60, 2500);
      if (ack[1] !== 0x00) throw new Error(`设备返回 0x${ack[1].toString(16)}`);
      log(`设备已支持 0x60 刷题协议，开始上传 ${blob.length} B…`);
    } catch (_) {
      log("提示：当前机内固件尚未包含阶段 3 的 0x60 答题引擎。等你选定右侧五键方案后，我们编译定制版 .bin 刷入即可一键传题！", "err");
    }
  });

  // ====================================================================
  // 模块 D: TXT 电子书无线上传 (0x10..0x15) + 三档字号排版预览
  // ====================================================================
  const bookState = {
    text: `第一章 行政法基本原则\n\n合法行政是行政法的首要原则。行政机关实施行政管理，应当依照法律、法规、规章的规定进行；没有法律、法规、规章的规定，行政机关不得作出影响公民、法人和其他组织合法权益或者增加公民、法人和其他组织义务的决定。\n\n合理行政原则要求行政决定应当具有理性，尤其适用于裁量性行政活动。最小侵害、比例衡量是考公与法考高频核心考点。`,
    preparedBytes: null,
    enc: 1,
    fontPx: 16,
    portrait: false,
    previewPage: 0,
  };

  const bookDropzone = document.getElementById("bookDropzone");
  const bookFileInput = document.getElementById("bookFileInput");
  bookDropzone.addEventListener("click", () => bookFileInput.click());
  bookDropzone.addEventListener("dragover", (e) => { e.preventDefault(); bookDropzone.classList.add("dragover"); });
  bookDropzone.addEventListener("dragleave", () => bookDropzone.classList.remove("dragover"));
  bookDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    bookDropzone.classList.remove("dragover");
    if (e.dataTransfer.files[0]) prepareUserBook(e.dataTransfer.files[0]);
  });
  bookFileInput.addEventListener("change", (e) => prepareUserBook(e.target.files[0]));

  async function prepareUserBook(file) {
    if (!file) return;
    const raw = new Uint8Array(await file.arrayBuffer());
    const { text, encName } = decodeBookBytesToText(raw);
    const gb = encodeHzkGb2312(text);
    if (gb.length < 16 || gb.length > 7 * 1024 * 1024) {
      log("电子书体积必须在 16B .. 7MB 之间", "err");
      return;
    }
    bookState.text = text;
    bookState.preparedBytes = gb;
    bookState.enc = encName === "ASCII" ? 0 : 1;
    bookState.previewPage = 0;

    const cleanName = file.name.replace(/\.[^.]+$/, "").trim().slice(0, 9) || "Book";
    document.getElementById("bookTitleInput").value = cleanName;
    document.getElementById("bookPrepInfo").textContent =
      `源编码: ${encName} -> 已转码 HZK16-GB2312 (${(gb.length / 1024).toFixed(1)} KB)`;
    document.getElementById("btnUploadBook").disabled = !ble.mainChr;
    renderReadingFontPreview();
    log(`电子书《${cleanName}》预处理完成 (${gb.length} B)`, "ok");
  }

  document.getElementById("btnUploadBook").addEventListener("click", async () => {
    if (!bookState.preparedBytes) return;
    const wrap = document.getElementById("bookProgressWrap");
    const fill = document.getElementById("bookProgressFill");
    const txt = document.getElementById("bookProgressText");
    wrap.style.display = "block";
    fill.style.width = "0%";

    try {
      const titleRaw = document.getElementById("bookTitleInput").value.trim() || "Book";
      let titleBytes = encodeHzkGb2312(titleRaw, 19);
      if (titleBytes.length === 1) titleBytes = new Uint8Array([titleBytes[0], 0x20]);
      if (titleBytes.length === 0) titleBytes = new Uint8Array([0x42, 0x6f, 0x6f, 0x6b]);

      // 先压缩空槽
      clearBleQueue();
      await writeMain([0x1a], true).catch(() => {});
      await awaitNotify(0x1a, 1500).catch(() => {});

      const total = bookState.preparedBytes.length;
      const begin = new Uint8Array(6 + titleBytes.length);
      begin[0] = 0x10;
      begin[1] = titleBytes.length;
      begin.set(titleBytes, 2);
      begin[2 + titleBytes.length] = (total >>> 16) & 0xff;
      begin[3 + titleBytes.length] = (total >>> 8) & 0xff;
      begin[4 + titleBytes.length] = total & 0xff;
      begin[5 + titleBytes.length] = bookState.enc;

      clearBleQueue();
      await writeMain(begin, true);
      const bAck = await awaitNotify(0x10, 5000);
      if (bAck[1] !== 0x00) throw new Error(`0x10 被拒绝 (st=0x${bAck[1].toString(16)}，请确认未锁屏)`);

      const chunkMax = Math.max(20, Math.min(243, ble.mtu - 4));
      const windowBytes = Math.min(4096, chunkMax * 16);
      let sent = 0;
      let acked = 0;
      const t0 = performance.now();

      while (sent < total) {
        let ntf;
        while ((ntf = pollNotify(0x11)) !== null) {
          const w = (ntf[1] << 16) | (ntf[2] << 8) | ntf[3];
          if (w > acked) acked = w;
        }
        if (sent - acked >= windowBytes) {
          const wNtf = await awaitNotify(0x11, 4500);
          const w = (wNtf[1] << 16) | (wNtf[2] << 8) | wNtf[3];
          if (w === 0 && sent > chunkMax) throw new Error("设备中止了接收");
          if (w > acked) acked = w;
          continue;
        }
        const take = Math.min(chunkMax, total - sent);
        const pkt = new Uint8Array(1 + take);
        pkt[0] = 0x11;
        pkt.set(bookState.preparedBytes.subarray(sent, sent + take), 1);
        await writeMain(pkt, false);
        sent += take;

        const pct = Math.round((sent * 100) / total);
        const kbps = (sent / 1024 / Math.max(0.1, (performance.now() - t0) / 1000)).toFixed(1);
        fill.style.width = `${pct}%`;
        txt.textContent = `传输中: ${(sent / 1024).toFixed(1)} / ${(total / 1024).toFixed(1)} KB (${kbps} KB/s)`;
      }

      clearBleQueue();
      await writeMain([0x12], true);
      const eAck = await awaitNotify(0x12, 10000);
      if (eAck[1] !== 0x00) throw new Error("0x12 落盘校验失败");

      txt.textContent = "电子书上传成功！";
      log(`电子书《${titleRaw}》上传并校验完成！`, "ok");
      await refreshDeviceBooks();
    } catch (e) {
      txt.textContent = `上传失败: ${e.message}`;
      log(`上传电子书失败: ${e.message}`, "err");
    }
  });

  async function refreshDeviceBooks() {
    if (!ble.mainChr) return;
    const tbody = document.getElementById("bookTableBody");
    tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--muted);">读取中…</td></tr>`;
    try {
      clearBleQueue();
      await writeMain([0x14], true);
      const st = await awaitNotify(0x14, 3000);
      const cap = st.length >= 6 ? st[4] | (st[5] << 8) : 8;
      const rows = [];

      for (let slot = 0; slot < Math.min(cap, 128); slot++) {
        clearBleQueue();
        const req = slot < 255 ? [0x15, slot] : [0x15, slot & 0xff, (slot >> 8) & 0xff];
        await writeMain(req, true);
        const p0 = await awaitNotify(0x15, 1800);
        if (p0[2] === 0xff || p0[2] === 0xfe) continue;
        const p1 = await awaitNotify(0x15, 1800);
        const p2 = await awaitNotify(0x15, 1800);

        const titleBuf = new Uint8Array(20);
        titleBuf.set(p0.subarray(3, Math.min(15, p0.length)), 0);
        titleBuf.set(p1.subarray(3, Math.min(11, p1.length)), 12);
        let zeroIdx = titleBuf.indexOf(0);
        if (zeroIdx < 0) zeroIdx = 20;
        const titleStr = gbkDecoder.decode(titleBuf.subarray(0, zeroIdx));
        const len = (p2[3] << 16) | (p2[4] << 8) | p2[5];
        const enc = p2[6];
        rows.push({ slot, titleStr, len, enc });
      }

      if (!rows.length) {
        tbody.innerHTML = `<tr><td colspan="5" style="text-align:center;color:var(--muted);">机内书库为空</td></tr>`;
        return;
      }

      tbody.innerHTML = "";
      for (const r of rows) {
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td>#${r.slot}</td>
          <td><strong>${r.titleStr}</strong></td>
          <td>${(r.len / 1024).toFixed(1)} KB</td>
          <td>${r.enc === 1 ? "GB2312" : "ASCII"}</td>
          <td>
            <button class="btn btn-sm" data-open="${r.slot}">打开阅读</button>
            <button class="btn btn-sm btn-danger" data-del="${r.slot}">删除</button>
          </td>
        `;
        tbody.appendChild(tr);
      }

      tbody.querySelectorAll("[data-open]").forEach((b) =>
        b.addEventListener("click", async () => {
          const s = parseInt(b.dataset.open, 10);
          clearBleQueue();
          await writeMain([0x20, s & 0xff, (s >> 8) & 0xff], true);
          await awaitNotify(0x20, 2500);
          log(`已在 E2 上打开槽 #${s}`);
        })
      );
      tbody.querySelectorAll("[data-del]").forEach((b) =>
        b.addEventListener("click", async () => {
          const s = parseInt(b.dataset.del, 10);
          clearBleQueue();
          await writeMain([0x13, s & 0xff, (s >> 8) & 0xff], true);
          await awaitNotify(0x13, 3000);
          log(`已删除槽 #${s}`, "ok");
          await refreshDeviceBooks();
        })
      );
    } catch (e) {
      tbody.innerHTML = `<tr><td colspan="5" style="color:var(--danger);">${e.message}</td></tr>`;
    }
  }

  document.getElementById("btnRefreshBooks").addEventListener("click", refreshDeviceBooks);

  // 三档字号阅读预览器 (12px / 16px / 20px)
  function renderReadingFontPreview() {
    const fpx = bookState.fontPx;
    const port = bookState.portrait;
    const w = port ? LOCK_H : LOCK_W;
    const h = port ? LOCK_W : LOCK_H;

    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, w, h);

    // 顶栏
    ctx.fillStyle = "#000000";
    ctx.font = "12px 'Microsoft YaHei', sans-serif";
    ctx.textBaseline = "top";
    const title = document.getElementById("bookTitleInput").value.trim() || "行政法讲义";
    ctx.fillText(title.slice(0, port ? 4 : 8), 4, 2);
    if (!port) ctx.fillText("12:30", 110, 2);
    ctx.strokeRect(w - 30, 3, 24, 11);
    ctx.fillRect(w - 28, 5, 18, 7);
    ctx.fillRect(0, 18, w, 1);

    const lineStep = fpx === 12 ? 15 : fpx === 16 ? 18 : 23;
    const maxRows = Math.floor((h - 22 - 4) / lineStep);
    const marginX = port ? 5 : 3;
    const maxW = w - marginX * 2;
    const charsPerLine = Math.floor(maxW / fpx);

    ctx.font = `${fpx}px 'SimSun', 'Microsoft YaHei', serif`;
    const allLines = wrapLinesPx(ctx, bookState.text, maxW);
    const totalPages = Math.max(1, Math.ceil(allLines.length / maxRows));
    if (bookState.previewPage >= totalPages) bookState.previewPage = 0;

    const slice = allLines.slice(
      bookState.previewPage * maxRows,
      (bookState.previewPage + 1) * maxRows
    );
    slice.forEach((ln, i) => {
      ctx.fillText(ln, marginX, 21 + i * lineStep);
    });

    // 底部 2px 阅读进度条
    const pct = Math.round(((bookState.previewPage + 1) * 100) / totalPages);
    ctx.fillRect(marginX, h - 3, maxW, 1);
    ctx.fillRect(marginX, h - 4, Math.round((maxW * pct) / 100), 2);

    // 转成 250x122 点阵再绘制
    let frameCanvas = c;
    if (port) {
      frameCanvas = document.createElement("canvas");
      frameCanvas.width = LOCK_W;
      frameCanvas.height = LOCK_H;
      const fctx = frameCanvas.getContext("2d");
      fctx.translate(0, LOCK_H);
      fctx.rotate(-Math.PI / 2);
      fctx.drawImage(c, 0, 0);
    }

    const rgba = frameCanvas.getContext("2d").getImageData(0, 0, LOCK_W, LOCK_H).data;
    const bits = new Uint8Array(LOCK_W * LOCK_H);
    for (let i = 0; i < bits.length; i++) bits[i] = rgba[i * 4] < 160 ? 1 : 0;
    drawBitsToCanvas(bits, document.getElementById("readPreviewCanvas"), 2, port);

    document.getElementById("readPreviewCaption").textContent =
      `${fpx}px ${port ? "竖屏" : "横屏"} · 每行约 ${charsPerLine} 字 × ${maxRows} 行 = 单页 ${charsPerLine * maxRows} 字 (第 ${bookState.previewPage + 1}/${totalPages} 页)`;
  }

  document.querySelectorAll("#readFontSegGroup .seg-btn").forEach((b) =>
    b.addEventListener("click", () => {
      document.querySelectorAll("#readFontSegGroup .seg-btn").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      bookState.fontPx = parseInt(b.dataset.fsize, 10);
      bookState.previewPage = 0;
      renderReadingFontPreview();
    })
  );
  document.getElementById("btnReadPrevPage").addEventListener("click", () => {
    bookState.previewPage = Math.max(0, bookState.previewPage - 1);
    renderReadingFontPreview();
  });
  document.getElementById("btnReadNextPage").addEventListener("click", () => {
    bookState.previewPage++;
    renderReadingFontPreview();
  });
  document.getElementById("btnReadPortraitToggle").addEventListener("click", () => {
    bookState.portrait = !bookState.portrait;
    bookState.previewPage = 0;
    renderReadingFontPreview();
  });

  // ====================================================================
  // 模块 E: 原生 BLE 原地自更新 OTA (0x50..0x54)
  // ====================================================================
  const otaState = { binBytes: null, sha256: null };

  document.getElementById("otaFileInput").addEventListener("change", async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    const raw = new Uint8Array(await f.arrayBuffer());
    if (raw[0] !== 0xe9 || raw.length < 65536 || raw.length > 0x1f0000) {
      log("非法固件文件：必须是 ESP32-S3 App-only .bin (首字节 0xE9，且 <= 1.94 MB)", "err");
      return;
    }
    const hashBuf = await crypto.subtle.digest("SHA-256", raw);
    otaState.binBytes = raw;
    otaState.sha256 = new Uint8Array(hashBuf);
    const hex = Array.from(otaState.sha256.subarray(0, 8))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    document.getElementById("otaFileInfo").textContent =
      `已就绪: ${f.name} (${(raw.length / 1024).toFixed(1)} KB, SHA256=${hex}…)`;
    document.getElementById("btnStartOta").disabled = !ble.mainChr;
  });

  document.getElementById("btnStartOta").addEventListener("click", async () => {
    if (!otaState.binBytes || !otaState.sha256) return;
    const wrap = document.getElementById("otaProgressWrap");
    const fill = document.getElementById("otaProgressFill");
    const txt = document.getElementById("otaProgressText");
    wrap.style.display = "block";
    fill.style.width = "0%";

    try {
      const total = otaState.binBytes.length;
      const begin = new Uint8Array(5 + 32);
      begin[0] = 0x51;
      begin[1] = (total >>> 24) & 0xff;
      begin[2] = (total >>> 16) & 0xff;
      begin[3] = (total >>> 8) & 0xff;
      begin[4] = total & 0xff;
      begin.set(otaState.sha256, 5);

      clearBleQueue();
      await writeMain(begin, true);
      const bAck = await awaitNotify(0x51, 6000);
      if (bAck[1] !== 0x00) {
        throw new Error(`OTA 预检拒绝 (状态码 0x${bAck[1].toString(16)}，请确认已解锁且电量 >= 20%)`);
      }
      const chunkMax = Math.min(236, (bAck[2] << 8) | bAck[3]);
      const windowSize = (bAck[4] << 8) | bAck[5];

      let sent = 0;
      let acked = 0;
      while (sent < total) {
        let ntf;
        while ((ntf = pollNotify(0x52)) !== null) {
          if (ntf[1] !== 0x00) throw new Error(`OTA 写暂存区错误 0x${ntf[1].toString(16)}`);
          const w = ((ntf[2] << 24) | (ntf[3] << 16) | (ntf[4] << 8) | ntf[5]) >>> 0;
          if (w > acked) acked = w;
        }
        if (sent - acked >= windowSize) {
          const wNtf = await awaitNotify(0x52, 6000);
          if (wNtf[1] !== 0x00) throw new Error(`OTA 分片错误 0x${wNtf[1].toString(16)}`);
          const w = ((wNtf[2] << 24) | (wNtf[3] << 16) | (wNtf[4] << 8) | wNtf[5]) >>> 0;
          if (w > acked) acked = w;
          continue;
        }
        const take = Math.min(chunkMax, total - sent);
        const pkt = new Uint8Array(4 + take);
        pkt[0] = 0x52;
        pkt[1] = (sent >>> 16) & 0xff;
        pkt[2] = (sent >>> 8) & 0xff;
        pkt[3] = sent & 0xff;
        pkt.set(otaState.binBytes.subarray(sent, sent + take), 4);
        await writeMain(pkt, false);
        sent += take;

        const pct = Math.round((sent * 100) / total);
        fill.style.width = `${pct}%`;
        txt.textContent = `暂存写入中: ${(sent / 1024).toFixed(0)} / ${(total / 1024).toFixed(0)} KB (${pct}%)`;
      }

      // 等待最后一字节确认后发送 0x53 执行 5 重校验原地覆写
      while (acked < total) {
        const wNtf = await awaitNotify(0x52, 5000);
        if (wNtf[1] !== 0x00) throw new Error(`OTA 尾包错误 0x${wNtf[1].toString(16)}`);
        acked = ((wNtf[2] << 24) | (wNtf[3] << 16) | (wNtf[4] << 8) | wNtf[5]) >>> 0;
      }

      txt.textContent = "正在执行 5 重 SHA-256 校验与原地刷写重启…";
      clearBleQueue();
      await writeMain([0x53], true);
      const cAck = await awaitNotify(0x53, 10000);
      if (cAck[1] !== 0x00) throw new Error(`OTA 校验未通过 0x${cAck[1].toString(16)}`);

      txt.textContent = "固件校验通过！E2 正在原地覆写并自动重启进入新系统！";
      log("无线原地固件升级成功触发！请等待 E2 屏幕刷新重启。", "ok");
    } catch (e) {
      txt.textContent = `OTA 失败: ${e.message}`;
      log(`无线 OTA 失败: ${e.message}`, "err");
    }
  });

  // -------------------- 初始化首屏 --------------------
  createDemoArtwork();
  refreshQuizFromEditor();
  renderReadingFontPreview();
  log("控制台就绪：你可以拖入彩色图片转换壁纸、在【题库&模拟器】亲手试按 E2 五键刷题方案，或点击右上角蓝牙直连 E2。");
})();
