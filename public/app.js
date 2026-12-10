// ===== ระบบ POS ร้านอาหาร (frontend) =====
import { backend, watchKitchenTickets } from './backend.js?v=202612101413';
import {
  printerSettings, printerStatus, onPrinterChange, directMode, directReady, autoReconnect, printDocs,
  connectBluetooth, connectUsb, disconnectPrinter, renderDoc, support as printerSupport,
} from './printer.js?v=202612101413';

const $app = document.getElementById('app');
const $modal = document.getElementById('modal-root');
const $toast = document.getElementById('toast');

const state = {
  user: null,
  menu: [],
  accounts: [],
  kitchens: [],
  cart: [], // { menu_item_id, name, price, qty, note }
  orderType: 'dine_in',
  tableNo: '',
  posMode: null,     // null = หน้าเริ่ม (เลือกทานที่ร้าน/กลับบ้าน) | 'dine_in' | 'takeaway'
  posPane: 'start',  // 'start' | 'menu' | 'tables'
  tables: [],        // ผังโต๊ะ + สถานะบิล
  table: null,       // โต๊ะที่เลือกอยู่ { id, name }
  tableBill: null,   // บิลที่เปิดอยู่ของโต๊ะที่เลือก (null = ยังไม่มี)
  discount: 0,
  category: 'ทั้งหมด',
  search: '',
};

// ---------- utils ----------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const baht = (n) => '฿' + Number(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const todayStr = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
// ชื่อโต๊ะจากผังมีคำว่า "โต๊ะ" อยู่แล้ว (เช่น "โต๊ะ 3"); เลขโต๊ะแบบเก่า ("5") เติมให้
const tableLabel = (no) => (/^\s*โต๊ะ/.test(String(no)) ? String(no) : `โต๊ะ ${no}`);
const ORDER_TYPE = { dine_in: 'ทานที่ร้าน', takeaway: 'กลับบ้าน' };
const PAY = { cash: 'เงินสด', qr: 'สแกน QR' };

// ทุกการเรียกข้อมูลผ่าน backend.js (Supabase) — error มี status / retryable เหมือนเดิม
async function api(path, opts = {}) {
  try {
    return await backend(path, opts);
  } catch (err) {
    if (err.status === 401 && path !== '/login' && path !== '/me') { state.user = null; render(); }
    throw err;
  }
}
// ออกจากระบบจากที่อื่น (token หมดอายุ / แท็บอื่น) → กลับหน้าเข้าสู่ระบบ
window.addEventListener('pos:signed-out', () => { if (state.user) { state.user = null; render(); } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// ไม่ใช้ crypto.randomUUID เพราะใช้ได้เฉพาะหน้า https/localhost
const newRequestId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');

let toastTimer;
function toast(msg, isErr = false) {
  $toast.textContent = msg;
  $toast.className = 'toast' + (isErr ? ' err' : '');
  $toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($toast.hidden = true), 2600);
}
const fail = (e) => toast(e.message, true);

let modalOnClose = null;
function openModal(html, { wide = false, onMount, onClose } = {}) {
  modalOnClose = null;
  $modal.innerHTML = `<div class="modal-backdrop"><div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true">${html}</div></div>`;
  modalOnClose = onClose || null;
  const back = $modal.firstElementChild;
  back.addEventListener('mousedown', (e) => { if (e.target === back) closeModal(); });
  $modal.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', closeModal));
  const first = $modal.querySelector('input, select');
  if (first) setTimeout(() => first.focus(), 30);
  onMount?.($modal.querySelector('.modal'));
}
function closeModal() {
  const cb = modalOnClose;
  modalOnClose = null;
  $modal.innerHTML = '';
  cb?.();
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

function confirmBox(message, okText = 'ยืนยัน') {
  return new Promise((resolve) => {
    openModal(`<h3>ยืนยัน</h3><p>${esc(message)}</p>
      <div class="row"><span class="spacer"></span><button class="btn" data-close>ยกเลิก</button><button class="btn primary" id="cf-ok">${esc(okText)}</button></div>`,
    { onMount: (m) => {
      m.querySelector('#cf-ok').onclick = () => { closeModal(); resolve(true); };
      m.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => resolve(false)));
    } });
  });
}

// ---------- routing ----------
const ROUTES = {
  pos: { label: 'ขายหน้าร้าน', roles: ['admin', 'staff'], render: renderPOS },
  orders: { label: 'บิลวันนี้', roles: ['admin', 'staff'], render: renderOrders },
  menu: { label: 'จัดการเมนู', roles: ['admin'], render: renderMenuAdmin },
  users: { label: 'บัญชีผู้ใช้', roles: ['admin'], render: renderUsers },
  accounts: { label: 'บัญชี QR', roles: ['admin'], render: renderAccounts },
  reports: { label: 'สรุปยอดขาย', roles: ['admin'], render: renderReports },
  // จอครัว: อยู่ในแถบเมนูของ staff; admin เปิดจากหน้าต่าง "จัดการครัว" (แถบเมนู admin เต็มบน iPad แนวตั้ง)
  station: { label: 'จอครัว', roles: ['admin', 'staff'], nav: ['staff'], render: renderStation },
};
// หน้าที่มีงานเบื้องหลัง (realtime, ตัวจับเวลา) ลงทะเบียนฟังก์ชันเก็บกวาดไว้ที่นี่
let viewCleanup = null;
const onLeaveView = (fn) => { viewCleanup = fn; };
const currentRoute = () => {
  const r = location.hash.replace('#/', '') || 'pos';
  return ROUTES[r] && ROUTES[r].roles.includes(state.user?.role) ? r : 'pos';
};
window.addEventListener('hashchange', () => render());

function render() {
  closeModal();
  if (viewCleanup) { try { viewCleanup(); } catch { /* ignore */ } viewCleanup = null; }
  if (!state.user) return renderLogin();
  const route = currentRoute();
  const links = Object.entries(ROUTES).filter(([, r]) => (r.nav || r.roles).includes(state.user.role))
    .map(([k, r]) => `<a href="#/${k}" class="${k === route ? 'active' : ''}">${r.label}</a>`).join('');
  $app.innerHTML = `
    <header class="topbar">
      <div class="logo">🍜 POS</div>
      <nav class="nav">${links}</nav>
      <span class="spacer"></span>
      <div class="user-chip">
        <span class="uname">${esc(state.user.display_name)}</span>
        <span class="badge ${state.user.role === 'admin' ? 'admin' : ''}">${state.user.role === 'admin' ? 'Admin' : 'Staff'}</span>
        <button class="btn sm" id="btn-printer" title="ตั้งค่าเครื่องพิมพ์">🖨<span class="pdot"></span></button>
        <button class="btn sm" id="btn-pw" title="เปลี่ยนรหัสผ่าน">🔑<span class="lbl">เปลี่ยนรหัส</span></button>
        <button class="btn sm" id="btn-logout" title="ออกจากระบบ"><span class="lbl">ออกจากระบบ</span><span class="short">ออก</span></button>
      </div>
    </header>
    <main id="view"></main>`;
  document.getElementById('btn-logout').onclick = async () => { await api('/logout', { method: 'POST' }).catch(() => {}); state.user = null; state.cart = []; render(); };
  document.getElementById('btn-pw').onclick = changePasswordModal;
  document.getElementById('btn-printer').onclick = printerModal;
  updatePrinterDot();
  ROUTES[route].render(document.getElementById('view'));
}

// ---------- เครื่องพิมพ์ (ตั้งค่าแยกแต่ละเครื่อง) ----------
function updatePrinterDot() {
  const dot = document.querySelector('#btn-printer .pdot');
  if (!dot) return;
  const st = printerStatus();
  dot.className = 'pdot ' + (st.mode === 'system' ? '' : st.connected ? 'on' : 'off');
  dot.parentElement.title = st.mode === 'system' ? 'เครื่องพิมพ์: หน้าต่างพิมพ์ของระบบ'
    : st.connected ? `เครื่องพิมพ์: ${st.name} (เชื่อมต่อแล้ว)` : 'เครื่องพิมพ์: ยังไม่เชื่อมต่อ';
}
onPrinterChange(updatePrinterDot);

const TEST_DOC = () => [
  { t: 'text', text: 'ทดสอบเครื่องพิมพ์', size: 'lg', bold: true, align: 'center' },
  { t: 'text', text: new Date().toLocaleString('th-TH'), size: 'sm', align: 'center' },
  { t: 'line' },
  { t: 'row', left: '2 × ข้าวกะเพราหมูไข่ดาว', right: '฿120.00', size: 'sm' },
  { t: 'text', text: '   - เผ็ดน้อย ไม่ใส่ถั่วฝักยาว', size: 'sm' },
  { t: 'row', left: '1 × ชาไทยเย็น', right: '฿35.00', size: 'sm' },
  { t: 'line' },
  { t: 'row', left: 'ยอดสุทธิ', right: '฿155.00', size: 'lg', bold: true },
  { t: 'line' },
  { t: 'box', text: 'ครัวร้อน', size: 'xl' },
  { t: 'item', qty: 2, name: 'ข้าวกะเพราหมูไข่ดาว', note: 'เผ็ดน้อย' },
  { t: 'text', text: 'ถ้าอ่านภาษาไทยออกครบ แสดงว่าพร้อมใช้งาน', size: 'sm', align: 'center' },
];

function printerModal() {
  const draw = async (m) => {
    const st = printerStatus();
    const isDirect = st.mode !== 'system';
    const supported = st.mode === 'bluetooth' ? printerSupport.bluetooth : st.mode === 'usb' ? printerSupport.usb : true;
    m.querySelector('#pr-body').innerHTML = `
      <label class="field">วิธีพิมพ์ (ตั้งเฉพาะเครื่องนี้)
        <select class="input" id="pr-mode">
          <option value="system" ${st.mode === 'system' ? 'selected' : ''}>หน้าต่างพิมพ์ของระบบ (iPad / AirPrint / ไดรเวอร์)</option>
          <option value="bluetooth" ${st.mode === 'bluetooth' ? 'selected' : ''}>พิมพ์ตรง — Bluetooth</option>
          <option value="usb" ${st.mode === 'usb' ? 'selected' : ''}>พิมพ์ตรง — สาย USB / OTG</option>
        </select></label>
      <label class="field">ขนาดกระดาษ
        <select class="input" id="pr-paper">
          <option value="58" ${Number(st.paper) === 58 ? 'selected' : ''}>58 มม.</option>
          <option value="80" ${Number(st.paper) === 80 ? 'selected' : ''}>80 มม.</option>
        </select></label>
      ${isDirect ? (supported ? `
        <div class="row">
          ${st.connected ? `<span class="kbadge ok">● เชื่อมต่อแล้ว: ${esc(st.name)}</span><span class="spacer"></span><button class="btn sm" id="pr-off">ตัดการเชื่อมต่อ</button>`
            : `<span class="kbadge warn">● ยังไม่เชื่อมต่อ</span><span class="spacer"></span><button class="btn primary" id="pr-connect">เชื่อมต่อเครื่องพิมพ์</button>`}
        </div>
        <div class="muted" style="font-size:13px">${st.mode === 'bluetooth'
          ? 'เปิดเครื่องพิมพ์ แล้วกด "เชื่อมต่อ" เลือกชื่อเครื่องพิมพ์ในรายการ (ไม่ต้องจับคู่ในการตั้งค่า Bluetooth ของเครื่องก่อน) · ถ้าปิดแอป/รีเฟรชหน้า อาจต้องกดเชื่อมต่อใหม่'
          : 'ต่อสาย USB (OTG) แล้วกด "เชื่อมต่อ" เลือกเครื่องพิมพ์ · ครั้งต่อไประบบจะเชื่อมต่อเองอัตโนมัติ'}</div>`
        : `<div class="kbadge warn" style="display:block;padding:10px">เบราว์เซอร์นี้ไม่รองรับการพิมพ์ตรงแบบ ${st.mode === 'bluetooth' ? 'Bluetooth' : 'USB'} — ใช้ Google Chrome บนแท็บเล็ต/มือถือ Android หรือคอมพิวเตอร์ (Safari บน iPad/iPhone ไม่รองรับ)</div>`)
        : '<div class="muted" style="font-size:13px">ใช้หน้าต่างพิมพ์ของเบราว์เซอร์ — เหมาะกับ iPad + เครื่องพิมพ์ AirPrint หรือคอมที่ลงไดรเวอร์เครื่องพิมพ์แล้ว</div>'}
      <div class="row"><b>ตัวอย่างงานพิมพ์</b><span class="spacer"></span><button class="btn" id="pr-test">🖨 ทดสอบพิมพ์</button></div>
      <div class="pr-preview" id="pr-preview"></div>`;

    m.querySelector('#pr-mode').onchange = (e) => { if (e.target.value === 'system') disconnectPrinter(); printerSettings.set({ mode: e.target.value }); draw(m); };
    m.querySelector('#pr-paper').onchange = (e) => { printerSettings.set({ paper: Number(e.target.value) }); draw(m); };
    m.querySelector('#pr-off')?.addEventListener('click', () => { disconnectPrinter(); draw(m); });
    m.querySelector('#pr-connect')?.addEventListener('click', async () => {
      try {
        const c = await (st.mode === 'bluetooth' ? connectBluetooth() : connectUsb());
        toast(`เชื่อมต่อ ${c.name} แล้ว`);
      } catch (e) {
        if (e.name !== 'NotFoundError') fail(new Error(`เชื่อมต่อไม่สำเร็จ: ${e.message}`)); // NotFoundError = ผู้ใช้กดยกเลิก
      }
      draw(m);
    });
    m.querySelector('#pr-test').onclick = async () => {
      const ok = await outputPrint({ html: `<div class="receipt"><div class="c"><b>ทดสอบเครื่องพิมพ์</b></div><div class="c">${new Date().toLocaleString('th-TH')}</div><hr><div class="c">ถ้าอ่านภาษาไทยออกครบ แสดงว่าพร้อมใช้งาน</div></div>`, docs: [TEST_DOC()] });
      if (ok && isDirect) toast('ส่งไปเครื่องพิมพ์แล้ว');
    };
    // ตัวอย่างหน้าตาที่เครื่องพิมพ์ความร้อนจะพิมพ์ (วาดแบบเดียวกับที่ส่งจริง)
    try {
      const canvas = await renderDoc(TEST_DOC(), st.paper);
      canvas.className = 'pr-canvas';
      m.querySelector('#pr-preview')?.replaceChildren(canvas);
    } catch { /* ไม่มี canvas */ }
  };
  openModal(`<h3>🖨 เครื่องพิมพ์</h3><div class="form-grid" id="pr-body"></div>
    <div class="row"><span class="spacer"></span><button class="btn" data-close>เสร็จ</button></div>`,
  { onMount: (m) => draw(m) });
}

// ---------- login ----------
function renderLogin() {
  $app.innerHTML = `
    <div class="login-wrap">
      <form class="login-card form-grid" id="login-form">
        <div class="brand-mark">POS</div>
        <div><h1>เข้าสู่ระบบ</h1><div class="muted">ระบบขายหน้าร้านอาหาร</div></div>
        <label class="field">ชื่อผู้ใช้<input class="input" name="username" autocomplete="username" required></label>
        <label class="field">รหัสผ่าน<input class="input" name="password" type="password" autocomplete="current-password" required></label>
        <div class="error" id="login-err"></div>
        <button class="btn primary lg block" type="submit">เข้าสู่ระบบ</button>
      </form>
    </div>`;
  const form = document.getElementById('login-form');
  form.username.focus();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      state.user = await api('/login', { body: { username: form.username.value, password: form.password.value } });
      location.hash = '#/pos';
      render();
    } catch (err) {
      document.getElementById('login-err').textContent = err.message;
      btn.disabled = false;
    }
  };
}

function changePasswordModal() {
  openModal(`<h3>เปลี่ยนรหัสผ่าน</h3>
    <form class="form-grid" id="pw-form">
      <label class="field">รหัสผ่านเดิม<input class="input" type="password" name="current" required></label>
      <label class="field">รหัสผ่านใหม่ (อย่างน้อย 6 ตัว)<input class="input" type="password" name="next" minlength="6" required></label>
      <div class="row"><span class="spacer"></span><button type="button" class="btn" data-close>ยกเลิก</button><button class="btn primary">บันทึก</button></div>
    </form>`, { onMount: (m) => {
    m.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      try { await api('/me/password', { body: { current: e.target.current.value, next: e.target.next.value } }); closeModal(); toast('เปลี่ยนรหัสผ่านแล้ว'); }
      catch (err) { fail(err); }
    };
  } });
}

// ---------- POS ----------
const cartSubtotal = () => round2(state.cart.reduce((s, l) => s + l.price * l.qty, 0));
const cartTotal = () => round2(Math.max(cartSubtotal() - Math.min(state.discount, cartSubtotal()), 0));

async function renderPOS(view) {
  view.innerHTML = `<div class="pos">
    <section class="pos-menu">
      <div class="row pos-bar" id="pos-bar">
        <button class="btn sm" id="pos-back">← เริ่มใหม่</button>
        <span class="mode-chip" id="mode-chip"></span>
        <div class="seg pane-seg" id="pane-seg"><button data-pane="tables">🪑 ผังโต๊ะ <span id="busy-count"></span></button><button data-pane="menu">🍽 เมนู</button></div>
        <input class="input" id="menu-search" placeholder="ค้นหาเมนู..." value="${esc(state.search)}" style="max-width:240px">
        <span class="spacer"></span>
        ${state.user.role === 'admin' ? '<button class="btn sm" id="edit-tables" hidden>✏ จัดการโต๊ะ</button>' : ''}
      </div>
      <div id="pane-start" class="start-pane">
        <button class="start-btn dine" id="start-dine"><span class="sb-icon">🍽</span><span class="sb-title">ทานที่ร้าน</span><span class="sb-sub">เลือกโต๊ะ → สั่งอาหาร → เช็คบิลทีหลัง</span></button>
        <button class="start-btn take" id="start-take"><span class="sb-icon">🛍</span><span class="sb-title">กลับบ้าน</span><span class="sb-sub">เลือกเมนู → จ่ายเงินทันที</span></button>
      </div>
      <div id="pane-menu"><div class="cats" id="cats"></div>
        <div class="menu-grid" id="menu-grid"><div class="muted">กำลังโหลด...</div></div></div>
      <div id="pane-tables" hidden><div class="table-map" id="table-map"><div class="muted">กำลังโหลด...</div></div></div>
    </section>
    <aside class="cart" id="cart"></aside>
  </div>`;
  view.querySelector('#menu-search').oninput = (e) => { state.search = e.target.value; drawMenu(); };
  view.querySelectorAll('[data-pane]').forEach((b) => (b.onclick = () => setPane(b.dataset.pane)));
  view.querySelector('#edit-tables')?.addEventListener('click', tablesModal);
  view.querySelector('#start-dine').onclick = () => startMode('dine_in');
  view.querySelector('#start-take').onclick = () => startMode('takeaway');
  view.querySelector('#pos-back').onclick = backToStart;
  setPane(state.posMode ? state.posPane : 'start');
  drawCart();
  // อัปเดตสถานะโต๊ะเป็นระยะ (หลายเครื่องเห็นตรงกัน)
  const timer = setInterval(() => { if (document.visibilityState === 'visible') refreshTables(); }, 15000);
  onLeaveView(() => clearInterval(timer));
  refreshTables();
  if (state.table) refreshTableBill();
  try {
    [state.menu, state.accounts, state.kitchens] = await Promise.all([api('/menu'), api('/payment-accounts'), api('/kitchens').catch(() => [])]);
    if (state.user.role === 'admin') state.accounts = state.accounts.filter((a) => a.active);
    state.menu = state.menu.filter((m) => m.available);
    // ลบรายการในตะกร้าที่ไม่มีขายแล้ว และอัปเดตราคา
    state.cart = state.cart.filter((l) => state.menu.some((m) => m.id === l.menu_item_id))
      .map((l) => { const m = state.menu.find((x) => x.id === l.menu_item_id); return { ...l, name: m.name, price: m.price }; });
    drawMenu(); drawCart();
  } catch (e) { fail(e); }
}

// ---------- ผังโต๊ะ ----------
function setPane(pane) {
  state.posPane = pane;
  const menu = document.getElementById('pane-menu');
  if (!menu) return;
  document.getElementById('pane-start').hidden = pane !== 'start';
  menu.hidden = pane !== 'menu';
  document.getElementById('pane-tables').hidden = pane !== 'tables';
  syncPosBar();
  if (pane === 'tables') refreshTables();
}

/** แถบด้านบนของหน้าขาย: บอกว่าอยู่โหมดไหน / โต๊ะไหน */
function syncPosBar() {
  const bar = document.getElementById('pos-bar');
  if (!bar) return;
  const pane = state.posPane;
  bar.hidden = pane === 'start';
  const dine = state.posMode === 'dine_in';
  document.getElementById('mode-chip').innerHTML = dine
    ? `🍽 ทานที่ร้าน${state.table ? ` · <b>${esc(state.table.name)}</b>` : ''}` : '🛍 กลับบ้าน';
  document.getElementById('mode-chip').className = 'mode-chip ' + (dine ? 'dine' : 'take');
  document.getElementById('pane-seg').hidden = !dine;
  document.querySelectorAll('[data-pane]').forEach((b) => {
    b.classList.toggle('active', b.dataset.pane === pane);
    if (b.dataset.pane === 'menu') b.disabled = dine && !state.table; // ทานที่ร้าน: เลือกโต๊ะก่อน
  });
  document.getElementById('menu-search').hidden = pane !== 'menu';
  const edit = document.getElementById('edit-tables');
  if (edit) edit.hidden = pane !== 'tables';
}

function startMode(mode) {
  state.posMode = mode;
  state.orderType = mode;
  state.table = null; state.tableBill = null; state.cart = []; state.discount = 0;
  setPane(mode === 'dine_in' ? 'tables' : 'menu');
  drawCart(); drawMenu();
}

async function backToStart({ ask = true } = {}) {
  if (ask && state.cart.length && !(await confirmBox(`ยังมีรายการที่ยังไม่${state.table ? 'ส่งครัว' : 'จ่ายเงิน'} ${state.cart.length} รายการ — ล้างแล้วกลับหน้าเริ่ม?`, 'ล้างและกลับ'))) return;
  state.posMode = null; state.table = null; state.tableBill = null; state.cart = []; state.discount = 0;
  setPane('start');
  drawCart(); drawMenu(); drawTableMap();
}

const minutesSince = (iso) => (iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000)) : 0);
const fmtDuration = (min) => (min < 60 ? `${min} นาที` : `${Math.floor(min / 60)} ชม. ${min % 60} นาที`);

async function refreshTables() {
  try { state.tables = await api('/tables'); } catch { return; }
  drawTableMap();
  // บิลของโต๊ะที่เลือกถูกปิด/ยกเลิกจากเครื่องอื่น
  if (state.table) {
    const t = state.tables.find((x) => x.id === state.table.id);
    if (!t) { state.table = null; state.tableBill = null; drawCart(); }
    else if ((t.bill?.id || null) !== (state.tableBill?.id || null) || (t.bill && t.bill.total !== state.tableBill?.total)) refreshTableBill();
  }
}

function drawTableMap() {
  const busy = state.tables.filter((t) => t.bill).length;
  const bc = document.getElementById('busy-count');
  if (bc) bc.textContent = busy ? `(${busy})` : '';
  const map = document.getElementById('table-map');
  if (!map) return;
  if (!state.tables.length) { map.innerHTML = '<div class="muted">ยังไม่มีโต๊ะ' + (state.user.role === 'admin' ? ' — กด "จัดการโต๊ะ" เพื่อเพิ่ม' : '') + '</div>'; return; }
  const cols = Math.max(...state.tables.map((t) => t.pos_col));
  map.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  map.innerHTML = state.tables.map((t) => {
    const b = t.bill;
    const min = b ? minutesSince(b.opened_at) : 0;
    return `<button class="table-tile ${b ? 'busy' : ''} ${state.table?.id === t.id ? 'selected' : ''} ${min >= 90 ? 'long' : ''}"
        style="grid-column:${t.pos_col};grid-row:${t.pos_row}" data-table="${t.id}">
      <span class="tt-name">${esc(t.name)}</span>
      ${b ? `<span class="tt-total num">${baht(b.total)}</span><span class="tt-meta">${b.qty} รายการ · ${fmtDuration(min)}</span>`
        : '<span class="tt-meta">ว่าง</span>'}
    </button>`;
  }).join('');
  map.querySelectorAll('[data-table]').forEach((el) => (el.onclick = () => selectTable(Number(el.dataset.table))));
}

async function selectTable(id) {
  const t = state.tables.find((x) => x.id === id);
  if (!t) return;
  if (state.table?.id !== id && state.cart.length && !(await confirmBox(`ย้ายรายการที่ยังไม่ส่งครัว (${state.cart.length} รายการ) ไป ${t.name}?`, 'ย้าย'))) return;
  state.table = { id: t.id, name: t.name };
  state.tableBill = null;
  state.posMode = 'dine_in';
  state.orderType = 'dine_in';
  state.discount = 0;
  setPane('menu');
  drawTableMap();
  drawCart();
  refreshTableBill();
}

async function refreshTableBill() {
  if (!state.table) return;
  const id = state.table.id;
  try {
    const bill = await api(`/tables/${id}/bill`);
    if (state.table?.id !== id) return;
    state.tableBill = bill;
    drawCart();
  } catch (e) { fail(e); }
}

async function leaveTable() {
  if (state.cart.length && !(await confirmBox('ยังมีรายการที่ยังไม่ส่งครัว — ออกจากโต๊ะและล้างรายการเหล่านี้?', 'ออกจากโต๊ะ'))) return;
  state.table = null; state.tableBill = null; state.cart = []; state.discount = 0;
  setPane('tables');
  drawCart(); drawMenu(); drawTableMap();
}

// ส่งรายการใหม่เข้าโต๊ะ + ส่งครัว (รหัสรอบส่งผูกกับรายการ: กดซ้ำ/ลองใหม่ ไม่เพิ่มซ้ำ)
let sendBatch = null;
async function sendToKitchen(btn) {
  if (!state.table || !state.cart.length) return;
  const items = state.cart.map((l) => ({ menu_item_id: l.menu_item_id, qty: l.qty, note: l.note }));
  const key = JSON.stringify([state.table.id, items]);
  if (!sendBatch || sendBatch.key !== key) sendBatch = { key, id: newRequestId() };
  const batchId = sendBatch.id;
  btn.disabled = true;
  const label = btn.textContent;
  for (let attempt = 0; ; attempt++) {
    try {
      const order = await api(`/tables/${state.table.id}/add`, { body: { items, batch_id: batchId }, timeout: 45000 });
      sendBatch = null;
      state.tableBill = order;
      state.cart = [];
      drawCart(); drawMenu(); refreshTables();
      // พิมพ์ใบสั่งเฉพาะรอบนี้ ของครัวที่พิมพ์ที่เครื่องคิดเงิน (ครัวที่มีเครื่องประจำครัวได้รับจากคิวเอง)
      const batch = { ...order, items: order.items.filter((i) => i.batch_id === batchId) };
      const stationIds = new Set(state.kitchens.filter((k) => k.print_mode === 'station').map((k) => k.id));
      const local = kitchenGroups(batch).filter((g) => !stationIds.has(g.kitchen_id)).map((g) => g.kitchen);
      const sentTo = kitchenGroups(batch).map((g) => g.kitchen).join(', ');
      toast(`ส่งครัวแล้ว: ${sentTo}`);
      if (autoKitchenPrint.get() && local.length) printKitchenTickets(batch, local);
      return;
    } catch (e) {
      if (e.retryable && attempt < 2) { btn.textContent = 'เน็ตสะดุด กำลังลองใหม่...'; await sleep(1500); continue; }
      btn.textContent = label; btn.disabled = false;
      fail(e.retryable ? new Error('ส่งครัวไม่สำเร็จเพราะเน็ตมีปัญหา — กดอีกครั้งได้ จะไม่สั่งซ้ำ') : e);
      return;
    }
  }
}

// ลด/ลบจานที่ส่งครัวแล้ว (บิลยังไม่เช็คบิล) — ครัวได้ใบยกเลิก, บันทึกประวัติว่าใครลด
function reduceModal(item) {
  if (!item) return;
  let n = 1;
  const requestId = newRequestId(); // กดซ้ำ/ลองใหม่ ใช้รหัสเดิม = ไม่ลดซ้ำ
  openModal(`<h3>ลด / ลบ: ${esc(item.name)}</h3>
    <div class="muted">สั่งแล้ว ${item.qty} ที่${item.note ? ` · ${esc(item.note)}` : ''}${item.kitchen_name ? ` — ครัว${esc(item.kitchen_name)}จะได้ใบแจ้งยกเลิก` : ''}</div>
    <div class="row" style="justify-content:center;gap:16px">
      <div class="stepper big"><button id="rd-dec" aria-label="ลดจำนวน">−</button><span id="rd-n">1</span><button id="rd-inc" aria-label="เพิ่มจำนวน">+</button></div>
    </div>
    <div class="row"><button class="btn" data-close>ยกเลิก</button><span class="spacer"></span>
      ${item.qty > 1 ? `<button class="btn danger" id="rd-all">ลบทั้งหมด (${item.qty})</button>` : ''}
      <button class="btn primary" id="rd-ok">ลด 1 ที่</button></div>`, {
    onMount: (m) => {
      const upd = () => {
        m.querySelector('#rd-n').textContent = n;
        m.querySelector('#rd-ok').textContent = n === item.qty ? `ลบจานนี้ (${n})` : `ลด ${n} ที่`;
      };
      m.querySelector('#rd-dec').onclick = () => { n = Math.max(1, n - 1); upd(); };
      m.querySelector('#rd-inc').onclick = () => { n = Math.min(item.qty, n + 1); upd(); };
      const go = async (qty, btn) => {
        btn.disabled = true;
        for (let attempt = 0; ; attempt++) {
          try {
            const res = await api(`/order-items/${item.id}/reduce`, { body: { qty, request_id: requestId }, timeout: 45000 });
            closeModal();
            const { cancelled, ...order } = res;
            if (order.status === 'void') {
              toast(`ลบรายการสุดท้ายแล้ว — ${state.table?.name || 'โต๊ะ'} ว่าง`);
              state.table = null; state.tableBill = null; state.cart = [];
              setPane('tables'); drawCart(); drawMenu();
            } else {
              state.tableBill = order;
              drawCart();
              toast(`ลด ${qty} × ${item.name} แล้ว`);
            }
            refreshTables();
            // ใบยกเลิก: ครัวที่พิมพ์ที่เครื่องคิดเงิน พิมพ์ที่นี่ (ครัวที่มีเครื่องประจำครัวได้รับจากคิวเอง)
            if (cancelled && cancelled.kitchen_id && !cancelled.station && autoKitchenPrint.get()) {
              const o = { ...order, table_no: order.table_no };
              const g = { kitchen: cancelled.kitchen_name, items: [{ qty: cancelled.qty, name: cancelled.name, note: cancelled.note }], qty: cancelled.qty };
              outputPrint({ html: kitchenTicketHTML(o, g, { kind: 'void' }), docs: [kitchenDoc(o, g, { kind: 'void' })] });
            }
            return;
          } catch (e) {
            if (e.retryable && attempt < 2) { await sleep(1500); continue; }
            btn.disabled = false;
            fail(e.retryable ? new Error('ลดรายการไม่สำเร็จเพราะเน็ตมีปัญหา — กดอีกครั้งได้ จะไม่ลดซ้ำ') : e);
            return;
          }
        }
      };
      m.querySelector('#rd-ok').onclick = (e) => go(n, e.currentTarget);
      m.querySelector('#rd-all')?.addEventListener('click', (e) => go(item.qty, e.currentTarget));
      upd();
    },
  });
}

const tableTotal = () => (state.tableBill ? round2(state.tableBill.subtotal - Math.min(state.discount, state.tableBill.subtotal)) : 0);

// เช็คบิลโต๊ะ (เรียกซ้ำได้ ไม่คิดเงินซ้ำ)
async function payTable(extra, btn) {
  const bill = state.tableBill;
  if (!bill) return;
  btn.disabled = true;
  const label = btn.textContent;
  for (let attempt = 0; ; attempt++) {
    try {
      const order = await api(`/orders/${bill.id}/pay`, { body: { discount: state.discount, ...extra }, timeout: 45000 });
      backToStart({ ask: false });
      refreshTables();
      receiptModal(order, { fresh: true, kitchenAlreadySent: true });
      return;
    } catch (e) {
      if (e.retryable && attempt < 2) { btn.textContent = 'เน็ตสะดุด กำลังลองใหม่...'; await sleep(1500); continue; }
      btn.textContent = label; btn.disabled = false;
      fail(e.retryable ? new Error('เช็คบิลไม่สำเร็จเพราะเน็ตมีปัญหา — กดยืนยันอีกครั้งได้ จะไม่คิดเงินซ้ำ') : e);
      return;
    }
  }
}

function drawMenu() {
  const cats = ['ทั้งหมด', ...new Set(state.menu.map((m) => m.category))];
  if (!cats.includes(state.category)) state.category = 'ทั้งหมด';
  const catsEl = document.getElementById('cats');
  const grid = document.getElementById('menu-grid');
  if (!catsEl) return;
  catsEl.innerHTML = cats.map((c) => `<button class="cat ${c === state.category ? 'active' : ''}" data-cat="${esc(c)}">${esc(c)}</button>`).join('');
  catsEl.querySelectorAll('.cat').forEach((b) => (b.onclick = () => { state.category = b.dataset.cat; drawMenu(); }));
  const q = state.search.trim().toLowerCase();
  const items = state.menu.filter((m) => (state.category === 'ทั้งหมด' || m.category === state.category) && (!q || m.name.toLowerCase().includes(q)));
  grid.innerHTML = items.length ? items.map((m) => {
    const inCart = state.cart.find((l) => l.menu_item_id === m.id);
    return `<button class="menu-tile" data-id="${m.id}">
      <span class="name">${esc(m.name)}</span>
      <span class="row"><span class="price">${baht(m.price)}</span><span class="spacer"></span>${inCart ? `<span class="qty-dot">${inCart.qty}</span>` : ''}</span>
    </button>`;
  }).join('') : '<div class="muted">ไม่พบเมนู</div>';
  grid.querySelectorAll('.menu-tile').forEach((b) => (b.onclick = () => addToCart(Number(b.dataset.id))));
}

function addToCart(id) {
  const m = state.menu.find((x) => x.id === id);
  if (!m) return;
  const line = state.cart.find((l) => l.menu_item_id === id && !l.note);
  if (line) line.qty++;
  else state.cart.push({ menu_item_id: m.id, name: m.name, price: m.price, qty: 1, note: '' });
  drawMenu(); drawCart();
}

function drawCart() {
  const el = document.getElementById('cart');
  if (!el) return;
  const sub = cartSubtotal();
  const t = state.table;
  const bill = state.tableBill;
  const newLines = state.cart.length ? state.cart.map((l, i) => `
        <div class="cart-line">
          <div><div class="nm">${esc(l.name)}</div><div class="muted num" style="font-size:14px">${baht(l.price)} × ${l.qty} = <b>${baht(l.price * l.qty)}</b></div></div>
          <div class="stepper"><button data-dec="${i}" aria-label="ลด">−</button><span>${l.qty}</span><button data-inc="${i}" aria-label="เพิ่ม">+</button></div>
          <div class="nt">${l.note ? '📝 ' + esc(l.note) + ' · ' : ''}<button class="link" data-note="${i}">${l.note ? 'แก้หมายเหตุ' : '+ หมายเหตุ'}</button></div>
        </div>`).join('') : '';

  if (!state.posMode || (state.posMode === 'dine_in' && !t)) {
    // ---- ยังไม่ได้เลือกโหมด / ทานที่ร้านแต่ยังไม่เลือกโต๊ะ ----
    el.innerHTML = `<div class="cart-head"><h3>รายการสั่ง</h3></div>
      <div class="cart-items"><div class="cart-empty">${state.posMode ? '🪑 เลือกโต๊ะจากผังทางซ้าย' : 'เลือก <b>ทานที่ร้าน</b> หรือ <b>กลับบ้าน</b> ก่อน'}</div></div>`;
    syncPosBar();
    return;
  }
  if (t) {
    // ---- โหมดโต๊ะ: บิลค้าง + รายการใหม่ ----
    const sentQty = bill ? bill.items.reduce((s2, i) => s2 + i.qty, 0) : 0;
    el.innerHTML = `
      <div class="cart-head">
        <div class="row"><h3>🪑 ${esc(t.name)}</h3><span class="spacer"></span><button class="btn sm" id="leave-table">ออกจากโต๊ะ</button></div>
        <div class="muted" style="font-size:14px">${bill ? `บิล ${esc(bill.order_no.slice(-4))} · นั่ง ${fmtDuration(minutesSince(bill.opened_at))} · ${esc(bill.staff_name || '')}` : 'โต๊ะว่าง — เลือกเมนูแล้วกด "ส่งครัว" เพื่อเปิดโต๊ะ'}</div>
      </div>
      <div class="cart-items">
        ${bill ? `<div class="sent-head">สั่งแล้ว (${sentQty})</div>
          ${bill.items.map((i) => `<div class="sent-line"><span>${i.qty} × ${esc(i.name)}${i.note ? ` <span class="muted">(${esc(i.note)})</span>` : ''}</span>
            <span class="sent-right"><span class="num">${baht(i.line_total)}</span><button class="mini" data-reduce="${i.id}" title="ลด/ลบ ${esc(i.name)}" aria-label="ลด ${esc(i.name)}">−</button></span></div>`).join('')}` : ''}
        ${state.cart.length ? `<div class="sent-head new">รายการใหม่ — ยังไม่ส่งครัว</div>${newLines}` : (bill ? '' : '<div class="cart-empty">แตะเมนูทางซ้ายเพื่อเพิ่มรายการ</div>')}
      </div>
      <div class="cart-foot">
        ${state.cart.length ? `
          <div class="sum-row"><span class="muted">รายการใหม่ ${state.cart.reduce((s2, l) => s2 + l.qty, 0)} ที่</span><span class="num">+${baht(sub)}</span></div>
          <button class="btn primary lg block" id="send-kitchen">🔥 ส่งครัว</button>
          ${bill ? '<div class="muted" style="font-size:13px;text-align:center">ส่งครัวรายการใหม่ก่อน แล้วจึงเช็คบิลได้</div>' : ''}`
        : bill ? `
          <div class="sum-row"><span class="muted">รวม (${sentQty} รายการ)</span><span class="num">${baht(bill.subtotal)}</span></div>
          <div class="sum-row"><span class="muted">ส่วนลด</span><span><button class="link" id="btn-discount">${state.discount ? '−' + baht(Math.min(state.discount, bill.subtotal)) : 'เพิ่มส่วนลด'}</button></span></div>
          <div class="sum-row total"><span>ยอดชำระ</span><span class="num">${baht(tableTotal())}</span></div>
          <div class="row" style="gap:8px"><button class="btn" id="print-check" style="flex:1">🧾 ใบแจ้งยอด</button></div>
          <div class="pay-btns">
            <button class="btn ok lg" id="pay-cash">💵 เงินสด</button>
            <button class="btn primary lg" id="pay-qr">📱 สแกน QR</button>
          </div>`
        : '<div class="muted" style="text-align:center">ยังไม่มีรายการ</div>'}
      </div>`;
    el.querySelector('#leave-table').onclick = leaveTable;
    el.querySelectorAll('[data-reduce]').forEach((b) => (b.onclick = () => reduceModal(bill.items.find((i) => i.id === Number(b.dataset.reduce)))));
    el.querySelector('#send-kitchen')?.addEventListener('click', (e) => sendToKitchen(e.currentTarget));
    el.querySelector('#btn-discount')?.addEventListener('click', discountModal);
    el.querySelector('#print-check')?.addEventListener('click', () => printReceipt({ ...bill, discount: Math.min(state.discount, bill.subtotal), total: tableTotal(), payment_method: null, status: 'open' }));
    el.querySelector('#pay-cash')?.addEventListener('click', () => cashModal(tableTotal(), payTable));
    el.querySelector('#pay-qr')?.addEventListener('click', () => qrModal(null, tableTotal(), payTable));
  } else {
    // ---- กลับบ้าน: เลือกเมนูแล้วจ่ายเงินทันที ----
    el.innerHTML = `
      <div class="cart-head">
        <div class="row"><h3>🛍 กลับบ้าน</h3><span class="spacer"></span>${state.cart.length ? '<button class="btn sm danger" id="clear-cart">ล้าง</button>' : ''}</div>
      </div>
      <div class="cart-items">${newLines || '<div class="cart-empty">แตะเมนูทางซ้ายเพื่อเพิ่มรายการ</div>'}</div>
      <div class="cart-foot">
        <div class="sum-row"><span class="muted">รวม (${state.cart.reduce((s2, l) => s2 + l.qty, 0)} รายการ)</span><span class="num">${baht(sub)}</span></div>
        <div class="sum-row"><span class="muted">ส่วนลด</span><span><button class="link" id="btn-discount">${state.discount ? '−' + baht(Math.min(state.discount, sub)) : 'เพิ่มส่วนลด'}</button></span></div>
        <div class="sum-row total"><span>ยอดชำระ</span><span class="num">${baht(cartTotal())}</span></div>
        <div class="pay-btns">
          <button class="btn ok lg" id="pay-cash" ${state.cart.length ? '' : 'disabled'}>💵 เงินสด</button>
          <button class="btn primary lg" id="pay-qr" ${state.cart.length ? '' : 'disabled'}>📱 สแกน QR</button>
        </div>
      </div>`;
    el.querySelector('#clear-cart')?.addEventListener('click', async () => { if (await confirmBox('ล้างรายการทั้งหมด?', 'ล้าง')) resetCart(); });
    el.querySelector('#btn-discount').onclick = discountModal;
    el.querySelector('#pay-cash').onclick = () => cashModal();
    el.querySelector('#pay-qr').onclick = () => qrModal();
  }
  el.querySelectorAll('[data-inc]').forEach((b) => (b.onclick = () => { state.cart[b.dataset.inc].qty++; drawCart(); drawMenu(); }));
  el.querySelectorAll('[data-dec]').forEach((b) => (b.onclick = () => {
    const l = state.cart[b.dataset.dec];
    if (--l.qty <= 0) state.cart.splice(b.dataset.dec, 1);
    drawCart(); drawMenu();
  }));
  el.querySelectorAll('[data-note]').forEach((b) => (b.onclick = () => noteModal(Number(b.dataset.note))));
  syncPosBar();
}

function resetCart() {
  state.cart = []; state.discount = 0; state.tableNo = '';
  drawCart(); drawMenu();
}

function noteModal(i) {
  const l = state.cart[i];
  openModal(`<h3>หมายเหตุ: ${esc(l.name)}</h3>
    <form class="form-grid"><input class="input" name="note" maxlength="200" placeholder="เช่น ไม่เผ็ด, ไม่ใส่ผัก" value="${esc(l.note)}">
    <div class="row"><span class="spacer"></span><button type="button" class="btn" data-close>ยกเลิก</button><button class="btn primary">บันทึก</button></div></form>`,
  { onMount: (m) => (m.querySelector('form').onsubmit = (e) => {
    e.preventDefault(); l.note = e.target.note.value.trim(); closeModal(); drawCart();
  }) });
}

function discountModal() {
  openModal(`<h3>ส่วนลด (บาท)</h3>
    <form class="form-grid"><input class="input" name="d" type="number" min="0" step="0.01" inputmode="decimal" value="${state.discount || ''}">
    <div class="row"><button type="button" class="btn" id="d-clear">ไม่มีส่วนลด</button><span class="spacer"></span><button type="button" class="btn" data-close>ยกเลิก</button><button class="btn primary">ตกลง</button></div></form>`,
  { onMount: (m) => {
    m.querySelector('#d-clear').onclick = () => { state.discount = 0; closeModal(); drawCart(); };
    m.querySelector('form').onsubmit = (e) => { e.preventDefault(); state.discount = Math.max(0, round2(e.target.d.value || 0)); closeModal(); drawCart(); };
  } });
}

function orderPayload(extra) {
  return {
    items: state.cart.map((l) => ({ menu_item_id: l.menu_item_id, qty: l.qty, note: l.note })),
    order_type: state.orderType,
    table_no: state.tableNo,
    discount: state.discount,
    ...extra,
  };
}

// รหัสคำขอผูกกับรายการในบิล: ส่งซ้ำ/ลองใหม่ด้วยรายการเดิม จะได้บิลเดิมจากเซิร์ฟเวอร์ ไม่เกิดบิลซ้ำ
// ถ้าแก้รายการ (เพิ่ม/ลด/ส่วนลด/โต๊ะ) จะได้รหัสใหม่
let checkout = null;
function checkoutRequestId(payload) {
  const key = JSON.stringify([payload.items, payload.order_type, payload.table_no, payload.discount]);
  if (!checkout || checkout.key !== key) checkout = { key, id: newRequestId() };
  return checkout.id;
}

async function submitOrder(extra, btn) {
  btn.disabled = true;
  const label = btn.textContent;
  const payload = orderPayload(extra);
  payload.request_id = checkoutRequestId(payload);
  for (let attempt = 0; ; attempt++) {
    try {
      const order = await api('/orders', { body: payload, timeout: 45000 });
      checkout = null;
      backToStart({ ask: false });
      receiptModal(order);
      return;
    } catch (e) {
      if (e.retryable && attempt < 2) {
        btn.textContent = 'เน็ตสะดุด กำลังลองใหม่...';
        await sleep(1500);
        continue;
      }
      btn.textContent = label;
      btn.disabled = false;
      fail(e.retryable ? new Error('บันทึกบิลไม่สำเร็จเพราะเน็ตมีปัญหา — กดยืนยันอีกครั้งได้ จะไม่เกิดบิลซ้ำ') : e);
      return;
    }
  }
}

function cashModal(total = cartTotal(), pay = submitOrder) {
  const quick = [...new Set([total, ...[20, 50, 100, 500, 1000].map((n) => Math.ceil(total / n) * n)])].filter((v) => v >= total).sort((a, b) => a - b).slice(0, 4);
  openModal(`<h3>ชำระด้วยเงินสด</h3>
    <div class="big-total num">${baht(total)}</div>
    <label class="field">รับเงินมา<input class="input num" id="cash-in" type="number" min="0" step="0.01" inputmode="decimal" style="font-size:22px;text-align:right"></label>
    <div class="quick-cash">${quick.map((v) => `<button class="btn" data-q="${v}">${v === total ? 'พอดี' : v.toLocaleString('th-TH')}</button>`).join('')}</div>
    <div class="change-box short" id="change">ทอน —</div>
    <div class="row"><button class="btn" data-close>ยกเลิก</button><span class="spacer"></span><button class="btn ok lg" id="cash-ok" disabled>ยืนยันรับเงิน</button></div>`,
  { onMount: (m) => {
    const input = m.querySelector('#cash-in');
    const okBtn = m.querySelector('#cash-ok');
    const update = () => {
      const v = round2(input.value || 0);
      const ch = m.querySelector('#change');
      if (input.value !== '' && v >= total) { ch.className = 'change-box'; ch.textContent = 'เงินทอน ' + baht(v - total); okBtn.disabled = false; }
      else { ch.className = 'change-box short'; ch.textContent = input.value === '' ? 'ใส่จำนวนเงินที่รับ' : 'ยังขาดอีก ' + baht(total - v); okBtn.disabled = true; }
    };
    input.oninput = update;
    m.querySelectorAll('[data-q]').forEach((b) => (b.onclick = () => { input.value = b.dataset.q; update(); }));
    input.onkeydown = (e) => { if (e.key === 'Enter' && !okBtn.disabled) okBtn.click(); };
    okBtn.onclick = () => pay({ payment_method: 'cash', cash_received: round2(input.value) }, okBtn);
    update();
  } });
}

async function qrModal(accountId, total = cartTotal(), pay = submitOrder) {
  if (!state.accounts.length) return toast('ยังไม่มีบัญชีรับเงิน QR — ให้ Admin เพิ่มที่เมนู "บัญชี QR"', true);
  const acc = state.accounts.find((a) => a.id === accountId) || state.accounts[0];
  openModal(`<h3>ชำระด้วย QR</h3>
    <div class="big-total num">${baht(total)}</div>
    ${state.accounts.length > 1 ? `<div class="acc-pick">${state.accounts.map((a) => `<button class="btn sm ${a.id === acc.id ? 'primary' : ''}" data-acc="${a.id}">${esc(a.name)}</button>`).join('')}</div>` : ''}
    <div class="qr-box" id="qr-box"><div class="muted">กำลังสร้าง QR...</div></div>
    <div class="row"><button class="btn" data-close>ยกเลิก</button><span class="spacer"></span><button class="btn ok lg" id="qr-ok" disabled>ได้รับเงินแล้ว</button></div>`,
  { onMount: async (m) => {
    m.querySelectorAll('[data-acc]').forEach((b) => (b.onclick = () => qrModal(Number(b.dataset.acc), total, pay)));
    const okBtn = m.querySelector('#qr-ok');
    okBtn.onclick = () => pay({ payment_method: 'qr', payment_account_id: acc.id }, okBtn);
    try {
      const qr = await api('/payment-qr', { body: { account_id: acc.id, amount: total } });
      const box = m.querySelector('#qr-box');
      if (!box) return;
      box.innerHTML = `<img src="${esc(qr.image)}" alt="QR ชำระเงิน">
        <div><b>${esc(acc.name)}</b>${acc.account_name ? ' · ' + esc(acc.account_name) : ''}</div>
        <div class="muted" style="font-size:14px">${qr.dynamic ? 'PromptPay — ยอดเงินถูกใส่ใน QR แล้ว' : 'QR แบบคงที่ — ลูกค้าต้องกรอกยอด ' + baht(total) + ' เอง'}</div>
        <div class="muted" style="font-size:13px">ตรวจสอบสลิป/แจ้งเตือนเงินเข้าก่อนกดยืนยัน</div>`;
      okBtn.disabled = false;
    } catch (e) { fail(e); }
  } });
}

function receiptHTML(o) {
  return `<div class="receipt">
    <div class="c"><b style="font-size:16px">${o.status === 'open' ? 'ใบแจ้งยอด (ยังไม่ชำระ)' : 'ใบเสร็จรับเงิน'}</b></div>
    <div class="c">เลขที่ ${esc(o.order_no)}</div>
    <div class="c">${esc(o.created_at)}</div>
    <div class="c">${ORDER_TYPE[o.order_type]}${o.table_no ? ' · ' + esc(tableLabel(o.table_no)) : ''}</div>
    ${o.status === 'void' ? '<div class="c" style="color:#c00"><b>*** ยกเลิกบิล ***</b></div>' : ''}
    <hr>
    ${o.items.map((i) => `<div class="ln"><span>${i.qty} × ${esc(i.name)}</span><span>${baht(i.line_total)}</span></div>${i.note ? `<div style="font-size:12px;padding-left:12px">- ${esc(i.note)}</div>` : ''}`).join('')}
    <hr>
    <div class="ln"><span>รวม</span><span>${baht(o.subtotal)}</span></div>
    ${o.discount ? `<div class="ln"><span>ส่วนลด</span><span>-${baht(o.discount)}</span></div>` : ''}
    <div class="ln"><b>ยอดสุทธิ</b><b>${baht(o.total)}</b></div>
    ${o.payment_method ? `<div class="ln"><span>ชำระโดย</span><span>${PAY[o.payment_method]}${o.payment_account_name ? ' (' + esc(o.payment_account_name) + ')' : ''}</span></div>` : ''}
    ${o.payment_method === 'cash' ? `<div class="ln"><span>รับเงิน</span><span>${baht(o.cash_received)}</span></div><div class="ln"><span>เงินทอน</span><span>${baht(o.change_amount)}</span></div>` : ''}
    <hr><div class="c">พนักงาน: ${esc(o.staff_name || '-')}</div><div class="c">ขอบคุณที่ใช้บริการ</div>
  </div>`;
}

/** ใบเสร็จสำหรับเครื่องพิมพ์ความร้อน (พิมพ์ตรง) — เนื้อหาเดียวกับ receiptHTML */
function receiptDoc(o) {
  const d = [
    { t: 'text', text: o.status === 'open' ? 'ใบแจ้งยอด (ยังไม่ชำระ)' : 'ใบเสร็จรับเงิน', size: 'lg', bold: true, align: 'center' },
    { t: 'text', text: `เลขที่ ${o.order_no}`, size: 'sm', align: 'center' },
    { t: 'text', text: o.created_at, size: 'sm', align: 'center' },
    { t: 'text', text: `${ORDER_TYPE[o.order_type]}${o.table_no ? ' · ' + tableLabel(o.table_no) : ''}`, size: 'sm', align: 'center' },
  ];
  if (o.status === 'void') d.push({ t: 'text', text: '*** ยกเลิกบิล ***', bold: true, align: 'center' });
  d.push({ t: 'line' });
  for (const i of o.items) {
    d.push({ t: 'row', left: `${i.qty} × ${i.name}`, right: baht(i.line_total), size: 'sm' });
    if (i.note) d.push({ t: 'text', text: `   - ${i.note}`, size: 'sm' });
  }
  d.push({ t: 'line' }, { t: 'row', left: 'รวม', right: baht(o.subtotal), size: 'sm' });
  if (o.discount) d.push({ t: 'row', left: 'ส่วนลด', right: '-' + baht(o.discount), size: 'sm' });
  d.push({ t: 'row', left: 'ยอดสุทธิ', right: baht(o.total), size: 'lg', bold: true });
  if (o.payment_method) d.push({ t: 'row', left: 'ชำระโดย', right: PAY[o.payment_method], size: 'sm' });
  if (o.payment_account_name) d.push({ t: 'text', text: o.payment_account_name, size: 'sm', align: 'right' });
  if (o.payment_method === 'cash') {
    d.push({ t: 'row', left: 'รับเงิน', right: baht(o.cash_received), size: 'sm' }, { t: 'row', left: 'เงินทอน', right: baht(o.change_amount), size: 'sm' });
  }
  d.push({ t: 'line' }, { t: 'text', text: `พนักงาน: ${o.staff_name || '-'}`, size: 'sm', align: 'center' },
    { t: 'text', text: 'ขอบคุณที่ใช้บริการ', size: 'sm', align: 'center' });
  return d;
}

/**
 * จุดสั่งพิมพ์เดียวของระบบ
 * - เครื่องนี้ตั้งพิมพ์ตรง (Bluetooth/USB): ส่ง docs ไปเครื่องพิมพ์ความร้อนทันที ไม่มีหน้าต่างถาม
 * - ไม่ได้ตั้ง: เปิดหน้าต่างพิมพ์ของเบราว์เซอร์ด้วย html เหมือนเดิม
 * คืน true ถ้าส่งพิมพ์สำเร็จ
 */
async function outputPrint({ html, docs }) {
  if (!directMode()) {
    document.getElementById('print-area').innerHTML = html;
    window.print();
    return true;
  }
  if (!directReady()) await autoReconnect();
  if (!directReady()) {
    toast('เครื่องพิมพ์ยังไม่เชื่อมต่อ — กด 🖨 ที่แถบด้านบนเพื่อเชื่อมต่อ', true);
    return false;
  }
  try {
    await printDocs(docs);
    return true;
  } catch (e) {
    fail(new Error(`พิมพ์ไม่สำเร็จ: ${e.message}`));
    return false;
  }
}

function printReceipt(o) {
  return outputPrint({ html: receiptHTML(o), docs: [receiptDoc(o)] });
}

// ---------- ใบสั่งอาหารแยกตามครัว ----------
const NO_KITCHEN = 'ไม่ระบุครัว';
const STATION_ONLINE_MS = 60_000; // เครื่องประจำครัวรายงานตัวทุก 15 วินาที: เกิน 1 นาทีถือว่าออฟไลน์

/** จัดกลุ่มรายการในบิลตามครัว (ใช้ครัว ณ ตอนขายที่บันทึกไว้ในบิล) */
function kitchenGroups(o) {
  const groups = new Map();
  for (const it of o.items) {
    const key = it.kitchen_name || NO_KITCHEN;
    if (!groups.has(key)) groups.set(key, { kitchen: key, kitchen_id: it.kitchen_id ?? null, items: [] });
    groups.get(key).items.push(it);
  }
  return [...groups.values()]
    .sort((a, b) => (a.kitchen === NO_KITCHEN) - (b.kitchen === NO_KITCHEN) || a.kitchen.localeCompare(b.kitchen, 'th'))
    .map((g) => ({ ...g, qty: g.items.reduce((s, i) => s + i.qty, 0) }));
}

/** ใบสั่งอาหาร 1 ครัว — kind 'void' = ใบแจ้งยกเลิก */
function kitchenTicketHTML(o, g, { index, count, kind = 'order' } = {}) {
  const isVoid = kind === 'void' || (kind === 'order' && o.status === 'void');
  return `<div class="ticket ${kind === 'void' ? 't-cancel' : ''}">
    <div class="t-kitchen">${esc(g.kitchen)}</div>
    ${kind === 'void' ? '<div class="t-void big">✕ ยกเลิก ✕</div>' : ''}
    <div class="t-type">${o.order_type === 'takeaway' ? '🛍 กลับบ้าน' : '🍽 ทานที่ร้าน'}${o.table_no ? ' · ' + esc(tableLabel(o.table_no)) : ''}</div>
    <div class="t-meta"><span>บิล ${esc(o.order_no.slice(-4))}</span><span>${esc(o.created_at.slice(11, 16))}</span>${count ? `<span>ใบ ${index + 1}/${count}</span>` : ''}</div>
    ${isVoid && kind !== 'void' ? '<div class="t-void">*** ยกเลิกบิล ***</div>' : ''}
    <hr>
    ${g.items.map((i) => `<div class="t-line"><span class="t-qty">${i.qty}</span><span class="t-name">${esc(i.name)}${i.note ? `<span class="t-note">» ${esc(i.note)}</span>` : ''}</span></div>`).join('')}
    <hr>
    <div class="t-foot">รวม ${g.qty} ที่ · ${esc(o.staff_name || '')}</div>
  </div>`;
}

/** ใบสั่งอาหาร 1 ครัว สำหรับเครื่องพิมพ์ความร้อน (ตัวใหญ่ ไม่มีราคา) */
function kitchenDoc(o, g, { index, count, kind = 'order' } = {}) {
  const d = [{ t: 'box', text: g.kitchen, size: 'xl' }];
  if (kind === 'void') d.push({ t: 'text', text: '✕ ยกเลิก ✕', size: 'xl', bold: true, align: 'center' });
  d.push({ t: 'text', text: `${o.order_type === 'takeaway' ? 'กลับบ้าน' : 'ทานที่ร้าน'}${o.table_no ? ' · ' + tableLabel(o.table_no) : ''}`, size: 'lg', bold: true, align: 'center' },
    { t: 'row', left: `บิล ${o.order_no.slice(-4)} · ${o.created_at.slice(11, 16)}`, right: count ? `ใบ ${index + 1}/${count}` : '', size: 'sm' });
  if (kind === 'order' && o.status === 'void') d.push({ t: 'text', text: '*** ยกเลิกบิล ***', bold: true, align: 'center' });
  d.push({ t: 'line' });
  for (const i of g.items) d.push({ t: 'item', qty: i.qty, name: i.name, note: i.note });
  d.push({ t: 'line' }, { t: 'text', text: `รวม ${g.qty} ที่ · ${o.staff_name || ''}`, size: 'sm', align: 'center' });
  return d;
}

/** พิมพ์ใบสั่งที่เครื่องนี้ — only: ชื่อครัวที่ต้องการ (ไม่ใส่ = ทุกครัว) */
function printKitchenTickets(o, only) {
  const groups = kitchenGroups(o);
  const pick = only ? groups.filter((g) => only.includes(g.kitchen)) : groups;
  if (!pick.length) return Promise.resolve(false);
  const opts = (g) => ({ index: groups.indexOf(g), count: groups.length });
  return outputPrint({
    html: pick.map((g) => kitchenTicketHTML(o, g, opts(g))).join(''),
    docs: pick.map((g) => kitchenDoc(o, g, opts(g))),
  });
}

/** รายการในใบงานครัว: เฉพาะครัวนั้น และเฉพาะรอบที่สั่ง (บิลโต๊ะสั่งเพิ่มได้หลายรอบ) */
const ticketItems = (t, o) => (Array.isArray(t.lines) && t.lines.length ? t.lines
  : (o?.items || []).filter((i) => i.kitchen_id === t.kitchen_id && (!t.batch_id || i.batch_id === t.batch_id)));

/** ใบงานที่เครื่องครัวรับมา (จาก claim) → { html, docs } สำหรับ outputPrint */
function claimedTicketsPrint(tickets) {
  const parts = tickets.map((t) => {
    const o = t.order;
    const items = ticketItems(t, o);
    const g = { kitchen: t.kitchen_name, items, qty: items.reduce((s, i) => s + i.qty, 0) };
    return { html: kitchenTicketHTML(o, g, { kind: t.kind }), doc: kitchenDoc(o, g, { kind: t.kind }) };
  });
  return { html: parts.map((x) => x.html).join(''), docs: parts.map((x) => x.doc) };
}

// ตั้งค่าเฉพาะเครื่อง: พิมพ์ใบสั่งครัวอัตโนมัติหลังคิดเงิน (ค่าเริ่มต้น: เปิด)
const AUTO_KEY = 'pos.autoKitchenPrint';
const autoKitchenPrint = {
  get() { try { return localStorage.getItem(AUTO_KEY) !== '0'; } catch { return true; } },
  set(on) { try { localStorage.setItem(AUTO_KEY, on ? '1' : '0'); } catch { /* ไม่มี storage: ใช้ค่าเริ่มต้น */ } },
};

function receiptModal(o, { fresh = true, kitchenAlreadySent = false } = {}) {
  const groups = kitchenGroups(o);
  // สถานะแต่ละครัว: cashier = พิมพ์ที่เครื่องนี้, station = ส่งไปเครื่องประจำครัว
  const status = Object.fromEntries(groups.map((g) => [g.kitchen, { mode: 'cashier' }]));
  let pollTimer = null;
  const started = Date.now();

  const rowHTML = (g) => {
    const st = status[g.kitchen];
    let badge = '<span class="kbadge">พิมพ์ที่เครื่องนี้</span>';
    if (st.mode === 'station') {
      badge = st.printed ? '<span class="kbadge ok">✓ เครื่องครัวพิมพ์แล้ว</span>'
        : st.offline ? '<span class="kbadge warn">⚠ เครื่องครัวออฟไลน์</span>'
        : Date.now() - started > 15000 ? '<span class="kbadge warn">⚠ เครื่องครัวยังไม่รับ</span>'
        : '<span class="kbadge wait">⏳ ส่งไปเครื่องครัว…</span>';
    }
    const needFallback = st.mode === 'station' && !st.printed && (st.offline || Date.now() - started > 15000);
    return `<div class="krow"><b>${esc(g.kitchen)}</b><span class="muted">· ${g.qty}</span><span class="spacer"></span>${badge}
      <button class="btn sm ${needFallback ? 'primary' : ''}" data-kprint="${esc(g.kitchen)}">${needFallback ? '🖨 พิมพ์ที่นี่แทน' : '🖨'}</button></div>`;
  };

  openModal(`${fresh ? `<h3 style="color:var(--ok)">✓ ชำระเงินสำเร็จ</h3>` : `<h3>บิล ${esc(o.order_no)}</h3>`}
    ${fresh && o.payment_method === 'cash' ? `<div class="change-box">เงินทอน ${baht(o.change_amount)}</div>` : ''}
    <div class="kitchen-box">
      <div class="row"><b>ใบสั่งอาหาร (${groups.length} ครัว)</b><span class="spacer"></span>
        <button class="btn" id="k-print-all" title="พิมพ์ทุกครัวที่เครื่องนี้">🖨 พิมพ์ทั้งหมดที่นี่</button></div>
      <div id="k-rows">${groups.map(rowHTML).join('')}</div>
      <label class="row muted" style="font-size:14px"><input type="checkbox" id="k-auto" ${autoKitchenPrint.get() ? 'checked' : ''}> พิมพ์ใบสั่งครัวอัตโนมัติหลังคิดเงิน (เครื่องนี้)</label>
    </div>
    <details><summary class="muted">ดูใบเสร็จ</summary>${receiptHTML(o)}</details>
    <div class="row"><button class="btn" id="r-print">🖨 พิมพ์ใบเสร็จ</button><span class="spacer"></span><button class="btn primary" data-close>${fresh ? 'บิลถัดไป' : 'ปิด'}</button></div>`,
  {
    onClose: () => clearTimeout(pollTimer),
    onMount: async (m) => {
      const draw = () => {
        const box = m.querySelector('#k-rows');
        if (!box) return;
        box.innerHTML = groups.map(rowHTML).join('');
        box.querySelectorAll('[data-kprint]').forEach((b) => (b.onclick = () => printOne(b.dataset.kprint)));
      };
      // พิมพ์ครัวเดียวที่เครื่องนี้: ถ้าเป็นครัวที่มีเครื่องประจำครัวและยังไม่พิมพ์ "รับงาน" ก่อน กันพิมพ์ซ้ำสองที่
      const printOne = async (kitchen) => {
        const g = groups.find((x) => x.kitchen === kitchen);
        const st = status[kitchen];
        if (st.mode === 'station' && !st.printed && g.kitchen_id) {
          try {
            const claimed = await api(`/kitchens/${g.kitchen_id}/claim`, { body: { order_id: o.id } });
            st.printed = true;
            if (!claimed.length) { toast('เครื่องครัวพิมพ์ใบนี้ไปแล้ว — พิมพ์ซ้ำที่นี่'); }
            draw();
          } catch (e) { fail(e); }
        }
        printKitchenTickets(o, [kitchen]);
      };
      m.querySelector('#r-print').onclick = () => printReceipt(o);
      m.querySelector('#k-print-all').onclick = () => printKitchenTickets(o);
      m.querySelector('#k-auto').onchange = (e) => autoKitchenPrint.set(e.target.checked);
      draw();

      // ดูว่าครัวไหนส่งไปเครื่องประจำครัว (มีใบงานในคิว) แล้วติดตามสถานะ
      try {
        const [tickets, kitchens] = await Promise.all([api(`/orders/${o.id}/tickets`), api('/kitchens')]);
        const seen = Object.fromEntries(kitchens.map((k) => [k.id, k.station_seen_at ? Date.parse(k.station_seen_at) : 0]));
        for (const t of tickets.filter((x) => x.kind === 'order')) {
          const g = groups.find((x) => x.kitchen_id === t.kitchen_id);
          if (!g) continue;
          status[g.kitchen] = { mode: 'station', printed: t.status === 'printed', offline: Date.now() - (seen[t.kitchen_id] || 0) > STATION_ONLINE_MS };
        }
      } catch { /* ดูสถานะไม่ได้: ถือว่าพิมพ์ที่เครื่องนี้ทั้งหมด */ }
      draw();

      // พิมพ์อัตโนมัติเฉพาะครัวที่พิมพ์ที่เครื่องคิดเงิน (บิลโต๊ะส่งครัวไปแล้วทีละรอบ ไม่พิมพ์ซ้ำ)
      const local = groups.filter((g) => status[g.kitchen].mode === 'cashier').map((g) => g.kitchen);
      if (fresh && !kitchenAlreadySent && autoKitchenPrint.get() && local.length) setTimeout(() => printKitchenTickets(o, local), 300);
      if (kitchenAlreadySent) return draw();

      const poll = async () => {
        if (!m.isConnected) return;
        const waiting = groups.filter((g) => status[g.kitchen].mode === 'station' && !status[g.kitchen].printed);
        if (!waiting.length || Date.now() - started > 120000) return draw();
        try {
          const tickets = await api(`/orders/${o.id}/tickets`);
          for (const t of tickets) {
            const g = groups.find((x) => x.kitchen_id === t.kitchen_id);
            if (g && t.kind === 'order' && t.status === 'printed') status[g.kitchen].printed = true;
          }
        } catch { /* ลองใหม่รอบหน้า */ }
        draw();
        pollTimer = setTimeout(poll, 2000);
      };
      if (groups.some((g) => status[g.kitchen].mode === 'station')) pollTimer = setTimeout(poll, 1500);
    },
  });
}

// ---------- จอครัว / เครื่องพิมพ์ประจำครัว ----------
const STATION_KEY = 'pos.stationKitchen';
const stationPref = {
  get() { try { return Number(localStorage.getItem(STATION_KEY)) || null; } catch { return null; } },
  set(id) { try { id ? localStorage.setItem(STATION_KEY, String(id)) : localStorage.removeItem(STATION_KEY); } catch { /* ignore */ } },
};

function beep() {
  try {
    const ctx = beep.ctx || (beep.ctx = new (window.AudioContext || window.webkitAudioContext)());
    [0, 0.25].forEach((t) => {
      const osc = ctx.createOscillator(); const gain = ctx.createGain();
      osc.frequency.value = 880; gain.gain.value = 0.25;
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + t); osc.stop(ctx.currentTime + t + 0.15);
    });
  } catch { /* ไม่มีเสียงก็ยังพิมพ์ได้ */ }
}

async function renderStation(view) {
  let kitchens = [];
  try { kitchens = await api('/kitchens'); } catch (e) { fail(e); }
  const isAdmin = state.user.role === 'admin';
  const chosen = kitchens.find((k) => k.id === stationPref.get());

  // ---- เลือกครัว ----
  if (!chosen || chosen.print_mode !== 'station' || !view.dataset.started) {
    view.innerHTML = `<div class="page">
      <div class="page-head"><h2>จอครัว / เครื่องพิมพ์ประจำครัว</h2></div>
      <div class="card form-grid">
        <div class="muted">ตั้งเครื่องนี้ (iPad / แท็บเล็ต / คอม ที่ต่อเครื่องพิมพ์ของครัว) ให้รับและพิมพ์ใบสั่งอาหารของครัวที่เลือกอัตโนมัติ — เปิดหน้านี้ค้างไว้</div>
        ${kitchens.length ? `<div class="station-pick">${kitchens.map((k) => `<button class="station-card ${k.id === chosen?.id ? 'active' : ''}" data-k="${k.id}">
            <b>${esc(k.name)}</b><span class="muted">${k.print_mode === 'station' ? 'เครื่องประจำครัว' : 'พิมพ์ที่เครื่องคิดเงิน'}</span></button>`).join('')}</div>`
          : '<div class="muted">ยังไม่มีครัว — ให้ Admin เพิ่มที่ จัดการเมนู → จัดการครัว</div>'}
        <div id="st-note"></div>
        <div class="row"><span class="spacer"></span><button class="btn primary lg" id="st-start" ${chosen ? '' : 'disabled'}>▶ เริ่มรับออเดอร์</button></div>
      </div></div>`;
    let pick = chosen;
    const note = () => {
      const n = view.querySelector('#st-note');
      if (pick && pick.print_mode !== 'station') {
        n.innerHTML = `<div class="kbadge warn" style="display:block;padding:10px">"${esc(pick.name)}" ตั้งให้พิมพ์ที่เครื่องคิดเงินอยู่
          ${isAdmin ? ' — <button class="btn sm" id="st-switch">เปลี่ยนเป็นเครื่องประจำครัว</button>' : ' — ให้ Admin เปลี่ยนเป็น "เครื่องประจำครัว" ก่อน'}</div>`;
        n.querySelector('#st-switch')?.addEventListener('click', async () => {
          try { await api(`/kitchens/${pick.id}`, { method: 'PUT', body: { print_mode: 'station' } }); pick.print_mode = 'station'; toast(`${pick.name}: ใช้เครื่องประจำครัวแล้ว`); note(); }
          catch (e) { fail(e); }
        });
      } else n.innerHTML = '';
      view.querySelector('#st-start').disabled = !pick || pick.print_mode !== 'station';
    };
    view.querySelectorAll('[data-k]').forEach((b) => (b.onclick = () => {
      pick = kitchens.find((k) => k.id === Number(b.dataset.k));
      view.querySelectorAll('[data-k]').forEach((x) => x.classList.toggle('active', x === b));
      note();
    }));
    note();
    view.querySelector('#st-start').onclick = () => {
      stationPref.set(pick.id);
      beep(); // กดปุ่มครั้งแรกเพื่อให้ iPad อนุญาตเล่นเสียง
      view.dataset.started = '1';
      renderStation(view);
    };
    return;
  }

  // ---- กำลังทำงาน ----
  const k = chosen;
  view.innerHTML = `<div class="page station">
    <div class="page-head">
      <h2>🍳 ${esc(k.name)}</h2>
      <span class="kbadge" id="st-live">กำลังเชื่อมต่อ…</span>
      <span class="spacer"></span>
      <button class="btn" id="st-test">🖨 ทดสอบพิมพ์</button>
      <button class="btn" id="st-change">เปลี่ยนครัว</button>
    </div>
    <div class="muted" style="margin:-6px 0 12px;font-size:14px" id="st-info">ใบสั่งใหม่จะพิมพ์อัตโนมัติ · เปิดหน้านี้ค้างไว้</div>
    <div class="card table-wrap" id="st-list"><div class="muted">กำลังโหลด...</div></div>
  </div>`;

  let stopped = false;
  let timer = null;
  let busy = false;
  let wakeLock = null;
  const liveEl = view.querySelector('#st-live');
  const setLive = (s) => {
    liveEl.className = 'kbadge ' + (s === 'live' ? 'ok' : 'warn');
    liveEl.textContent = s === 'live' ? '● ออนไลน์' : '● เชื่อมต่อใหม่… (ยังตรวจทุก 15 วินาที)';
  };

  const drawList = async () => {
    try {
      const rows = await api(`/kitchens/${k.id}/tickets`);
      const list = view.querySelector('#st-list');
      if (!list) return;
      list.innerHTML = rows.length ? `<table><thead><tr><th>เวลา</th><th>บิล</th><th>ประเภท</th><th>รายการ</th><th>สถานะ</th><th></th></tr></thead><tbody>
        ${rows.map((t) => {
          const items = ticketItems(t, t.order);
          return `<tr class="${t.kind === 'void' ? 'void-row' : ''}">
            <td>${new Date(t.created_at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' })}</td>
            <td>${esc(t.order?.order_no.slice(-4) || '')}</td>
            <td>${t.kind === 'void' ? '<b>✕ ยกเลิก</b>' : (t.order?.order_type === 'takeaway' ? 'กลับบ้าน' : 'ทานที่ร้าน')}${t.order?.table_no ? ' · ' + esc(tableLabel(t.order.table_no)) : ''}</td>
            <td>${items.map((i) => `${i.qty}× ${esc(i.name)}${i.note ? ` <span class="muted">(${esc(i.note)})</span>` : ''}`).join('<br>')}</td>
            <td>${t.status === 'printed' ? `<span class="kbadge ok">พิมพ์แล้ว</span><div class="muted" style="font-size:12px">${esc(t.printed_by || '')}</div>` : '<span class="kbadge wait">รอพิมพ์</span>'}</td>
            <td><button class="btn sm" data-reprint="${t.id}">🖨 ซ้ำ</button></td></tr>`;
        }).join('')}</tbody></table>` : '<div class="muted">ยังไม่มีใบสั่งวันนี้</div>';
      list.querySelectorAll('[data-reprint]').forEach((b) => (b.onclick = () => {
        const t = rows.find((x) => x.id === Number(b.dataset.reprint));
        outputPrint(claimedTicketsPrint([t]));
      }));
    } catch { /* แสดงรายการไม่ได้ชั่วคราว */ }
  };

  // รับงานที่รอพิมพ์ทั้งหมดของครัว แล้วพิมพ์รวดเดียว (1 ใบต่อบิล ขึ้นหน้าใหม่ทุกใบ)
  const claim = async () => {
    if (stopped || busy) return;
    // พิมพ์ตรงแต่เครื่องพิมพ์ยังไม่เชื่อมต่อ: ห้ามรับงาน (รับแล้วถือว่าพิมพ์แล้ว ใบจะหาย)
    if (directMode() && !directReady() && !(await autoReconnect())) {
      view.querySelector('#st-info').textContent = '⚠ เครื่องพิมพ์ยังไม่เชื่อมต่อ — ยังไม่รับใบสั่ง กด 🖨 ด้านบนเพื่อเชื่อมต่อ';
      return;
    }
    busy = true;
    try {
      const tickets = await api(`/kitchens/${k.id}/claim`, { method: 'POST', body: {} });
      view.querySelector('#st-info').textContent = `ตรวจล่าสุด ${new Date().toLocaleTimeString('th-TH')} · ใบสั่งใหม่จะพิมพ์อัตโนมัติ`;
      if (tickets.length) {
        beep();
        const ok = await outputPrint(claimedTicketsPrint(tickets));
        if (!ok) toast(`พิมพ์ใบสั่ง ${tickets.length} ใบไม่สำเร็จ — กด "🖨 ซ้ำ" ในรายการ`, true);
        drawList();
      }
    } catch (e) {
      view.querySelector('#st-info').textContent = `⚠ เชื่อมต่อไม่ได้ (${e.message}) — จะลองใหม่อัตโนมัติ`;
    } finally {
      busy = false;
    }
  };

  const loop = async () => {
    await claim();
    if (!stopped) timer = setTimeout(loop, 15000);
  };

  // realtime: มีใบงานใหม่ → รับทันที (ถ้า realtime หลุด ยังมีรอบตรวจทุก 15 วินาที)
  const unwatch = watchKitchenTickets(k.id, () => claim(), setLive);

  // กันหน้าจอดับ (ถ้าเบราว์เซอร์รองรับ)
  const lock = async () => { try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* ไม่รองรับ */ } };
  const onVisible = () => { if (document.visibilityState === 'visible') { lock(); claim(); } };
  document.addEventListener('visibilitychange', onVisible);
  lock();

  onLeaveView(() => {
    stopped = true;
    clearTimeout(timer);
    unwatch();
    document.removeEventListener('visibilitychange', onVisible);
    wakeLock?.release?.().catch(() => {});
    delete view.dataset.started;
  });

  view.querySelector('#st-change').onclick = () => { stationPref.set(null); render(); };
  view.querySelector('#st-test').onclick = () => {
    const o = { order_type: 'dine_in', table_no: 'ทดสอบ', order_no: '0000', created_at: '0000-00-00 ' + new Date().toTimeString().slice(0, 5), staff_name: 'ทดสอบเครื่องพิมพ์' };
    const g = { kitchen: k.name, items: [{ qty: 1, name: 'ทดสอบการพิมพ์', note: 'ถ้าเห็นใบนี้ เครื่องพิมพ์พร้อมแล้ว' }], qty: 1 };
    outputPrint({ html: kitchenTicketHTML(o, g), docs: [kitchenDoc(o, g)] });
  };

  drawList();
  loop();
}

// ---------- orders today ----------
async function renderOrders(view, date = todayStr()) {
  const isAdmin = state.user.role === 'admin';
  view.innerHTML = `<div class="page">
    <div class="page-head"><h2>รายการบิล</h2><span class="spacer"></span>
      <input class="input" type="date" id="o-date" value="${date}" style="width:auto" ${isAdmin ? '' : 'disabled'}></div>
    <div class="card table-wrap" id="o-list"><div class="muted">กำลังโหลด...</div></div></div>`;
  view.querySelector('#o-date').onchange = (e) => renderOrders(view, e.target.value || todayStr());
  try {
    const orders = await api('/orders?date=' + encodeURIComponent(date));
    const list = view.querySelector('#o-list');
    const paid = orders.filter((o) => o.status === 'paid');
    list.innerHTML = orders.length ? `
      <div class="row" style="margin-bottom:10px"><span class="muted">${paid.length} บิล · ยอดรวม</span><b class="num">${baht(paid.reduce((s, o) => s + o.total, 0))}</b></div>
      <table class="bills"><thead><tr><th>เลขที่</th><th>เวลา</th><th>ประเภท</th><th>รายการที่สั่ง</th><th class="right">ยอด</th><th>ชำระ</th><th>พนักงาน</th><th></th></tr></thead>
      <tbody>${orders.map((o) => `<tr class="${o.status === 'void' ? 'void' : ''}">
        <td>${esc(o.order_no.slice(-4))}</td><td>${esc(o.created_at.slice(11, 16))}</td>
        <td>${ORDER_TYPE[o.order_type]}${o.table_no ? ' · ' + esc(tableLabel(o.table_no)) : ''}</td>
        <td class="bill-items">${o.items.map((i) => `<div class="bi"><span><b>${i.qty}×</b> ${esc(i.name)}${i.note ? ` <span class="muted">(${esc(i.note)})</span>` : ''}</span><span class="num muted">${baht(i.line_total)}</span></div>`).join('')}
          ${(o.adjustments || []).map((a) => `<div class="bi adj"><span>− ลด ${a.qty}× ${esc(a.item_name)} <span class="muted">· ${esc(a.staff_name || '')} ${esc(a.created_at.slice(11, 16))}</span></span><span class="num">−${baht(a.amount)}</span></div>`).join('')}
          ${o.discount ? `<div class="bi adj"><span>ส่วนลดท้ายบิล</span><span class="num">−${baht(o.discount)}</span></div>` : ''}</td>
        <td class="right num">${baht(o.total)}</td><td>${o.status === 'open' ? '<span class="kbadge wait">🪑 เปิดอยู่</span>' : PAY[o.payment_method] || '—'}</td><td>${esc(o.staff_name || '')}</td>
        <td class="row" style="flex-wrap:nowrap"><button class="btn sm" data-view="${o.id}">ดู</button>
          ${isAdmin && (o.status === 'paid' || o.status === 'open') ? `<button class="btn sm danger" data-void="${o.id}">ยกเลิกบิล</button>` : ''}</td></tr>`).join('')}
      </tbody></table>` : '<div class="muted">ยังไม่มีบิล</div>';
    list.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => receiptModal(orders.find((o) => o.id === Number(b.dataset.view)), { fresh: false })));
    list.querySelectorAll('[data-void]').forEach((b) => (b.onclick = async () => {
      const o = orders.find((x) => x.id === Number(b.dataset.void));
      if (!(await confirmBox(`ยกเลิกบิล ${o.order_no} ยอด ${baht(o.total)}? บิลที่ยกเลิกจะไม่นับในยอดขาย`, 'ยกเลิกบิล'))) return;
      try { await api(`/orders/${o.id}/void`, { method: 'POST' }); toast('ยกเลิกบิลแล้ว'); renderOrders(view, date); } catch (e) { fail(e); }
    }));
  } catch (e) { fail(e); }
}

// ---------- admin: menu ----------
const kitchenOptions = (selectedId) => `<option value="">— ไม่ระบุครัว —</option>${state.kitchens
  .map((k) => `<option value="${k.id}" ${k.id === selectedId ? 'selected' : ''}>${esc(k.name)}</option>`).join('')}`;

async function renderMenuAdmin(view) {
  view.innerHTML = `<div class="page">
    <div class="page-head"><h2>จัดการเมนู</h2><span class="spacer"></span>
      <button class="btn" id="m-kitchens">🍳 จัดการครัว</button>
      <button class="btn primary" id="m-add">+ เพิ่มรายการ</button></div>
    <div class="card table-wrap" id="m-list"><div class="muted">กำลังโหลด...</div></div></div>`;
  view.querySelector('#m-add').onclick = () => menuForm();
  view.querySelector('#m-kitchens').onclick = () => kitchensModal();
  try {
    [state.menu, state.kitchens] = await Promise.all([api('/menu'), api('/kitchens')]);
    const list = view.querySelector('#m-list');
    list.innerHTML = state.menu.length ? `<table><thead><tr><th>ชื่อรายการ</th><th>หมวดหมู่</th><th>ครัว</th><th class="right">ราคา (บาท)</th><th>สถานะ</th><th></th></tr></thead><tbody>
      ${state.menu.map((m) => `<tr>
        <td><b>${esc(m.name)}</b></td><td>${esc(m.category)}</td>
        <td><select class="input kitchen-select" data-kitchen="${m.id}" aria-label="ครัวของ ${esc(m.name)}">${kitchenOptions(m.kitchen_id)}</select></td>
        <td class="right"><input class="input price-input num" type="number" min="0" step="0.01" value="${m.price}" data-price="${m.id}" title="แก้ราคาแล้วกด Enter"></td>
        <td><button class="badge ${m.available ? 'ok' : 'off'}" data-toggle="${m.id}" style="cursor:pointer">${m.available ? 'พร้อมขาย' : 'หมด/ปิดขาย'}</button></td>
        <td class="row" style="flex-wrap:nowrap"><button class="btn sm" data-edit="${m.id}">แก้ไข</button><button class="btn sm danger" data-del="${m.id}">ลบ</button></td>
      </tr>`).join('')}</tbody></table>` : '<div class="muted">ยังไม่มีรายการ</div>';
    const find = (id) => state.menu.find((m) => m.id === Number(id));
    const save = (m, patch) => api('/menu/' + m.id, { method: 'PUT', body: { ...m, ...patch } });
    list.querySelectorAll('[data-price]').forEach((inp) => {
      const commit = async () => {
        const m = find(inp.dataset.price);
        const price = round2(inp.value);
        if (inp.value === '' || price < 0) { inp.value = m.price; return toast('ราคาไม่ถูกต้อง', true); }
        if (price === m.price) return;
        try { await save(m, { price }); m.price = price; toast(`ปรับราคา ${m.name} เป็น ${baht(price)}`); } catch (e) { fail(e); inp.value = m.price; }
      };
      inp.onkeydown = (e) => { if (e.key === 'Enter') inp.blur(); };
      inp.onchange = commit;
    });
    list.querySelectorAll('[data-kitchen]').forEach((sel) => (sel.onchange = async () => {
      const m = find(sel.dataset.kitchen);
      const kitchen_id = sel.value ? Number(sel.value) : null;
      try {
        const saved = await save(m, { kitchen_id });
        Object.assign(m, saved);
        toast(`${m.name} → ${saved.kitchen_name || 'ไม่ระบุครัว'}`);
      } catch (e) { fail(e); sel.value = m.kitchen_id ?? ''; }
    }));
    list.querySelectorAll('[data-toggle]').forEach((b) => (b.onclick = async () => {
      const m = find(b.dataset.toggle);
      try { await save(m, { available: !m.available }); renderMenuAdmin(view); } catch (e) { fail(e); }
    }));
    list.querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => menuForm(find(b.dataset.edit))));
    list.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
      const m = find(b.dataset.del);
      if (!(await confirmBox(`ลบ "${m.name}" ออกจากเมนู? (บิลเก่ายังคงอยู่)`, 'ลบ'))) return;
      try { await api('/menu/' + m.id, { method: 'DELETE' }); toast('ลบแล้ว'); renderMenuAdmin(view); } catch (e) { fail(e); }
    }));
  } catch (e) { fail(e); }
}

function menuForm(item) {
  const cats = [...new Set(state.menu.map((m) => m.category))];
  openModal(`<h3>${item ? 'แก้ไขรายการ' : 'เพิ่มรายการใหม่'}</h3>
    <form class="form-grid">
      <label class="field">ชื่อรายการ<input class="input" name="name" required value="${esc(item?.name)}"></label>
      <label class="field">หมวดหมู่<input class="input" name="category" list="cat-list" placeholder="เช่น อาหารจานเดียว" value="${esc(item?.category)}">
        <datalist id="cat-list">${cats.map((c) => `<option value="${esc(c)}">`).join('')}</datalist></label>
      <label class="field">ครัวที่ทำ (ใช้แยกใบสั่งอาหาร)<select class="input" name="kitchen_id">${kitchenOptions(item?.kitchen_id ?? null)}</select></label>
      <label class="field">ราคา (บาท)<input class="input" name="price" type="number" min="0" step="0.01" required value="${item?.price ?? ''}"></label>
      <label class="row"><input type="checkbox" name="available" ${!item || item.available ? 'checked' : ''}> พร้อมขาย</label>
      <div class="row"><span class="spacer"></span><button type="button" class="btn" data-close>ยกเลิก</button><button class="btn primary">บันทึก</button></div>
    </form>`, { onMount: (m) => (m.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = {
      name: f.name.value, category: f.category.value, price: Number(f.price.value), available: f.available.checked,
      kitchen_id: f.kitchen_id.value ? Number(f.kitchen_id.value) : null,
    };
    try {
      await api(item ? '/menu/' + item.id : '/menu', { method: item ? 'PUT' : 'POST', body });
      toast('บันทึกแล้ว'); closeModal(); renderMenuAdmin(document.getElementById('view'));
    } catch (err) { fail(err); }
  }) });
}

// ---------- admin: kitchens ----------
function kitchensModal() {
  const draw = (m) => {
    const box = m.querySelector('#k-list');
    const online = (k) => k.station_seen_at && Date.now() - Date.parse(k.station_seen_at) < STATION_ONLINE_MS;
    box.innerHTML = state.kitchens.length ? `<table><thead><tr><th>ครัว</th><th>พิมพ์ใบสั่งที่</th><th></th></tr></thead><tbody>${state.kitchens.map((k) => `<tr>
        <td><input class="input" value="${esc(k.name)}" data-kname="${k.id}" maxlength="50" aria-label="ชื่อครัว">
          <div class="muted" style="font-size:12px;margin-top:2px">${k.menu_count} เมนู</div></td>
        <td><select class="input" data-kmode="${k.id}" aria-label="พิมพ์ใบสั่งของ ${esc(k.name)}">
            <option value="cashier" ${k.print_mode !== 'station' ? 'selected' : ''}>เครื่องคิดเงิน</option>
            <option value="station" ${k.print_mode === 'station' ? 'selected' : ''}>เครื่องประจำครัว</option></select>
          ${k.print_mode === 'station' ? `<div style="font-size:12px;margin-top:2px">${online(k) ? '<span class="kbadge ok">● ออนไลน์</span>'
            : `<span class="kbadge warn">● ออฟไลน์${k.station_seen_at ? ' · ล่าสุด ' + new Date(k.station_seen_at).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit' }) : ''}</span>`}</div>` : ''}</td>
        <td><button class="btn sm danger" data-kdel="${k.id}">ลบ</button></td></tr>`).join('')}</tbody></table>`
      : '<div class="muted">ยังไม่มีครัว — เพิ่มด้านล่าง เช่น "ครัว 1", "ครัวเครื่องดื่ม"</div>';
    box.querySelectorAll('[data-kname]').forEach((inp) => {
      inp.onkeydown = (e) => { if (e.key === 'Enter') inp.blur(); };
      inp.onchange = async () => {
        const k = state.kitchens.find((x) => x.id === Number(inp.dataset.kname));
        try { const saved = await api('/kitchens/' + k.id, { method: 'PUT', body: { name: inp.value } }); k.name = saved.name; toast('เปลี่ยนชื่อครัวแล้ว'); }
        catch (e) { fail(e); inp.value = k.name; }
      };
    });
    box.querySelectorAll('[data-kmode]').forEach((sel) => (sel.onchange = async () => {
      const k = state.kitchens.find((x) => x.id === Number(sel.dataset.kmode));
      try {
        const saved = await api('/kitchens/' + k.id, { method: 'PUT', body: { print_mode: sel.value } });
        Object.assign(k, saved);
        toast(saved.print_mode === 'station' ? `${k.name}: พิมพ์ที่เครื่องประจำครัว — เปิด "จอครัว" ที่เครื่องของครัวนี้` : `${k.name}: พิมพ์ที่เครื่องคิดเงิน`);
        draw(m);
      } catch (e) { fail(e); sel.value = k.print_mode; }
    }));
    box.querySelectorAll('[data-kdel]').forEach((b) => (b.onclick = async () => {
      const k = state.kitchens.find((x) => x.id === Number(b.dataset.kdel));
      const msg = k.menu_count ? `ลบ "${k.name}"? เมนู ${k.menu_count} รายการในครัวนี้จะกลายเป็น "ไม่ระบุครัว"` : `ลบ "${k.name}"?`;
      if (!confirm(msg)) return;
      try { await api('/kitchens/' + k.id, { method: 'DELETE' }); state.kitchens = await api('/kitchens'); draw(m); toast('ลบครัวแล้ว'); }
      catch (e) { fail(e); }
    }));
  };
  openModal(`<h3>จัดการครัว</h3>
    <div class="muted" style="font-size:14px">หลังคิดเงิน ระบบจะออกใบสั่งอาหารแยกตามครัวของแต่ละเมนู
      <br><b>เครื่องคิดเงิน</b> = พิมพ์ที่ iPad ที่คิดเงิน · <b>เครื่องประจำครัว</b> = ส่งไปพิมพ์ที่อุปกรณ์ของครัวนั้น (เปิดหน้า "จอครัว" ค้างไว้)</div>
    <div class="table-wrap" id="k-list"></div>
    <form class="row" id="k-add" style="flex-wrap:nowrap"><input class="input" name="name" placeholder="ชื่อครัวใหม่ เช่น ครัว 1" maxlength="50" required>
      <button class="btn primary" style="white-space:nowrap">+ เพิ่มครัว</button></form>
    <div class="row"><button class="btn" id="k-station" type="button">🖨 ใช้เครื่องนี้เป็นจอครัว</button><span class="spacer"></span><button class="btn" data-close>เสร็จ</button></div>`, {
    onMount: (m) => {
      draw(m);
      m.querySelector('#k-station').onclick = () => { modalOnClose = null; location.hash = '#/station'; };
      m.querySelector('#k-add').onsubmit = async (e) => {
        e.preventDefault();
        try {
          await api('/kitchens', { body: { name: e.target.name.value } });
          e.target.reset();
          state.kitchens = await api('/kitchens');
          draw(m);
          toast('เพิ่มครัวแล้ว');
        } catch (err) { fail(err); }
      };
    },
    // ปิดหน้าต่าง (ปุ่ม/แตะข้างนอก/Esc) แล้วโหลดตารางเมนูใหม่ เพราะตัวเลือกครัวเปลี่ยน
    onClose: () => renderMenuAdmin(document.getElementById('view')),
  });
}

// ---------- admin: ผังโต๊ะ ----------
function tablesModal() {
  const opts = (n, sel) => Array.from({ length: n }, (_, i) => `<option value="${i + 1}" ${i + 1 === sel ? 'selected' : ''}>${i + 1}</option>`).join('');
  const draw = (m) => {
    const tables = state.tables;
    const cols = Math.max(1, ...tables.map((t) => t.pos_col));
    m.querySelector('#tb-preview').style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    m.querySelector('#tb-preview').innerHTML = tables.map((t) => `<div class="tb-cell" style="grid-column:${t.pos_col};grid-row:${t.pos_row}">${esc(t.name)}</div>`).join('');
    m.querySelector('#tb-list').innerHTML = tables.length ? `<table><thead><tr><th>ชื่อโต๊ะ</th><th>คอลัมน์</th><th>แถว</th><th></th></tr></thead><tbody>
      ${tables.map((t) => `<tr>
        <td><input class="input" value="${esc(t.name)}" data-tname="${t.id}" maxlength="30" aria-label="ชื่อโต๊ะ"></td>
        <td><select class="input" data-tcol="${t.id}" aria-label="คอลัมน์ของ ${esc(t.name)}">${opts(6, t.pos_col)}</select></td>
        <td><select class="input" data-trow="${t.id}" aria-label="แถวของ ${esc(t.name)}">${opts(10, t.pos_row)}</select></td>
        <td><button class="btn sm danger" data-tdel="${t.id}" ${t.bill ? 'disabled title="มีบิลเปิดอยู่"' : ''}>ลบ</button></td></tr>`).join('')}</tbody></table>`
      : '<div class="muted">ยังไม่มีโต๊ะ</div>';
    const save = async (id, patch) => {
      try { await api('/tables/' + id, { method: 'PUT', body: patch }); state.tables = await api('/tables'); draw(m); }
      catch (e) { fail(e); draw(m); }
    };
    m.querySelectorAll('[data-tname]').forEach((inp) => {
      inp.onkeydown = (e) => { if (e.key === 'Enter') inp.blur(); };
      inp.onchange = () => save(Number(inp.dataset.tname), { name: inp.value });
    });
    m.querySelectorAll('[data-tcol]').forEach((sel) => (sel.onchange = () => save(Number(sel.dataset.tcol), { pos_col: Number(sel.value) })));
    m.querySelectorAll('[data-trow]').forEach((sel) => (sel.onchange = () => save(Number(sel.dataset.trow), { pos_row: Number(sel.value) })));
    m.querySelectorAll('[data-tdel]').forEach((b) => (b.onclick = async () => {
      const t = tables.find((x) => x.id === Number(b.dataset.tdel));
      if (!confirm(`ลบ "${t.name}" ออกจากผัง? (บิลเก่าของโต๊ะนี้ยังอยู่)`)) return;
      try { await api('/tables/' + t.id, { method: 'DELETE' }); state.tables = await api('/tables'); draw(m); toast('ลบโต๊ะแล้ว'); }
      catch (e) { fail(e); }
    }));
  };
  // ตำแหน่งว่างถัดไปสำหรับโต๊ะใหม่: คอลัมน์ขวาสุด ต่อท้ายแถวล่างสุด
  const nextSpot = () => {
    const cols = Math.max(1, ...state.tables.map((t) => t.pos_col));
    const used = new Set(state.tables.map((t) => `${t.pos_col},${t.pos_row}`));
    for (let r = 1; r <= 10; r++) for (let c = 1; c <= cols; c++) if (!used.has(`${c},${r}`)) return { c, r };
    return { c: cols + 1 > 6 ? cols : cols + 1, r: 1 };
  };
  openModal(`<h3>🪑 จัดการโต๊ะ</h3>
    <div class="muted" style="font-size:14px">ผังเรียงตาม คอลัมน์ (ซ้าย→ขวา) และ แถว (บน→ล่าง)</div>
    <div class="tb-preview" id="tb-preview"></div>
    <div class="table-wrap" id="tb-list"></div>
    <form class="row" id="tb-add" style="flex-wrap:nowrap"><input class="input" name="name" placeholder="ชื่อโต๊ะใหม่ เช่น โต๊ะ 7" maxlength="30" required>
      <button class="btn primary" style="white-space:nowrap">+ เพิ่มโต๊ะ</button></form>
    <div class="row"><span class="spacer"></span><button class="btn" data-close>เสร็จ</button></div>`, {
    wide: true,
    onMount: (m) => {
      draw(m);
      m.querySelector('#tb-add').onsubmit = async (e) => {
        e.preventDefault();
        const { c, r } = nextSpot();
        try {
          await api('/tables', { body: { name: e.target.name.value, pos_col: c, pos_row: r } });
          e.target.reset(); state.tables = await api('/tables'); draw(m); toast('เพิ่มโต๊ะแล้ว — ปรับคอลัมน์/แถวได้ในตาราง');
        } catch (err) { fail(err); }
      };
    },
    onClose: () => { drawTableMap(); refreshTables(); },
  });
}

// ---------- admin: users ----------
async function renderUsers(view) {
  view.innerHTML = `<div class="page">
    <div class="page-head"><h2>บัญชีผู้ใช้</h2><span class="spacer"></span><button class="btn primary" id="u-add">+ เพิ่มบัญชี</button></div>
    <div class="card table-wrap" id="u-list"><div class="muted">กำลังโหลด...</div></div></div>`;
  view.querySelector('#u-add').onclick = () => userForm();
  try {
    const users = await api('/users');
    const list = view.querySelector('#u-list');
    list.innerHTML = `<table><thead><tr><th>ชื่อผู้ใช้</th><th>ชื่อที่แสดง</th><th>สิทธิ์</th><th>สร้างเมื่อ</th><th></th></tr></thead><tbody>
      ${users.map((u) => `<tr><td><b>${esc(u.username)}</b>${u.id === state.user.id ? ' <span class="muted">(คุณ)</span>' : ''}</td><td>${esc(u.display_name)}</td>
        <td><span class="badge ${u.role === 'admin' ? 'admin' : ''}">${u.role === 'admin' ? 'Admin' : 'Staff'}</span></td>
        <td class="muted">${esc(u.created_at.slice(0, 10))}</td>
        <td class="row" style="flex-wrap:nowrap"><button class="btn sm" data-edit="${u.id}">แก้ไข/รีเซ็ตรหัส</button>
        ${u.id !== state.user.id ? `<button class="btn sm danger" data-del="${u.id}">ลบ</button>` : ''}</td></tr>`).join('')}
      </tbody></table>`;
    list.querySelectorAll('[data-edit]').forEach((b) => (b.onclick = () => userForm(users.find((u) => String(u.id) === b.dataset.edit))));
    list.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
      const u = users.find((x) => String(x.id) === b.dataset.del);
      if (!(await confirmBox(`ลบบัญชี "${u.username}"? ผู้ใช้นี้จะเข้าสู่ระบบไม่ได้อีก`, 'ลบบัญชี'))) return;
      try { await api('/users/' + u.id, { method: 'DELETE' }); toast('ลบบัญชีแล้ว'); renderUsers(view); } catch (e) { fail(e); }
    }));
  } catch (e) { fail(e); }
}

function userForm(u) {
  openModal(`<h3>${u ? 'แก้ไขบัญชี ' + esc(u.username) : 'เพิ่มบัญชีใหม่'}</h3>
    <form class="form-grid">
      ${u ? '' : '<label class="field">ชื่อผู้ใช้ (a-z, 0-9)<input class="input" name="username" required pattern="[A-Za-z0-9_.\\-]{3,30}" autocomplete="off"></label>'}
      <label class="field">ชื่อที่แสดง<input class="input" name="display_name" value="${esc(u?.display_name)}" placeholder="เช่น น้องเอ"></label>
      <label class="field">สิทธิ์<select class="input" name="role">
        <option value="staff" ${u?.role !== 'admin' ? 'selected' : ''}>Staff — กดรายการ, คิดเงิน</option>
        <option value="admin" ${u?.role === 'admin' ? 'selected' : ''}>Admin — จัดการทุกอย่าง</option></select></label>
      <label class="field">${u ? 'รหัสผ่านใหม่ (เว้นว่างถ้าไม่เปลี่ยน)' : 'รหัสผ่าน (อย่างน้อย 6 ตัว)'}<input class="input" name="password" type="password" minlength="6" ${u ? '' : 'required'} autocomplete="new-password"></label>
      <div class="row"><span class="spacer"></span><button type="button" class="btn" data-close>ยกเลิก</button><button class="btn primary">บันทึก</button></div>
    </form>`, { onMount: (m) => (m.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = { display_name: f.display_name.value, role: f.role.value, password: f.password.value || undefined };
    if (!u) body.username = f.username.value;
    try {
      await api(u ? '/users/' + u.id : '/users', { method: u ? 'PUT' : 'POST', body });
      toast('บันทึกแล้ว'); closeModal(); renderUsers(document.getElementById('view'));
    } catch (err) { fail(err); }
  }) });
}

// ---------- admin: QR accounts ----------
async function renderAccounts(view) {
  view.innerHTML = `<div class="page">
    <div class="page-head"><h2>บัญชีรับเงิน QR</h2><span class="spacer"></span><button class="btn primary" id="a-add">+ เพิ่มบัญชี</button></div>
    <div class="acc-grid" id="a-list"><div class="muted">กำลังโหลด...</div></div></div>`;
  view.querySelector('#a-add').onclick = accountForm;
  try {
    const accs = await api('/payment-accounts');
    const list = view.querySelector('#a-list');
    list.innerHTML = accs.length ? accs.map((a) => `<div class="card acc-card">
      <div class="row"><b>${esc(a.name)}</b><span class="spacer"></span><span class="badge ${a.active ? 'ok' : 'off'}">${a.active ? 'ใช้งาน' : 'ปิด'}</span></div>
      <div class="muted" style="font-size:14px">${a.type === 'promptpay' ? 'PromptPay: ' + esc(a.promptpay_id) + ' (QR ใส่ยอดเงินอัตโนมัติ)' : 'รูป QR ที่อัปโหลด'}${a.account_name ? '<br>ชื่อบัญชี: ' + esc(a.account_name) : ''}</div>
      ${a.type === 'image' ? `<img src="${esc(a.image_data)}" alt="QR">` : ''}
      <div class="row"><button class="btn sm" data-toggle="${a.id}">${a.active ? 'ปิดใช้งาน' : 'เปิดใช้งาน'}</button>
        <button class="btn sm" data-test="${a.id}">ทดสอบ QR</button><span class="spacer"></span><button class="btn sm danger" data-del="${a.id}">ลบ</button></div>
    </div>`).join('') : '<div class="card muted">ยังไม่มีบัญชี — เพิ่มเลข PromptPay หรืออัปโหลดรูป QR ของร้าน</div>';
    list.querySelectorAll('[data-toggle]').forEach((b) => (b.onclick = async () => {
      const a = accs.find((x) => x.id === Number(b.dataset.toggle));
      try { await api('/payment-accounts/' + a.id, { method: 'PUT', body: { active: !a.active } }); renderAccounts(view); } catch (e) { fail(e); }
    }));
    list.querySelectorAll('[data-test]').forEach((b) => (b.onclick = async () => {
      try {
        const qr = await api('/payment-qr', { body: { account_id: Number(b.dataset.test), amount: 1 } });
        openModal(`<h3>ทดสอบ QR (1 บาท)</h3><div class="qr-box"><img src="${esc(qr.image)}" alt="QR"></div><div class="row"><span class="spacer"></span><button class="btn" data-close>ปิด</button></div>`);
      } catch (e) { fail(e); }
    }));
    list.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => {
      const a = accs.find((x) => x.id === Number(b.dataset.del));
      if (!(await confirmBox(`ลบบัญชี "${a.name}"?`, 'ลบ'))) return;
      try { await api('/payment-accounts/' + a.id, { method: 'DELETE' }); toast('ลบแล้ว'); renderAccounts(view); } catch (e) { fail(e); }
    }));
  } catch (e) { fail(e); }
}

function accountForm() {
  openModal(`<h3>เพิ่มบัญชีรับเงิน QR</h3>
    <form class="form-grid">
      <label class="field">ชื่อเรียก<input class="input" name="name" required placeholder="เช่น พร้อมเพย์ร้าน, KBank"></label>
      <label class="field">ชื่อบัญชี (แสดงให้ลูกค้าเห็น)<input class="input" name="account_name" placeholder="เช่น นายสมชาย ใจดี"></label>
      <div class="seg"><button type="button" data-t="promptpay" class="active">เลข PromptPay</button><button type="button" data-t="image">อัปโหลดรูป QR</button></div>
      <label class="field" id="f-pp">เลข PromptPay (เบอร์มือถือ 10 หลัก หรือเลขประจำตัว 13 หลัก)<input class="input" name="promptpay_id" inputmode="numeric"></label>
      <label class="field" id="f-img" hidden>รูป QR (PNG/JPG ไม่เกิน 2MB)<input class="input" name="image" type="file" accept="image/png,image/jpeg,image/webp"></label>
      <div class="row"><span class="spacer"></span><button type="button" class="btn" data-close>ยกเลิก</button><button class="btn primary">บันทึก</button></div>
    </form>`, { onMount: (m) => {
    let type = 'promptpay';
    m.querySelectorAll('[data-t]').forEach((b) => (b.onclick = () => {
      type = b.dataset.t;
      m.querySelectorAll('[data-t]').forEach((x) => x.classList.toggle('active', x === b));
      m.querySelector('#f-pp').hidden = type !== 'promptpay';
      m.querySelector('#f-img').hidden = type !== 'image';
    }));
    m.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      const f = e.target;
      const body = { name: f.name.value, account_name: f.account_name.value, type };
      if (type === 'promptpay') body.promptpay_id = f.promptpay_id.value;
      else {
        const file = f.image.files[0];
        if (!file) return toast('กรุณาเลือกรูป QR', true);
        if (file.size > 2 * 1024 * 1024) return toast('ไฟล์ใหญ่เกิน 2MB', true);
        body.image_data = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
      }
      try { await api('/payment-accounts', { body }); toast('เพิ่มบัญชีแล้ว'); closeModal(); renderAccounts(document.getElementById('view')); }
      catch (err) { fail(err); }
    };
  } });
}

// ---------- admin: reports ----------
let reportMode = 'daily';
async function renderReports(view, value) {
  const isDaily = reportMode === 'daily';
  value = value || (isDaily ? todayStr() : todayStr().slice(0, 7));
  view.innerHTML = `<div class="page">
    <div class="page-head"><h2>สรุปยอดขาย</h2>
      <div class="tabs"><button data-mode="daily" class="${isDaily ? 'active' : ''}">รายวัน</button><button data-mode="monthly" class="${!isDaily ? 'active' : ''}">รายเดือน</button></div>
      <span class="spacer"></span>
      <input class="input" id="r-pick" type="${isDaily ? 'date' : 'month'}" value="${value}" style="width:auto">
      <button class="btn" id="r-print">🖨 พิมพ์</button></div>
    <div id="r-body"><div class="muted">กำลังโหลด...</div></div></div>`;
  view.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => { reportMode = b.dataset.mode; renderReports(view); }));
  view.querySelector('#r-pick').onchange = (e) => e.target.value && renderReports(view, e.target.value);
  view.querySelector('#r-print').onclick = () => { document.getElementById('print-area').innerHTML = `<div style="width:auto">${view.querySelector('#r-body').innerHTML}</div>`; window.print(); };
  try {
    const r = await api(isDaily ? '/reports/daily?date=' + value : '/reports/monthly?month=' + value);
    const body = view.querySelector('#r-body');
    const get = (arr, key) => arr.find((x) => x.key === key) || { orders: 0, sales: 0 };
    const cash = get(r.byPayment, 'cash'), qr = get(r.byPayment, 'qr');
    const dine = get(r.byType, 'dine_in'), take = get(r.byType, 'takeaway');
    const bars = (rows, labelFn) => {
      const max = Math.max(1, ...rows.map((x) => x.sales));
      return rows.length ? `<div class="bars">${rows.map((x) => `<div class="bar-row"><span>${labelFn(x)}</span>
        <div class="bar-track"><div class="bar-fill" style="width:${(x.sales / max) * 100}%"></div></div><span class="right num">${baht(x.sales)}</span></div>`).join('')}</div>`
        : '<div class="muted">ไม่มีข้อมูล</div>';
    };
    body.innerHTML = `
      <div class="stats">
        <div class="stat"><div class="lbl">ยอดขายสุทธิ</div><div class="val num">${baht(r.sales)}</div></div>
        <div class="stat"><div class="lbl">จำนวนบิล</div><div class="val num">${r.orders.toLocaleString('th-TH')}</div><div class="muted" style="font-size:13px">เฉลี่ย ${baht(r.orders ? r.sales / r.orders : 0)}/บิล${r.voided ? ` · ยกเลิก ${r.voided}` : ''}</div></div>
        <div class="stat"><div class="lbl">💵 เงินสด</div><div class="val num">${baht(cash.sales)}</div><div class="muted" style="font-size:13px">${cash.orders} บิล</div></div>
        <div class="stat"><div class="lbl">📱 QR</div><div class="val num">${baht(qr.sales)}</div><div class="muted" style="font-size:13px">${qr.orders} บิล</div></div>
      </div>
      ${kitchenSummaryHTML(r)}
      <div class="grid-2">
        <div class="card"><h3>ทานที่ร้าน / กลับบ้าน</h3>
          <table><tbody>
            <tr><td>🍽 ทานที่ร้าน</td><td class="right">${dine.orders} บิล</td><td class="right num">${baht(dine.sales)}</td></tr>
            <tr><td>🛍 กลับบ้าน</td><td class="right">${take.orders} บิล</td><td class="right num">${baht(take.sales)}</td></tr>
            <tr><td>ส่วนลดรวม</td><td></td><td class="right num">${baht(r.discount)}</td></tr>
          </tbody></table>
          ${r.byAccount.length ? `<h3 style="margin-top:16px">แยกตามบัญชี QR</h3><table><tbody>${r.byAccount.map((a) => `<tr><td>${esc(a.key)}</td><td class="right">${a.orders} บิล</td><td class="right num">${baht(a.sales)}</td></tr>`).join('')}</tbody></table>` : ''}
        </div>
        <div class="card"><h3>เมนูขายดี</h3>
          ${r.topItems.length ? `<table><thead><tr><th>#</th><th>รายการ</th><th class="right">จำนวน</th><th class="right">ยอดขาย</th></tr></thead><tbody>
            ${r.topItems.map((t, i) => `<tr><td>${i + 1}</td><td>${esc(t.name)}</td><td class="right">${t.qty}</td><td class="right num">${baht(t.sales)}</td></tr>`).join('')}</tbody></table>` : '<div class="muted">ไม่มีข้อมูล</div>'}
        </div>
      </div>
      <div class="card"><h3>${isDaily ? 'ยอดขายรายชั่วโมง' : 'ยอดขายรายวัน'}</h3>
        ${isDaily ? bars(r.hourly, (x) => `${String(x.hour).padStart(2, '0')}:00`)
          : (r.daily.length ? `<div class="table-wrap"><table><thead><tr><th>วันที่</th><th class="right">บิล</th><th class="right">เงินสด</th><th class="right">QR</th><th class="right">รวม</th></tr></thead><tbody>
            ${r.daily.map((d) => `<tr><td>${esc(d.date)}</td><td class="right">${d.orders}</td><td class="right num">${baht(d.cash)}</td><td class="right num">${baht(d.qr)}</td><td class="right num"><b>${baht(d.sales)}</b></td></tr>`).join('')}
            </tbody></table></div>` : '<div class="muted">ไม่มีข้อมูล</div>')}
      </div>`;
  } catch (e) { fail(e); }
}

/** การ์ด "ยอดตามครัว" ในหน้าสรุปยอดขาย */
function kitchenSummaryHTML(r) {
  const rows = r.byKitchen || [];
  if (!rows.length) return '';
  const total = rows.reduce((s, k) => s + Number(k.sales), 0) || 1;
  return `<div class="card" style="margin-bottom:16px"><h3>ยอดตามครัว</h3>
    <div class="table-wrap"><table class="kitchen-sum"><thead><tr><th>ครัว</th><th class="right">จาน/ชิ้น</th><th class="right">บิล</th><th class="right">ยอดขาย</th><th style="width:34%">สัดส่วน</th></tr></thead><tbody>
      ${rows.map((k) => {
        const pct = (Number(k.sales) / total) * 100;
        return `<tr><td><b>${esc(k.kitchen)}</b><div class="muted" style="font-size:12px">${k.menus} เมนู</div></td>
          <td class="right num">${Number(k.qty).toLocaleString('th-TH')}</td>
          <td class="right num">${Number(k.orders).toLocaleString('th-TH')}</td>
          <td class="right num"><b>${baht(k.sales)}</b></td>
          <td><div class="row" style="flex-wrap:nowrap;gap:8px"><div class="bar-track" style="flex:1"><div class="bar-fill" style="width:${pct}%"></div></div><span class="num muted" style="min-width:44px;text-align:right">${pct.toFixed(0)}%</span></div></td></tr>`;
      }).join('')}
    </tbody></table></div>
    <div class="muted" style="font-size:13px;margin-top:8px">ยอดตามราคาเมนู (ก่อนส่วนลดท้ายบิล)${Number(r.discount) ? ` · ส่วนลดรวม ${baht(r.discount)}` : ''} · "บิล" = จำนวนบิลที่มีรายการจากครัวนั้น</div>
  </div>`;
}

// ---------- boot ----------
(async () => {
  autoReconnect(); // เครื่องพิมพ์ USB ที่เคยอนุญาตไว้: เชื่อมต่อเองโดยไม่ต้องกด
  try { state.user = await api('/me'); } catch { state.user = null; }
  render();
})();
