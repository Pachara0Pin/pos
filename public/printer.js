// ===== พิมพ์ตรงไปเครื่องพิมพ์ความร้อน (ESC/POS) จาก Chrome =====
// ใช้กับเครื่องพิมพ์ 58/80 มม. ทั่วไป เช่น RP21UB-Y ผ่าน Bluetooth (BLE) หรือสาย USB (OTG)
// ภาษาไทย: วาดเป็นรูปบน canvas แล้วส่งเป็นภาพ (raster) — ไม่ขึ้นกับฟอนต์ในเครื่องพิมพ์
//
// เอกสารที่จะพิมพ์ (doc) คือรายการบล็อก:
//   { t: 'text', text, size: 'sm'|'md'|'lg'|'xl', bold, align: 'left'|'center'|'right' }
//   { t: 'row', left, right, size, bold }        ซ้าย-ขวาบรรทัดเดียว (เช่น ชื่อ ... ราคา)
//   { t: 'item', qty, name, note }               รายการในใบสั่งครัว (ตัวใหญ่)
//   { t: 'box', text, size }                     หัวข้อมีกรอบ (เช่น ชื่อครัว)
//   { t: 'line' }                                เส้นประ
//   { t: 'gap', h }                              เว้นบรรทัด (จุด)

const SETTINGS_KEY = 'pos.printer';
const DEFAULTS = { mode: 'system', paper: 58 };

/** ตั้งค่าเฉพาะเครื่อง: mode = 'system' (หน้าต่างพิมพ์ของเบราว์เซอร์) | 'bluetooth' | 'usb' */
export const printerSettings = {
  get() {
    try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') }; } catch { return { ...DEFAULTS }; }
  },
  set(patch) {
    const next = { ...this.get(), ...patch };
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(next)); } catch { /* ใช้ค่าในหน่วยความจำ */ }
    applyPaperClass(next.paper);
    emit();
    return next;
  },
};

function applyPaperClass(paper) {
  document.body.classList.toggle('paper-58', Number(paper) === 58);
}
applyPaperClass(printerSettings.get().paper);

export const support = {
  bluetooth: !!navigator.bluetooth,
  usb: !!navigator.usb,
};

// ---------- สถานะการเชื่อมต่อ ----------
let conn = null; // { kind, name, write(bytes), close() }
const listeners = new Set();
export const onPrinterChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
function emit() { for (const fn of listeners) { try { fn(printerStatus()); } catch { /* ignore */ } } }

export function printerStatus() {
  const s = printerSettings.get();
  return { mode: s.mode, paper: s.paper, connected: !!conn, name: conn?.name || null, kind: conn?.kind || null };
}

/** พิมพ์ตรงพร้อมใช้งานไหม (ตั้งเป็น bluetooth/usb และเชื่อมต่ออยู่) */
export const directReady = () => printerSettings.get().mode !== 'system' && !!conn;
export const directMode = () => printerSettings.get().mode !== 'system';

// ---------- Bluetooth (BLE) ----------
// UUID ของเครื่องพิมพ์ความร้อนราคาประหยัดที่พบบ่อย (ต้องประกาศล่วงหน้าตามกฎ Web Bluetooth)
const BLE_SERVICES = [
  0x18f0, 0xff00, 0xffe0, 0xfee7, 0xff10, 0xae30, 0xae00, 0xfff0,
  '000018f0-0000-1000-8000-00805f9b34fb',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
];

async function openBluetooth(device) {
  const server = await device.gatt.connect();
  let target = null;
  for (const service of await server.getPrimaryServices()) {
    for (const ch of await service.getCharacteristics()) {
      if (ch.properties.writeWithoutResponse || ch.properties.write) {
        target = ch;
        if (ch.properties.writeWithoutResponse) break;
      }
    }
    if (target) break;
  }
  if (!target) { device.gatt.disconnect(); throw new Error('ไม่พบช่องส่งข้อมูลของเครื่องพิมพ์ (อาจไม่รองรับ Bluetooth LE)'); }
  const noResp = target.properties.writeWithoutResponse;
  device.addEventListener('gattserverdisconnected', () => { if (conn?.device === device) { conn = null; emit(); } }, { once: true });
  conn = {
    kind: 'bluetooth', name: device.name || 'Bluetooth printer', device,
    async write(bytes) {
      const CHUNK = 180; // BLE ส่งได้ทีละน้อย
      for (let i = 0; i < bytes.length; i += CHUNK) {
        const part = bytes.slice(i, i + CHUNK);
        if (noResp) { await target.writeValueWithoutResponse(part); await sleep(12); }
        else await target.writeValueWithResponse(part);
      }
    },
    close() { device.gatt.disconnect(); },
  };
  emit();
  return conn;
}

export async function connectBluetooth() {
  if (!support.bluetooth) throw new Error('เบราว์เซอร์นี้ไม่รองรับ Bluetooth — ใช้ Chrome บน Android หรือคอมพิวเตอร์');
  const device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES });
  printerSettings.set({ mode: 'bluetooth' });
  return openBluetooth(device);
}

// ---------- USB (สาย USB / OTG) ----------
async function openUsb(device) {
  await device.open();
  if (device.configuration === null) await device.selectConfiguration(1);
  let iface = null; let endpoint = null;
  for (const i of device.configuration.interfaces) {
    for (const alt of i.alternates) {
      const out = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
      if (out) { iface = i; endpoint = out; break; }
    }
    if (endpoint) break;
  }
  if (!endpoint) { await device.close(); throw new Error('ไม่พบช่องส่งข้อมูล USB ของเครื่องพิมพ์'); }
  await device.claimInterface(iface.interfaceNumber);
  conn = {
    kind: 'usb', name: device.productName || 'USB printer', device,
    async write(bytes) {
      const CHUNK = 4096;
      for (let i = 0; i < bytes.length; i += CHUNK) await device.transferOut(endpoint.endpointNumber, bytes.slice(i, i + CHUNK));
    },
    close() { device.close().catch(() => {}); },
  };
  emit();
  return conn;
}

export async function connectUsb() {
  if (!support.usb) throw new Error('เบราว์เซอร์นี้ไม่รองรับ USB — ใช้ Chrome บน Android (สาย OTG) หรือคอมพิวเตอร์');
  const device = await navigator.usb.requestDevice({ filters: [] });
  printerSettings.set({ mode: 'usb' });
  return openUsb(device);
}

if (support.usb) {
  navigator.usb.addEventListener('disconnect', (e) => { if (conn?.device === e.device) { conn = null; emit(); } });
  navigator.usb.addEventListener('connect', () => autoReconnect());
}

/**
 * เชื่อมต่อใหม่อัตโนมัติ (ไม่ต้องกดปุ่ม) กับเครื่องที่เคยอนุญาตไว้
 * USB ทำได้เสมอ; Bluetooth ทำได้เฉพาะเบราว์เซอร์ที่มี getDevices — ไม่งั้นต้องกด "เชื่อมต่อ" ใหม่หลังเปิดหน้าเว็บ
 */
export async function autoReconnect() {
  if (conn) return conn;
  const { mode } = printerSettings.get();
  try {
    if (mode === 'usb' && support.usb) {
      const [device] = await navigator.usb.getDevices();
      if (device) return await openUsb(device);
    }
    if (mode === 'bluetooth' && navigator.bluetooth?.getDevices) {
      for (const device of await navigator.bluetooth.getDevices()) {
        try { return await openBluetooth(device); } catch { /* ลองเครื่องถัดไป */ }
      }
    }
  } catch { /* ต้องให้ผู้ใช้กดเชื่อมต่อเอง */ }
  return null;
}

export function disconnectPrinter() {
  conn?.close();
  conn = null;
  emit();
}

// ---------- วาดเอกสารเป็นภาพ ----------
const FONT = "'Sarabun', 'Noto Sans Thai', 'Tahoma', sans-serif";
const SIZES = { sm: 20, md: 24, lg: 30, xl: 40 };
const dotsFor = (paper) => (Number(paper) === 80 ? 576 : 384); // 58mm = 384 จุด, 80mm = 576 จุด

const hasSeg = typeof Intl !== 'undefined' && !!Intl.Segmenter;
const wordSeg = hasSeg ? new Intl.Segmenter('th', { granularity: 'word' }) : null;
const graphemeSeg = hasSeg ? new Intl.Segmenter('th', { granularity: 'grapheme' }) : null;
const words = (s) => (wordSeg ? [...wordSeg.segment(s)].map((x) => x.segment) : s.split(/(\s+)/));
// ตัวอักษรพร้อมสระ/วรรณยุกต์ที่ติดกัน (ไม่แยก "กี่" เป็น "ก" + "ี่")
const graphemes = (s) => (graphemeSeg ? [...graphemeSeg.segment(s)].map((x) => x.segment) : [...s]);

/** ตัดบรรทัดภาษาไทยตามคำ (ภาษาไทยไม่มีช่องว่างระหว่างคำ) */
function wrap(ctx, text, maxWidth) {
  const fits = (s) => ctx.measureText(s).width <= maxWidth;
  const lines = [];
  let line = '';
  for (const w of words(String(text ?? ''))) {
    if (fits(line + w)) { line += w; continue; }
    if (line.trim()) lines.push(line.trimEnd());
    line = '';
    const word = w.trimStart();
    if (fits(word)) { line = word; continue; }
    // คำเดียวยาวเกินบรรทัด: ตัดทีละตัวอักษร (รวมสระ/วรรณยุกต์)
    for (const g of graphemes(word)) {
      if (!fits(line + g) && line) { lines.push(line); line = ''; }
      line += g;
    }
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines.length ? lines : [''];
}

/** วาด doc ลง canvas ขาวดำ ความกว้างตามกระดาษ */
export async function renderDoc(doc, paper = printerSettings.get().paper) {
  try { await document.fonts?.load(`700 24px Sarabun`); await document.fonts?.load(`24px Sarabun`); } catch { /* ใช้ฟอนต์สำรอง */ }
  const width = dotsFor(paper);
  const pad = 4;
  const inner = width - pad * 2;
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  const font = (size, bold) => `${bold ? 700 : 400} ${SIZES[size] || SIZES.md}px ${FONT}`;

  // รอบแรก: คำนวณความสูง / รอบสอง: วาดจริง
  const ops = [];
  let y = 0;
  for (const b of doc) {
    if (b.t === 'gap') { y += b.h ?? 12; continue; }
    if (b.t === 'line') { ops.push({ op: 'line', y: y + 8 }); y += 18; continue; }
    if (b.t === 'text' || b.t === 'box') {
      const size = b.size || (b.t === 'box' ? 'xl' : 'md');
      ctx.font = font(size, b.bold ?? b.t === 'box');
      const lh = Math.round((SIZES[size] || 24) * 1.35);
      const lines = wrap(ctx, b.text, inner - (b.t === 'box' ? 16 : 0));
      const top = y;
      if (b.t === 'box') y += 6;
      for (const ln of lines) { ops.push({ op: 'text', text: ln, y, size, bold: b.bold ?? b.t === 'box', align: b.t === 'box' ? 'center' : b.align || 'left', lh }); y += lh; }
      if (b.t === 'box') { y += 6; ops.push({ op: 'rect', y: top, h: y - top }); y += 6; }
      continue;
    }
    if (b.t === 'row') {
      const size = b.size || 'md';
      ctx.font = font(size, b.bold);
      const lh = Math.round((SIZES[size] || 24) * 1.35);
      const rightW = ctx.measureText(String(b.right ?? '')).width;
      const lines = wrap(ctx, b.left, inner - rightW - 12);
      lines.forEach((ln, i) => {
        ops.push({ op: 'text', text: ln, y, size, bold: b.bold, align: 'left', lh });
        if (i === 0) ops.push({ op: 'text', text: String(b.right ?? ''), y, size, bold: b.bold, align: 'right', lh });
        y += lh;
      });
      continue;
    }
    if (b.t === 'item') {
      ctx.font = font('lg', true);
      const qty = `${b.qty}×`;
      const qw = Math.max(ctx.measureText('99×').width, ctx.measureText(qty).width) + 8;
      const lh = Math.round(SIZES.lg * 1.3);
      const lines = wrap(ctx, b.name, inner - qw);
      ops.push({ op: 'text', text: qty, y, size: 'lg', bold: true, align: 'left', lh, x: pad });
      lines.forEach((ln) => { ops.push({ op: 'text', text: ln, y, size: 'lg', bold: true, align: 'left', lh, x: pad + qw }); y += lh; });
      if (b.note) {
        ctx.font = font('md', false);
        for (const ln of wrap(ctx, '» ' + b.note, inner - qw)) {
          ops.push({ op: 'text', text: ln, y, size: 'md', bold: false, align: 'left', lh: 30, x: pad + qw }); y += 30;
        }
      }
      y += 4;
    }
  }

  canvas.width = width;
  canvas.height = Math.max(1, Math.ceil(y) + 8);
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  ctx.strokeStyle = '#000';
  ctx.textBaseline = 'top';
  for (const o of ops) {
    if (o.op === 'line') {
      ctx.lineWidth = 2; ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(pad, o.y); ctx.lineTo(width - pad, o.y); ctx.stroke(); ctx.setLineDash([]);
    } else if (o.op === 'rect') {
      ctx.lineWidth = 3; ctx.strokeRect(pad + 1, o.y + 1, inner - 2, o.h - 2);
    } else {
      ctx.font = font(o.size, o.bold);
      const w = ctx.measureText(o.text).width;
      const x = o.x ?? (o.align === 'center' ? (width - w) / 2 : o.align === 'right' ? width - pad - w : pad);
      ctx.fillText(o.text, x, o.y + Math.round(((o.lh || 30) - (SIZES[o.size] || 24)) / 2));
    }
  }
  return canvas;
}

// ---------- แปลงภาพเป็นคำสั่ง ESC/POS ----------
/** canvas → ESC/POS (GS v 0 เป็นช่วงๆ กันบัฟเฟอร์เครื่องพิมพ์ล้น) */
export function canvasToEscPos(canvas, { feed = 4 } = {}) {
  const { width, height } = canvas;
  const data = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const bytesPerRow = Math.ceil(width / 8);
  const out = [0x1b, 0x40]; // ESC @ เริ่มต้นเครื่องพิมพ์
  const BAND = 24;
  for (let top = 0; top < height; top += BAND) {
    const rows = Math.min(BAND, height - top);
    out.push(0x1d, 0x76, 0x30, 0x00, bytesPerRow & 0xff, bytesPerRow >> 8, rows & 0xff, rows >> 8);
    for (let y = top; y < top + rows; y++) {
      for (let bx = 0; bx < bytesPerRow; bx++) {
        let byte = 0;
        for (let bit = 0; bit < 8; bit++) {
          const x = bx * 8 + bit;
          if (x >= width) continue;
          const i = (y * width + x) * 4;
          const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
          if (lum < 160 && data[i + 3] > 0) byte |= 0x80 >> bit;
        }
        out.push(byte);
      }
    }
  }
  out.push(0x1b, 0x64, feed); // ESC d n: เลื่อนกระดาษ n บรรทัด (ให้ฉีกได้)
  out.push(0x1d, 0x56, 0x42, 0x00); // GS V: ตัดกระดาษ (เครื่องที่ไม่มีใบมีดจะไม่สนใจ)
  return new Uint8Array(out);
}

/** พิมพ์หลายเอกสารต่อกัน (แต่ละใบเลื่อนกระดาษให้ฉีกแยกได้) */
export async function printDocs(docs) {
  if (!conn) throw new Error('ยังไม่ได้เชื่อมต่อเครื่องพิมพ์ — กดปุ่ม 🖨 ด้านบนเพื่อเชื่อมต่อ');
  const paper = printerSettings.get().paper;
  for (const doc of docs) {
    const canvas = await renderDoc(doc, paper);
    await conn.write(canvasToEscPos(canvas));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
