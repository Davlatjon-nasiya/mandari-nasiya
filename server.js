require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const Database = require('better-sqlite3');
const channel = require('./channel');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use('/api/admin/upload', express.json({ limit: '1mb' }));
app.use(express.json({ limit: '8mb' }));
channel.mountUi(app, path.join(__dirname, 'public')); // admin paneldagi “📢 Kanal” bo‘limini ulaydi
app.use(express.static(path.join(__dirname, 'public')));

/* ---------- Database ---------- */
const db = new Database(process.env.DB_PATH || path.join(__dirname, 'mandarin.db'));
if (!process.env.DB_PATH) console.warn('⚠️ DB_PATH sozlanmagan: baza vaqtinchalik diskda. Doimiy disk ulang va DB_PATH=/data/mandarin.db qo‘ying (Telegram zaxirasi himoya qiladi).');
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.exec(`
CREATE TABLE IF NOT EXISTS products(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  price INTEGER NOT NULL CHECK(price > 0),
  stock INTEGER NOT NULL DEFAULT 0 CHECK(stock >= 0),
  image TEXT DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS applications(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id TEXT NOT NULL,
  customer TEXT NOT NULL,
  phone TEXT NOT NULL,
  product_id INTEGER NOT NULL,
  months INTEGER NOT NULL,
  down INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new',
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);
// migratsiyalar (eski bazani buzmaydi)
const appCols = db.prepare('PRAGMA table_info(applications)').all().map(c => c.name);
if (!appCols.includes('stock_taken')) db.exec('ALTER TABLE applications ADD COLUMN stock_taken INTEGER NOT NULL DEFAULT 0');
const prodCols = db.prepare('PRAGMA table_info(products)').all().map(c => c.name);
if (!prodCols.includes('description')) db.exec("ALTER TABLE products ADD COLUMN description TEXT NOT NULL DEFAULT ''");
if (!prodCols.includes('category')) db.exec("ALTER TABLE products ADD COLUMN category TEXT NOT NULL DEFAULT ''");
if (!prodCols.includes('images')) db.exec("ALTER TABLE products ADD COLUMN images TEXT NOT NULL DEFAULT '[]'");
if (!appCols.includes('total')) db.exec('ALTER TABLE applications ADD COLUMN total INTEGER NOT NULL DEFAULT 0');
if (!appCols.includes('monthly')) db.exec('ALTER TABLE applications ADD COLUMN monthly INTEGER NOT NULL DEFAULT 0');
if (!appCols.includes('items_json')) db.exec("ALTER TABLE applications ADD COLUMN items_json TEXT NOT NULL DEFAULT ''");
db.exec('CREATE TABLE IF NOT EXISTS images(id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)');
db.exec("CREATE TABLE IF NOT EXISTS staff_users(telegram_id TEXT PRIMARY KEY, role TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', added_at TEXT DEFAULT CURRENT_TIMESTAMP)");
db.exec(`
CREATE TABLE IF NOT EXISTS users(telegram_id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', username TEXT NOT NULL DEFAULT '', last_remind TEXT NOT NULL DEFAULT '', blocked INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS referrals(referrer_id TEXT NOT NULL, referred_id TEXT NOT NULL UNIQUE, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(referrer_id,referred_id));
CREATE TABLE IF NOT EXISTS favorites(telegram_id TEXT NOT NULL, product_id INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(telegram_id, product_id));
CREATE TABLE IF NOT EXISTS product_views(product_id INTEGER NOT NULL, telegram_id TEXT NOT NULL, viewed_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(product_id, telegram_id));
CREATE TABLE IF NOT EXISTS support_msgs(admin_chat TEXT NOT NULL, admin_msg INTEGER NOT NULL, user_id TEXT NOT NULL, PRIMARY KEY(admin_chat, admin_msg));
CREATE TABLE IF NOT EXISTS support_sessions(telegram_id TEXT PRIMARY KEY, started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT DEFAULT CURRENT_TIMESTAMP, actor TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS payments(id INTEGER PRIMARY KEY AUTOINCREMENT, app_id INTEGER NOT NULL, amount INTEGER NOT NULL, paid_at TEXT DEFAULT CURRENT_TIMESTAMP, note TEXT NOT NULL DEFAULT '', taker TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS notify_me(telegram_id TEXT NOT NULL, product_id INTEGER NOT NULL, PRIMARY KEY(telegram_id, product_id));
`);
for (const [c, d] of [['pay_type', "'installment'"], ['passport_enc', "''"], ['card_enc', "''"], ['card_last4', "''"], ['card_phone', "''"], ['consent_at', "''"], ['approved_at', "''"], ['last_pay_remind', "''"]])
  if (!appCols.includes(c)) db.exec('ALTER TABLE applications ADD COLUMN ' + c + ' TEXT NOT NULL DEFAULT ' + d);
if (!appCols.includes('note')) db.exec("ALTER TABLE applications ADD COLUMN note TEXT NOT NULL DEFAULT ''");
db.exec("UPDATE applications SET passport_enc='', card_enc='', card_last4='', card_phone='' WHERE passport_enc!='' OR card_enc!=''"); // pasport/karta ma’lumotlari endi yig‘ilmaydi — eskilari o‘chiriladi

const getSetting = (k, d = '') => { const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k); return r ? r.value : d; };
const setSetting = (k, v) => db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get('markup')) setSetting('markup', '50');

const TERMS = [3, 6, 12, 18, 24];
const markupFor = m => { try { const o = JSON.parse(getSetting('markups', '{}')); if (o[m] !== undefined && Number.isFinite(Number(o[m]))) return Number(o[m]); } catch (_) {} return Number(getSetting('markup', '50')); };
const colsOf = t => db.prepare('PRAGMA table_info(' + t + ')').all().map(c => c.name);
for (const [t, c, d] of [['products', 'variants', "TEXT NOT NULL DEFAULT '[]'"], ['products', 'old_price', 'INTEGER NOT NULL DEFAULT 0'], ['products', 'sale_until', "TEXT NOT NULL DEFAULT ''"], ['products', 'price_usd', 'REAL NOT NULL DEFAULT 0'], ['products', 'old_price_usd', 'REAL NOT NULL DEFAULT 0'], ['applications', 'variant', "TEXT NOT NULL DEFAULT ''"], ['applications', 'trade_model', "TEXT NOT NULL DEFAULT ''"], ['applications', 'trade_value', 'INTEGER NOT NULL DEFAULT 0'], ['applications', 'promo', "TEXT NOT NULL DEFAULT ''"], ['users', 'note', "TEXT NOT NULL DEFAULT ''"], ['users', 'credit_limit', 'INTEGER NOT NULL DEFAULT 0'], ['users', 'risky', 'INTEGER NOT NULL DEFAULT 0'], ['applications', 'delivery', "TEXT NOT NULL DEFAULT 'pickup'"], ['applications', 'branch', "TEXT NOT NULL DEFAULT ''"], ['applications', 'address', "TEXT NOT NULL DEFAULT ''"], ['applications', 'geo', "TEXT NOT NULL DEFAULT ''"], ['applications', 'contract_sent', "TEXT NOT NULL DEFAULT ''"], ['applications', 'last_overdue_remind', "TEXT NOT NULL DEFAULT ''"]])
  if (!colsOf(t).includes(c)) db.exec('ALTER TABLE ' + t + ' ADD COLUMN ' + c + ' ' + d);
if (!colsOf('users').includes('ads_enabled')) db.exec('ALTER TABLE users ADD COLUMN ads_enabled INTEGER NOT NULL DEFAULT 1');
db.exec("CREATE TABLE IF NOT EXISTS marketing_sends(telegram_id TEXT NOT NULL, send_date TEXT NOT NULL, slot TEXT NOT NULL, product_id INTEGER NOT NULL, sent_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(telegram_id,send_date,slot))");
db.exec("CREATE TABLE IF NOT EXISTS app_visits(telegram_id TEXT NOT NULL, visit_date TEXT NOT NULL, visited_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(telegram_id,visit_date))");

const getBranches = () => getSetting('branches').split('\n').map(l => l.split('|').map(x => x.trim())).filter(x => x[0]).map(x => ({ name: x[0], address: x[1] || '', phone: x[2] || '' }));
const getBanners = () => { try { return JSON.parse(getSetting('banners', '[]')); } catch (_) { return []; } };

// So‘nggi 7 kunda eng ko‘p turli mijoz ko‘rgan mahsulot uchun avtomatik reklama.
const popularProduct = () => {
  const row = db.prepare(`
    SELECT p.id,p.name,p.price,p.price_usd,p.stock,p.image,p.images,
      COUNT(v.telegram_id) AS views
    FROM products p JOIN product_views v ON v.product_id=p.id
    WHERE p.active=1 AND p.stock>0 AND v.viewed_at >= datetime('now','-7 days')
    GROUP BY p.id ORDER BY views DESC, p.id DESC LIMIT 1
  `).get();
  if (row) return row;
  return db.prepare(`
    SELECT p.id,p.name,p.price,p.price_usd,p.stock,p.image,p.images,
      (SELECT COUNT(DISTINCT v.telegram_id) FROM product_views v WHERE v.product_id=p.id) AS views
    FROM products p WHERE p.active=1 AND p.stock>0
    ORDER BY views DESC,p.id DESC LIMIT 1
  `).get();
};
let featuredAdJob = false;
async function refreshFeaturedAd(product) {
  if (!product || featuredAdJob) return;
  featuredAdJob = true;
  try {
    let images=[]; try { images=JSON.parse(product.images||'[]'); } catch (_) {}
    const ad={id:product.id,name:product.name,price:product.price,price_usd:product.price_usd||0,image:images[0]||product.image||'',views:product.views||0,headline:'Ko‘pchilik tanlayotgan telefon!',updatedAt:Date.now()};
    const apiKey=process.env.GEMINI_API_KEY;
    if (apiKey) {
      const model=process.env.GEMINI_MODEL||'gemini-3.8-flash';
      const prompt='KALIBR MOBILE telefon do‘koni uchun reklama sarlavhasi yoz. Mahsulot: '+product.name+'. Narx: '+Number(product.price).toLocaleString('uz-UZ')+' so‘m. O‘zbek tilida 4–8 so‘z, jozibali, lekin yolg‘on chegirma yoki kafolat va’da qilma. Faqat sarlavhani qaytar.';
      const response=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent',{
        method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':apiKey},
        body:JSON.stringify({contents:[{role:'user',parts:[{text:prompt}]}],generationConfig:{temperature:0.7,maxOutputTokens:40}}),
        signal:AbortSignal.timeout(7000)
      });
      if(response.ok){
        const data=await response.json();
        const headline=(data.candidates||[]).flatMap(x=>x.content&&x.content.parts||[]).map(x=>x.text||'').join(' ').trim().replace(/[\r\n]+/g,' ').slice(0,90);
        if(headline) ad.headline=headline;
      }
    }
    setSetting('featured_ad',JSON.stringify(ad));
  } catch(e) { console.error('Featured ad Gemini:',e.message); }
  finally { featuredAdJob=false; }
}

const markupsMap = () => Object.fromEntries(TERMS.map(t => [t, markupFor(t)]));
const shape = p => {
  let im = [], vs = [];
  try { im = JSON.parse(p.images || '[]'); } catch (_) {} try { vs = JSON.parse(p.variants || '[]'); } catch (_) {}
  if (!im.length && p.image) im = [p.image];
  let out = { ...p, images: im, variants: vs };
  const today = new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);
  if (p.old_price > 0 && p.sale_until && p.sale_until < today) out = { ...out, price: p.old_price, old_price: 0, sale_until: '', ...(p.old_price_usd > 0 ? { price_usd: p.old_price_usd, old_price_usd: 0 } : {}) }; // aksiya tugagan
  return out;
};
const dataKey = crypto.createHash('sha256').update(process.env.DATA_KEY || ('mandarin|' + (process.env.BOT_TOKEN || 'local'))).digest();
const enc = t => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', dataKey, iv), e = Buffer.concat([c.update(String(t), 'utf8'), c.final()]); return [iv, c.getAuthTag(), e].map(x => x.toString('base64')).join('.'); };
const dec = v => { try { const [iv, tag, e] = String(v).split('.').map(x => Buffer.from(x, 'base64')); const d = crypto.createDecipheriv('aes-256-gcm', dataKey, iv); d.setAuthTag(tag); return Buffer.concat([d.update(e), d.final()]).toString('utf8'); } catch (_) { return ''; } };
const normPass = v => String(v || '').toUpperCase().replace(/[АВСЕКМНОРТХУ]/g, c => ({ 'А': 'A', 'В': 'B', 'С': 'C', 'Е': 'E', 'К': 'K', 'М': 'M', 'Н': 'H', 'О': 'O', 'Р': 'P', 'Т': 'T', 'Х': 'X', 'У': 'Y' })[c]).replace(/[^A-Z0-9]/g, '').slice(0, 12);
const passOk = s => /^[A-Z0-9]{7,12}$/.test(s) && (s.match(/\d/g) || []).length >= 6;
const luhn = n => { let x = 0, a = false; for (let i = n.length - 1; i >= 0; i--) { let d = +n[i]; if (a) { d *= 2; if (d > 9) d -= 9; } x += d; a = !a; } return x % 10 === 0; };
const STATUSES = ['new', 'review', 'approved', 'preparing', 'shipping', 'delivered', 'rejected'];
const STATUS_UZ = { new: 'Yangi', review: 'Ko‘rib chiqilmoqda', approved: 'Tasdiqlandi', preparing: 'Tayyorlanmoqda', shipping: 'Yo‘lda', delivered: 'Topshirildi', rejected: 'Rad etildi' };
const PHONE_RE = /^[+\d\s()-]{9,20}$/;

/* ---------- Rollar: Render sozlamasi + admin paneldan qo‘shilgan xodimlar ---------- */
const envIds = k => (process.env[k] || '').split(',').map(x => x.trim()).filter(Boolean);
const dbIds = role => { try { return db.prepare('SELECT telegram_id id FROM staff_users WHERE role=?').all(role).map(r => String(r.id)); } catch (_) { return []; } };
const adminIds = () => [...new Set([...envIds('ADMIN_IDS'), ...dbIds('admin')])];
const safeEqual = (a, b) => {
  const aa = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
};

/* ---------- Auth ---------- */
function verifyTelegram(raw) {
  if (!process.env.BOT_TOKEN || !raw) return null;
  try {
    const params = new URLSearchParams(raw);
    const hash = params.get('hash');
    if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return null;
    params.delete('hash');
    const check = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, v]) => k + '=' + v).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(process.env.BOT_TOKEN).digest();
    const calculated = crypto.createHmac('sha256', secret).update(check).digest('hex');
    if (!safeEqual(hash.toLowerCase(), calculated)) return null;
    const authDate = Number(params.get('auth_date'));
    if (!Number.isFinite(authDate) || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
    const user = JSON.parse(params.get('user') || 'null');
    return user && user.id ? user : null;
  } catch (_) { return null; }
}
const adminSecret = () => String(process.env.ADMIN_PASSWORD) + '|' + (process.env.BOT_TOKEN || 'mandarin-admin');
function webAdminToken(exp) {
  return String(exp) + '.' + crypto.createHmac('sha256', adminSecret()).update(String(exp)).digest('hex');
}
function validWebAdmin(token) {
  if (!process.env.ADMIN_PASSWORD || !token) return false;
  const parts = String(token).split('.');
  if (parts.length !== 2) return false;
  const exp = Number(parts[0]);
  if (!Number.isFinite(exp) || exp < Date.now() || exp > Date.now() + 13 * 60 * 60 * 1000) return false;
  return safeEqual(parts[1], webAdminToken(exp).split('.')[1]);
}
const bearerOf = req => (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
function auth(req, res, next) {
  const user = verifyTelegram(req.get('X-Telegram-Init-Data'));
  if (user) {
    req.user = user; req.authType = 'telegram';
    try { db.prepare('INSERT INTO users(telegram_id,name,username) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET name=excluded.name, username=excluded.username').run(String(user.id), String(user.first_name || '').slice(0, 80), String(user.username || '').slice(0, 40)); } catch (_) {}
    return next();
  }
  if (validWebAdmin(bearerOf(req))) { req.user = { id: 'web-admin' }; req.authType = 'web'; return next(); }
  return res.status(401).json({ error: 'Telegram ichidan oching yoki admin sifatida kiring.' });
}
function admin(req, res, next) {
  if (req.authType === 'web' && validWebAdmin(bearerOf(req))) return next();
  if (req.authType === 'telegram' && adminIds().includes(String(req.user.id))) return next();
  return res.status(403).json({ error: 'Admin huquqi yo‘q.' });
}

const staffIds = () => [...new Set([...adminIds(), ...envIds('MANAGER_IDS'), ...dbIds('manager')])];
const cashierIds = () => [...new Set([...envIds('CASHIER_IDS'), ...dbIds('cashier')])];
const roleOf = req => req.authType === 'web' ? 'admin' : adminIds().includes(String(req.user && req.user.id)) ? 'admin' : staffIds().includes(String(req.user && req.user.id)) ? 'manager' : cashierIds().includes(String(req.user && req.user.id)) ? 'cashier' : '';
function staff(req, res, next) { if (req.authType === 'telegram' && staffIds().includes(String(req.user.id))) return next(); return admin(req, res, next); }
function cashier(req, res, next) { if (req.authType === 'telegram' && cashierIds().includes(String(req.user.id))) return next(); return staff(req, res, next); }
// parol tanlashdan himoya: 15 daqiqada 8 ta urinish
const attempts = new Map();
function loginLimit(req, res, next) {
  const ip = req.ip, now = Date.now(), a = attempts.get(ip) || { n: 0, t: now };
  if (now - a.t > 15 * 60 * 1000) { a.n = 0; a.t = now; }
  if (a.n >= 8) return res.status(429).json({ error: 'Juda ko‘p urinish. 15 daqiqadan keyin qayta urining.' });
  a.n++; attempts.set(ip, a); req.attempt = a; next();
}

/* ---------- Telegram bot (xabarnomalar uchun) ---------- */
let bot = null, botUser = '';
const notify = (chatId, text) => { if (bot && chatId && /^-?\d+$/.test(String(chatId))) bot.sendMessage(chatId, text).catch(e => console.error('Notify:', e.message)); };
const money = n => Number(n).toLocaleString('ru-RU') + ' so‘m';
const SUPPORT_PHONE = process.env.SUPPORT_PHONE || '+998 91 623 56 55';
const groupId = () => getSetting('group_chat_id') || process.env.GROUP_CHAT_ID || '';
function appCard(id) { // xodimlar va guruhga boradigan ariza matni
  const a = db.prepare('SELECT a.*, p.name pname, COALESCE(u.risky,0) risky FROM applications a LEFT JOIN products p ON p.id=a.product_id LEFT JOIN users u ON u.telegram_id=a.telegram_id WHERE a.id=?').get(id);
  if (!a) return '';
  const cash = a.pay_type === 'cash';
  let items = []; try { items = a.items_json ? JSON.parse(a.items_json) : []; } catch (_) {}
  const itemText = items.length ? items.map((x,i) => (i+1)+'. '+x.name+(x.variant?' ('+x.variant+')':'')+' × '+x.qty+' — '+money(x.unit_price*x.qty)).join('\n') : (a.pname || '') + (a.variant ? ' (' + a.variant + ')' : '');
  return (cash ? '💵 NAXT buyurtma #' : '💳 NASIYA ariza #') + a.id + (a.risky ? '\n⚠️ ISHONCHSIZ deb belgilangan mijoz!' : '') +
    '\n👤 ' + a.customer + '\n📞 ' + a.phone + '\n' +
    (a.delivery === 'delivery' ? '🚚 Yetkazish: ' + a.address + (a.geo ? ' 📍 https://maps.google.com/?q=' + a.geo : '') : '🏪 Filial: ' + (a.branch || 'do‘kon')) +
    '\n📦 Mahsulotlar:\n' + itemText + '\n🧾 Umumiy: ' + money(a.total) + (a.promo ? ' (🎟 ' + a.promo + ')' : '') +
    (cash ? '' : '\n🗓 ' + a.months + ' oy · avans ' + money(a.down) + '\n💳 Oyiga ' + money(a.monthly) + ' (nasiya jami ' + money(a.total) + ')') +
    (a.status !== 'new' ? '\n📌 Holat: ' + STATUS_UZ[a.status] : '');
}
const appKb = id => ({ inline_keyboard: [[{ text: '✅ Tasdiqlash', callback_data: 'ap:' + id + ':approved' }, { text: '❌ Rad etish', callback_data: 'ap:' + id + ':rejected' }]] });
function sendAppCard(id, onlyGroup) { // xodimlarga (DM) va guruhga
  if (!bot) return false;
  const text = appCard(id), g = String(groupId());
  if (!text) return false;
  const to = onlyGroup ? [g] : [...new Set([...staffIds(), g])];
  for (const c of to) if (c && /^-?\d+$/.test(c)) bot.sendMessage(c, text, { reply_markup: appKb(id), disable_web_page_preview: true }).catch(e => console.error('Card:', e.message));
  return Boolean(g);
}

let PDFDocument = null;
try { PDFDocument = require('pdfkit'); } catch (_) { console.warn('pdfkit o‘rnatilmagan — shartnoma PDF yuborilmaydi (package.json ni yangilang).'); }
const CY = { а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'yo', ж: 'j', з: 'z', и: 'i', й: 'y', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'sh', ъ: "'", ы: 'i', ь: '', э: 'e', ю: 'yu', я: 'ya', ў: "o'", қ: 'q', ғ: "g'", ҳ: 'h' };
const asc = v => String(v == null ? '' : v).replace(/[‘’ʻʼ`´]/g, "'").replace(/[А-Яа-яЁёЎўҚқҒғҲҳ]/g, c => { const l = CY[c.toLowerCase()]; return l === undefined ? '?' : c === c.toLowerCase() ? l : l.charAt(0).toUpperCase() + l.slice(1); }).replace(/[^\x20-\x7E\n]/g, '');
function makeContract(a) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 50 }), chunks = [];
    doc.on('data', c => chunks.push(c)); doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject);
    const M = n => asc(Number(n).toLocaleString('ru-RU').replace(/\s/g, ' ') + " so'm"), now = new Date(Date.now() + 5 * 3600 * 1000);
    const d2 = d => ('0' + d.getUTCDate()).slice(-2) + '.' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '.' + d.getUTCFullYear();
    const co = asc(getSetting('company') || 'KALIBR MOBILE'), price = a.total + a.down;
    doc.font('Helvetica-Bold').fontSize(16).text('NASIYA SHARTNOMASI № ' + a.id, { align: 'center' }).moveDown(0.3);
    doc.font('Helvetica').fontSize(10).text('Sana: ' + d2(now), { align: 'center' }).moveDown();
    doc.fontSize(11).font('Helvetica-Bold').text('1. Tomonlar').font('Helvetica');
    doc.text('Sotuvchi: ' + co + (getSetting('contact_phone') ? ', tel: ' + asc(getSetting('contact_phone')) : '') + (getSetting('contact_address') ? ', manzil: ' + asc(getSetting('contact_address')) : ''));
    doc.text('Xaridor: ' + asc(a.customer) + ', tel: ' + asc(a.phone) + (a.delivery === 'delivery' ? ', yetkazish manzili: ' + asc(a.address) : ', olib ketish filiali: ' + asc(a.branch || 'dokon'))).moveDown();
    doc.font('Helvetica-Bold').text('2. Shartnoma predmeti va narx').font('Helvetica');
    let contractItems=[];try{contractItems=a.items_json?JSON.parse(a.items_json):[];}catch(_){} 
    if(contractItems.length) contractItems.forEach((x,i)=>doc.text((i+1)+'. '+asc(x.name)+(x.variant?' ('+asc(x.variant)+')':'')+' × '+x.qty+' — '+M(x.unit_price*x.qty)));
    else doc.text('Tovar: ' + asc(a.pname) + (a.variant ? ' (' + asc(a.variant) + ')' : '') + '.');
    doc.text('Boshlangich tolov (avans): ' + M(a.down) + (a.trade_model ? " (shundan eski telefon '" + asc(a.trade_model) + "' ~ " + M(a.trade_value) + ')' : '') + '.');
    doc.text('Muddat: ' + a.months + ' oy. Oylik tolov: ' + M(a.monthly) + '. Nasiya bo\'yicha jami: ' + M(a.total) + '. Umumiy qiymat: ' + M(price) + '.').moveDown();
    doc.font('Helvetica-Bold').text('3. Tolov jadvali').font('Helvetica');
    const st = a.approved_at ? new Date(new Date(a.approved_at.replace(' ', 'T') + 'Z').getTime() + 5 * 3600 * 1000) : now;
    for (let i = 1; i <= a.months; i++) { const x = new Date(Date.UTC(st.getUTCFullYear(), st.getUTCMonth() + i, Math.min(st.getUTCDate(), 28))); doc.text(i + '. ' + d2(x) + ' — ' + M(a.monthly)); }
    doc.moveDown().font('Helvetica-Bold').text('4. Tomonlarning majburiyatlari').font('Helvetica');
    ['Sotuvchi tovarni Xaridorga topshiradi, Xaridor esa tolovlarni yuqoridagi jadval boyicha oz vaqtida amalga oshiradi.',
      'Xaridor tovarni topshirilgan paytdan boshlab saqlash va ehtiyot qilish uchun javobgar.',
      'Tolov kechiktirilgan taqdirda tomonlar kelishuviga muvofiq choralar korilishi mumkin.',
      'Shartnoma shartlari ozgartirilsa, tomonlarning yozma yoki elektron roziligi talab etiladi.'].forEach((t, i) => doc.text('4.' + (i + 1) + '. ' + t));
    doc.moveDown(2).text('Sotuvchi: ______________________            Xaridor: ______________________');
    doc.end();
  });
}
async function sendContract(id, extraTo, onlyIfNew) {
  if (process.env.CONTRACT_SENDING_ENABLED !== 'true') return false;
  if (!bot || !PDFDocument) return false;
  const a = db.prepare('SELECT a.*, p.name pname FROM applications a LEFT JOIN products p ON p.id=a.product_id WHERE a.id=?').get(id);
  if (!a || a.pay_type !== 'installment' || (onlyIfNew && a.contract_sent)) return false;
  const buf = await makeContract(a), fo = { filename: 'shartnoma-' + a.id + '.pdf', contentType: 'application/pdf' };
  let ok = false;
  for (const t of (extraTo ? [String(extraTo)] : [a.telegram_id, ...staffIds()])) {
    try { await bot.sendDocument(t, buf, { caption: t === a.telegram_id ? '📄 Nasiya shartnomangiz (#' + a.id + '). Iltimos, o‘qib chiqing.' : '📄 Shartnoma #' + a.id + ' — ' + a.customer }, fo); ok = true; } catch (e) { console.error('Contract:', e.message); }
  }
  if (ok && !extraTo) db.prepare("UPDATE applications SET contract_sent=datetime('now') WHERE id=?").run(id);
  return ok;
}
const audit = (req, text) => { try { const u = req.user || {}; db.prepare('INSERT INTO audit(actor,role,text) VALUES(?,?,?)').run(req.authType === 'web' ? 'Veb-admin' : [u.first_name, u.username ? '@' + u.username : ''].filter(Boolean).join(' ') + ' (' + u.id + ')', roleOf(req), text); } catch (_) {} };
app.use((req, res, next) => { // admin amallari tarixi + tasdiqlanganda shartnoma
  if (req.method !== 'GET' && req.path.startsWith('/api/admin/') && !/\/(login|upload|backup)$/.test(req.path)) res.on('finish', () => {
    if (res.statusCode >= 400 || !req.user) return;
    const b = req.body || {}, m = req.path.match(/\/(applications|products|customers)\/(\d+)/), id = m && m[2];
    let t = req.method + ' ' + req.path;
    if (m && m[1] === 'applications') t = req.method === 'DELETE' ? 'Ariza #' + id + ' o‘chirildi' : /\/to-group$/.test(req.path) ? 'Ariza #' + id + ': guruhga yuborildi' : /\/payments$/.test(req.path) ? 'Ariza #' + id + ': to‘lov qabul qilindi ' + money(b.amount) : /\/contract$/.test(req.path) ? 'Ariza #' + id + ': shartnoma yuborildi' : 'Ariza #' + id + ': ' + (STATUS_UZ[b.status] || b.status) + (b.note ? ' · izoh: ' + String(b.note).slice(0, 60) : '');
    else if (m && m[1] === 'products') t = req.method === 'DELETE' ? 'Telefon #' + id + ' o‘chirildi' : 'Telefon #' + id + ' o‘zgartirildi' + (b.name ? ' (' + String(b.name).slice(0, 40) + ')' : '');
    else if (m && m[1] === 'customers') t = 'Mijoz ' + id + ': ' + (b.risky ? 'ishonchsiz' : 'oddiy') + (b.note ? ' · izoh' : '');
    else if (/\/products$/.test(req.path)) t = 'Telefon qo‘shildi: ' + String(b.name || '').slice(0, 40);
    else if (/\/settings$/.test(req.path)) t = 'Sozlamalar o‘zgardi: ' + Object.keys(b).join(', ').slice(0, 80);
    else if (/\/broadcast$/.test(req.path)) t = 'Hammaga xabar yuborildi: ' + String(b.text || '').slice(0, 50);
    else if (/\/export$/.test(req.path)) t = 'CSV yuklab olindi';
    else if (/\/export-payments$/.test(req.path)) t = 'To‘lovlar CSV yuklab olindi';
    else if (/\/group-test$/.test(req.path)) t = 'Guruhga test xabar yuborildi';
    else if (req.method === 'DELETE' && /\/payments\/\d+$/.test(req.path)) t = 'To‘lov #' + req.path.split('/').pop() + ' bekor qilindi';
    else if (/\/channels(\/-?\d+)?$/.test(req.path)) t = req.method === 'DELETE' ? 'Kanal olib tashlandi: ' + req.path.split('/').pop() : 'Kanal qo‘shildi: ' + String(b.id);
    else if (/\/staff(\/\d+)?$/.test(req.path)) t = req.method === 'DELETE' ? 'Xodim ' + req.path.split('/').pop() + ' olib tashlandi' : 'Xodim qo‘shildi: ' + String(b.id) + ' (' + String(b.role) + ')';
    else if (req.method === 'DELETE' && /\/applications$/.test(req.path)) t = 'Rad etilgan arizalar o‘chirildi';
    audit(req, t);
    if (m && m[1] === 'applications' && req.method === 'PATCH' && b.status === 'approved') sendContract(Number(id), null, true).catch(e => console.error('Contract:', e.message));
  });
  next();
});
function debtInfo(a) {
  const paid = db.prepare('SELECT COALESCE(SUM(amount),0) s FROM payments WHERE app_id=?').get(a.id).s, left = Math.max(0, a.total - paid);
  const now = new Date(Date.now() + 5 * 3600 * 1000), st = new Date(new Date(a.approved_at.replace(' ', 'T') + 'Z').getTime() + 5 * 3600 * 1000);
  const dueDate = i => new Date(Date.UTC(st.getUTCFullYear(), st.getUTCMonth() + i, Math.min(st.getUTCDate(), 28)));
  let n = 0; while (n < a.months && dueDate(n + 1) <= now) n++;
  const overdue = Math.max(0, Math.min(a.total, n * a.monthly) - paid), kd = dueDate(Math.min(a.months, Math.floor(paid / a.monthly) + 1));
  const f = d => ('0' + d.getUTCDate()).slice(-2) + '.' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '.' + d.getUTCFullYear();
  return { paid, left, overdue, days: overdue > 0 ? Math.max(1, Math.floor((now - kd) / 864e5)) : 0, next: left > 0 ? f(kd) : '' };
}
const payInfo = a => { if (a.pay_type !== 'installment' || !a.approved_at || !a.months || !a.monthly) return {}; const d = debtInfo(a); return { paid: d.paid, left: d.left, overdue: d.overdue, od_days: d.days, next_due: d.next }; };
const limitFor = uid => { const u = db.prepare('SELECT credit_limit FROM users WHERE telegram_id=?').get(String(uid)); return u && u.credit_limit > 0 ? u.credit_limit : Number(getSetting('default_limit', '0')); };
const usedCredit = uid => { let s = 0; for (const a of db.prepare("SELECT * FROM applications WHERE telegram_id=? AND pay_type='installment' AND status IN ('new','review','approved','preparing','shipping','delivered')").all(String(uid))) s += a.approved_at ? debtInfo(a).left : a.total; return s; };
function notifyAll(ids, text) { if (bot) (async () => { for (const id of ids) { await sendUser(id, text, appBtn()); await new Promise(r => setTimeout(r, 70)); } })(); }
function productHooks(prev, now) { // telefon qaytdi / narx tushdi xabarlari
  if (!bot) return;
  if (prev.stock < 1 && now.stock > 0) {
    const ids = db.prepare('SELECT telegram_id id FROM notify_me WHERE product_id=?').all(now.id).map(r => r.id);
    db.prepare('DELETE FROM notify_me WHERE product_id=?').run(now.id);
    notifyAll(ids, '🔔 ' + now.name + ' omborga keldi!\n' + money(now.price) + ' dan.');
  }
  if (now.price < prev.price) {
    const ids = db.prepare('SELECT telegram_id id FROM favorites WHERE product_id=?').all(now.id).map(r => r.id).slice(0, 300);
    notifyAll(ids, '📉 Narx tushdi!\n📱 ' + now.name + '\n' + money(prev.price) + ' → ' + money(now.price) + '\n12 oy: ' + money(Math.ceil(now.price * (1 + markupFor(12) / 100) / 12)) + '/oy');
  }
}
async function runOverdue() { // muddati o‘tgan to‘lov eslatmasi (3 kunda bir marta)
  const t = new Date(Date.now() + 5 * 3600 * 1000);
  if (!bot || t.getUTCHours() < 10 || t.getUTCHours() >= 20) return;
  const today = t.toISOString().slice(0, 10);
  const apps = db.prepare("SELECT * FROM applications WHERE status IN ('approved','preparing','shipping','delivered') AND pay_type='installment' AND months>0 AND approved_at!='' AND (last_overdue_remind='' OR julianday(?)-julianday(last_overdue_remind)>=3)").all(today);
  for (const a of apps) {
    const d = debtInfo(a);
    if (d.overdue <= 0) continue;
    await sendUser(a.telegram_id, '⚠️ To‘lov muddati o‘tgan.\n💳 To‘lashingiz kerak: ' + money(d.overdue) + '\nQolgan jami: ' + money(d.left) + '\nIltimos, imkon qadar tezroq to‘lang yoki biz bilan bog‘laning.');
    db.prepare('UPDATE applications SET last_overdue_remind=? WHERE id=?').run(today, a.id);
    await new Promise(r => setTimeout(r, 80));
  }
}
async function sendUser(id, text, markup) {
  try { await bot.sendMessage(id, text, markup ? { reply_markup: markup } : {}); return true; }
  catch (e) { if (/403|blocked|deactivated|chat not found/i.test(e.message)) db.prepare('UPDATE users SET blocked=1 WHERE telegram_id=?').run(String(id)); return false; }
}
const appBtn = () => ({ inline_keyboard: [[{ text: '📱 Ilovani ochish', web_app: { url: process.env.WEBAPP_URL } }]] });
/* ---------- Zaxira nusxa (Telegram orqali saqlash va tiklash) ---------- */
const makeBackup = () => JSON.stringify({ v: 1, at: new Date().toISOString(), products: db.prepare('SELECT * FROM products').all(), applications: db.prepare('SELECT * FROM applications').all(), settings: db.prepare('SELECT * FROM settings').all(), images: db.prepare('SELECT * FROM images').all(), users: db.prepare('SELECT * FROM users').all(), favorites: db.prepare('SELECT * FROM favorites').all(), payments: db.prepare('SELECT * FROM payments').all(), notify_me: db.prepare('SELECT * FROM notify_me').all(), staff_users: db.prepare('SELECT * FROM staff_users').all() });
const insertRows = (table, rows) => {
  const cols = db.prepare('PRAGMA table_info(' + table + ')').all().map(c => c.name);
  for (const r of rows) {
    const k = Object.keys(r).filter(x => cols.includes(x));
    if (k.length) db.prepare('INSERT INTO ' + table + '(' + k.join(',') + ') VALUES(' + k.map(() => '?').join(',') + ')').run(...k.map(x => r[x]));
  }
};
const restoreBackup = db.transaction(data => {
  if (!data || !Array.isArray(data.products) || !Array.isArray(data.applications) || !Array.isArray(data.settings)) throw new Error('Zaxira fayli noto‘g‘ri.');
  db.exec('DELETE FROM applications; DELETE FROM products; DELETE FROM settings; DELETE FROM images; DELETE FROM users; DELETE FROM favorites; DELETE FROM payments; DELETE FROM notify_me;');
  insertRows('products', data.products); insertRows('applications', data.applications); insertRows('settings', data.settings); insertRows('images', data.images || []); insertRows('users', data.users || []); insertRows('favorites', data.favorites || []); insertRows('payments', data.payments || []); insertRows('notify_me', data.notify_me || []); if (data.staff_users) { db.exec('DELETE FROM staff_users'); insertRows('staff_users', data.staff_users); }
  if (!db.prepare('SELECT 1 FROM settings WHERE key=?').get('markup')) setSetting('markup', '50');
});
async function sendBackup() {
  if (!bot || !adminIds().length) return false;
  const buf = Buffer.from(makeBackup());
  const name = 'kalibr-mobile-zaxira-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.json';
  let ok = false;
  for (const id of adminIds()) {
    try {
      const old = getSetting('bk_' + id);
      // Avval yangi nusxani muvaffaqiyatli yuboramiz va pin qilamiz; eski nusxa shundan keyingina o‘chiriladi.
      const m = await bot.sendDocument(id, buf, { caption: '💾 Yangi zaxira nusxa. Eski nusxa yangisi saqlangandan keyin almashtiriladi.', disable_notification: true }, { filename: name, contentType: 'application/json' });
      await bot.pinChatMessage(id, m.message_id, { disable_notification: true }).catch(() => {});
      setSetting('bk_' + id, m.message_id);
      if (old && Number(old) !== Number(m.message_id)) await bot.deleteMessage(id, Number(old)).catch(() => {});
      ok = true;
    } catch (e) { console.error('Backup:', e.message); }
  }
  return ok;
}
let bkTimer = null;
app.use((req, res, next) => { // har o‘zgarishdan 1 daqiqa keyin avtomatik zaxira
  if (req.method !== 'GET' && !/^\/api\/(admin\/(login|backup)|favorites)/.test(req.path)) res.on('finish', () => { if (res.statusCode < 400 && bot) { clearTimeout(bkTimer); bkTimer = setTimeout(sendBackup, 60000); } });
  next();
});

/* ---------- Public API ---------- */
app.get('/api/admin/diagnostics', auth, admin, (req,res)=>{
  const counts={};
  for(const table of ['products','applications','users','product_views','staff_users']) {
    try { counts[table]=db.prepare('SELECT COUNT(*) n FROM '+table).get().n; } catch(e) { counts[table]=null; }
  }
  let pinnedBackup=false;
  res.json({database:{configured:!!process.env.DB_PATH,path:process.env.DB_PATH||path.join(__dirname,'mandarin.db'),persistentDiskRecommended:!process.env.DB_PATH,counts},bot:{connected:!!bot,username:botUser||null},backup:{lastMessageIds:adminIds().map(id=>({admin:id,message_id:getSetting('bk_'+id)||null}))},broadcast:{activeJobs:broadcastJobs.size}});
});
app.get('/health', (_, res) => res.json({ ok: true }));
app.get('/api/config', (_, res) => res.json({ webAdminEnabled: Boolean(process.env.ADMIN_PASSWORD), admin_logo: getSetting('admin_logo') || '' }));

// AI Trade-in: suratdan telefon modelini va tashqi holatini tahlil qilish
app.post('/api/tradein/analyze', auth, async (req, res) => {
  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return res.status(503).json({ error: 'AI hozir ulanmagan. Admin GEMINI_API_KEY ni Render Environment ga kiritsin.' });
    const image = String(req.body && req.body.image || '');
    const mimeType = String(req.body && req.body.mimeType || '');
    const knownModel = String(req.body && req.body.model || '').trim().slice(0, 100);
    if (!image || image.length > 7 * 1024 * 1024) return res.status(400).json({ error: 'Telefon rasmini yuboring (hajmi 5 MB dan oshmasin).' });
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) return res.status(400).json({ error: 'Faqat JPG, PNG yoki WEBP rasm yuboring.' });
    const cleanImage = image.replace(/^data:image\/(?:jpeg|png|webp);base64,/, '');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleanImage)) return res.status(400).json({ error: 'Rasm formati noto‘g‘ri.' });
    const prompt = [
      'Sen O‘zbekiston telefon bozorini hisobga oladigan trade-in mutaxassisisan.',
      'Rasm va mijoz bergan modeldan telefon modelini aniqlashga harakat qil. Faqat ko‘rinadigan dalillarga tayan.',
      'Tashqi holatini qisqa bahola. Batareya, IMEI, ichki nosozlik va original ekanini rasmga qarab tasdiqlama.',
      'Taxminiy trade-in narxini O‘zbekiston so‘mida MIN va MAX oralig‘ida ber. Narxni faqat modelni yetarlicha aniqlagan bo‘lsang taxmin qil; model noma’lum bo‘lsa min va max qiymatlarini null qil. Xotira hajmi yoki bozor narxi noaniq bo‘lsa diapazonni kengroq qil.',
      'Juda qisqa javob qaytar. JSON: {"model":"...","confidence":"yuqori/o‘rta/past","condition":"a’lo/yaxshi/o‘rtacha/yomon","visible_issues":["eng ko‘pi 2 ta qisqa nuqta"],"estimated_price_min":0,"estimated_price_max":0,"summary":"1 jumla"}. Narx raqam bo‘lsin, so‘m belgisisiz. Boshqa maydon qo‘shma.',
      'Bu faqat surat bo‘yicha taxmin. Yakuniy narx ustaxona tekshiruvidan keyin belgilanadi.',
      knownModel ? 'Mijoz aytgan model: ' + knownModel + '. Rasm bilan solishtir, mos kelmasa ogohlantir.' : ''
    ].filter(Boolean).join('\\n');
    const models = [process.env.GEMINI_MODEL || 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];
    const requestBody = {
      contents: [{ role: 'user', parts: [{ text: prompt }, { inlineData: { mimeType, data: cleanImage } }] }],
      generationConfig: { temperature: 0.2, responseMimeType: 'application/json' }
    };
    let payload = {}, upstream = null, lastStatus = 0;
    for (const model of [...new Set(models)]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        upstream = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(45000)
        });
        payload = await upstream.json().catch(() => ({}));
        lastStatus = upstream.status;
        if (upstream.ok) break;
        if (upstream.status !== 503 && upstream.status !== 429) break;
        if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 1500));
      }
      if (upstream && upstream.ok) break;
      if (lastStatus !== 503 && lastStatus !== 429) break;
    }
    if (!upstream || !upstream.ok) {
      console.error('Gemini trade-in error:', lastStatus, JSON.stringify(payload).slice(0, 800));
      return res.status(502).json({ error: lastStatus === 503 || lastStatus === 429 ? 'AI serveri band. Birozdan keyin qayta urinib ko‘ring.' : 'AI tahlilida xatolik. Rasmni qayta yuboring.' });
    }
    const answer = (payload.candidates || []).flatMap(x => x.content && x.content.parts || []).map(x => x.text || '').join('').trim();
    if (!answer) return res.status(502).json({ error: 'AI javob qaytarmadi. Boshqa rasm yuboring.' });
    let result;
    try { result = JSON.parse(answer.replace(/^\`\`\`json\s*/i, '').replace(/\`\`\`$/, '')); }
    catch (_) { return res.status(502).json({ error: 'AI javobini o‘qib bo‘lmadi. Qayta urinib ko‘ring.' }); }
    res.json({ ok: true, analysis: result, note: 'Taxminiy narx. Yakuniy summa telefon tekshiruvidan keyin belgilanadi.' });
  } catch (e) {
    console.error('Trade-in:', e.message);
    res.status(502).json({ error: 'AI xizmatiga ulanib bo‘lmadi. Keyinroq urinib ko‘ring.' });
  }
});


app.post('/api/admin/login', loginLimit, (req, res) => {
  const password = String(req.body && req.body.password || '');
  if (!process.env.ADMIN_PASSWORD) return res.status(503).json({ error: 'Render Environment’da ADMIN_PASSWORD sozlanmagan.' });
  if (!safeEqual(password, process.env.ADMIN_PASSWORD)) return res.status(401).json({ error: 'Parol noto‘g‘ri.' });
  req.attempt.n = 0;
  res.json({ token: webAdminToken(Date.now() + 12 * 60 * 60 * 1000), expiresIn: 43200 });
});


const aiChatHits = new Map();
app.post('/api/ai-chat', auth, async (req, res) => {
  try {
    if (req.authType !== 'telegram') return res.status(401).json({ error: 'Chat uchun Telegram ilovasidan kiring.' });
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return res.status(503).json({ error: 'AI yordamchi hozir ulanmagan. Adminga murojaat qiling.' });
    const uid = String(req.user.id), question = String(req.body && req.body.message || '').trim().slice(0, 1000);
    if (question.length < 2) return res.status(400).json({ error: 'Savolingizni yozing.' });
    const now = Date.now(), hits = (aiChatHits.get(uid) || []).filter(t => now - t < 60000);
    if (hits.length >= 10) return res.status(429).json({ error: 'Biroz kuting, keyin yana yozing.' });
    hits.push(now); aiChatHits.set(uid, hits);
    const products = db.prepare("SELECT id,name,price,stock,category,variants FROM products WHERE active=1 ORDER BY id DESC LIMIT 150").all().map(p => {
      let variants=[]; try { variants=JSON.parse(p.variants||'[]'); } catch (_) {}
      return { id:p.id, name:p.name, price:p.price, stock:p.stock, category:p.category, variants:variants.map(v=>({name:v.name,price:v.price,stock:v.stock})) };
    });
    const context = {
      store:'KALIBR MOBILE, O‘zbekiston',
      products,
      installment_months: TERMS,
      markups_percent: markupsMap(),
      info: { installment:getSetting('info_installment'), delivery:getSetting('info_delivery'), about:getSetting('info_about') },
      contact: { phone:getSetting('contact_phone')||SUPPORT_PHONE, telegram:getSetting('contact_telegram'), address:getSetting('contact_address'), hours:getSetting('contact_hours') },
      branches:getBranches()
    };
    const prompt = [
      'Sen KALIBR MOBILE telefon do‘konining ilova ichidagi sotuv maslahatchisisan. Faqat o‘zbek tilida, sodda, qisqa va muloyim javob ber.',
      'Faqat berilgan JSON bazadagi mahsulot, narx, qoldiq, muddat, ustama va do‘kon ma’lumotlariga tayangan holda javob ber. Narxlarni so‘mda formatla. Nasiya oylik to‘lovini narx*(1+ustama/100)/oy formulasi bilan hisobla, taxminiy bo‘lsa shunday de.',
      'Bazadan topilmagan model/narx, aksiya, kafolat, yetkazish sharti yoki mavjudlikni o‘ylab topma. Javob aniq bo‘lmasa yoki shikoyat, qaytarish, to‘lov, shaxsiy ma’lumot, operator so‘ralsa, human=true qil va mijozga operatorga yo‘naltirayotganingni ayt.',
      'Mijozdan pasport, karta raqami, SMS-kod yoki maxfiy ma’lumot so‘rama. Faqat kerakli bitta aniqlashtiruvchi savol ber.',
      'Faqat JSON qaytar: {"reply":"mijozga 1-4 jumla","human":false}. Boshqa matn yo‘q.',
      'Do‘kon bazasi: '+JSON.stringify(context),
      'Mijoz savoli: '+question
    ].join('\n');
    const models=[process.env.GEMINI_MODEL||'gemini-3.8-flash','gemini-3.5-flash-lite'];
    let payload={}, upstream=null, status=0;
    for(const model of [...new Set(models)]){
      for(let attempt=0;attempt<2;attempt++){
        upstream=await fetch('https://generativelanguage.googleapis.com/v1beta/models/'+encodeURIComponent(model)+':generateContent',{
          method:'POST',headers:{'Content-Type':'application/json','x-goog-api-key':apiKey},
          body:JSON.stringify({contents:[{role:'user',parts:[{text:prompt}]}],generationConfig:{temperature:0.25,responseMimeType:'application/json'}}),
          signal:AbortSignal.timeout(30000)
        });
        payload=await upstream.json().catch(()=>({}));status=upstream.status;
        if(upstream.ok)break;
        if(status!==503&&status!==429)break;
        if(attempt===0)await new Promise(r=>setTimeout(r,1200));
      }
      if(upstream&&upstream.ok)break;
      if(status!==503&&status!==429)break;
    }
    if(!upstream||!upstream.ok){console.error('AI chat Gemini:',status,JSON.stringify(payload).slice(0,500));return res.status(502).json({error:'AI hozir javob bera olmayapti. Savolingizni adminga yuborishingiz mumkin.',human:true});}
    const raw=(payload.candidates||[]).flatMap(x=>x.content&&x.content.parts||[]).map(x=>x.text||'').join('').trim();
    let answer;try{answer=JSON.parse(raw.replace(/^```json\s*/i,'').replace(/```$/,''));}catch(_){return res.status(502).json({error:'AI javobini o‘qib bo‘lmadi. Qayta urinib ko‘ring.'});}
    let reply=String(answer.reply||'Savolingizni aniqroq yozing.').slice(0,1200), human=!!answer.human;
    if(human){
      const who=[req.user.first_name,req.user.username?'@'+req.user.username:''].filter(Boolean).join(' ')+' · ID '+uid;
      for(const id of adminIds()) {
        const m=bot ? await bot.sendMessage(id,'🆘 AI chat operatorga yo‘naltirdi\\n👤 '+who+'\\n💬 '+question+'\\n🤖 AI: '+reply+'\\n↩️ Mijozga javob berish uchun shu xabarga REPLY qiling.').catch(()=>null) : null;
        if(m) db.prepare('INSERT OR REPLACE INTO support_msgs(admin_chat,admin_msg,user_id) VALUES(?,?,?)').run(String(id),m.message_id,uid);
      }
      reply+='\n\n👨‍💼 Operatorga murojaatingiz yuborildi.';
    }
    res.json({reply,human});
  } catch(e){console.error('AI chat:',e.message);res.status(502).json({error:'Ulanishda xatolik. Birozdan keyin urinib ko‘ring.'});}
});

app.get('/api/catalog', async (_, res) => {
  const popular=popularProduct();
  let featuredAd=null;
  try { featuredAd=JSON.parse(getSetting('featured_ad','null')); } catch (_) {}
  if (popular && (!featuredAd || featuredAd.id!==popular.id || Date.now()-Number(featuredAd.updatedAt||0)>6*60*60*1000)) {
    refreshFeaturedAd(popular);
    if (featuredAd && featuredAd.id!==popular.id) featuredAd=null;
  }
  if (popular && !featuredAd) {
    let imgs=[]; try { imgs=JSON.parse(popular.images||'[]'); } catch (_) {}
    featuredAd={id:popular.id,name:popular.name,price:popular.price,price_usd:popular.price_usd||0,image:imgs[0]||popular.image||'',headline:'Ko‘pchilik tanlayotgan telefon!'};
  }
  res.json({
    products: db.prepare('SELECT p.id,p.name,p.price,p.stock,p.image,p.images,p.description,p.category,p.variants,p.old_price,p.sale_until,p.price_usd,p.old_price_usd,(SELECT COUNT(*) FROM product_views v WHERE v.product_id=p.id) AS views,(SELECT COUNT(*) FROM favorites f WHERE f.product_id=p.id) AS likes FROM products p WHERE p.active=1 ORDER BY p.id DESC').all().map(shape),
    markups: markupsMap(),
    bot: botUser,
    branches: getBranches(),
    markup: Number(getSetting('markup', '50')),
    terms: TERMS,
    contact: { phone: getSetting('contact_phone'), telegram: getSetting('contact_telegram'), address: getSetting('contact_address'), hours: getSetting('contact_hours'), instagram: getSetting('contact_instagram') },
    promo: getSetting('promo'), banners: getBanners(), featuredAd, info: { installment: getSetting('info_installment'), delivery: getSetting('info_delivery'), about: getSetting('info_about') }
  });
});

app.get('/api/me', (req, res) => {
  const user = verifyTelegram(req.get('X-Telegram-Init-Data'));
  if (!user) return res.status(401).json({ error: 'Telegram ichidan ilovani oching.' });
  const uid = String(user.id);
  const visitDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tashkent', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  db.prepare('INSERT INTO users(telegram_id,name,username) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET name=excluded.name, username=excluded.username')
    .run(uid, String(user.first_name || '').slice(0, 80), String(user.username || '').slice(0, 40));
  db.prepare('INSERT INTO app_visits(telegram_id,visit_date) VALUES(?,?) ON CONFLICT(telegram_id,visit_date) DO UPDATE SET visited_at=CURRENT_TIMESTAMP').run(uid, visitDate);
  res.json({ id: user.id, name: user.first_name || '', admin: [...staffIds(), ...cashierIds()].includes(uid), role: adminIds().includes(uid) ? 'admin' : staffIds().includes(uid) ? 'manager' : cashierIds().includes(uid) ? 'cashier' : '' });
});

const promoFor = code => {
  const c = String(code || '').trim().toUpperCase();
  if (!c) return null;
  const today = new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);
  for (const line of getSetting('promos').split('\n')) {
    const [k, pct, until, max] = line.split('|').map(x => x.trim());
    if (k && k.toUpperCase() === c) {
      const used = db.prepare('SELECT COUNT(*) c FROM applications WHERE promo=?').get(c).c, p = Number(pct);
      if ((until && until < today) || (Number(max) > 0 && used >= Number(max)) || !(p > 0 && p < 100)) return null;
      return { code: c, percent: p };
    }
  }
  return null;
};
app.get('/api/promo', (req, res) => { const r = promoFor(req.query.code); return r ? res.json(r) : res.status(404).json({ error: 'Promokod topilmadi yoki muddati tugagan.' }); });
app.post('/api/applications/cart', auth, (req, res) => {
  if (req.authType !== 'telegram') return res.status(401).json({error:'Ariza yuborish uchun Telegram ichidan oching.'});
  const uid=String(req.user.id), b=req.body||{}, cash=b.pay_type==='cash';
  const customer=String(b.customer||'').trim(), phone=String(b.phone||'').trim();
  if(customer.length<2||customer.length>100)return res.status(400).json({error:'Ism-familiyani to‘g‘ri kiriting.'});
  if(!PHONE_RE.test(phone))return res.status(400).json({error:'Telefon raqamini to‘g‘ri kiriting.'});
  const rows=db.prepare('SELECT c.product_id,c.qty,p.* FROM cart_items c JOIN products p ON p.id=c.product_id WHERE c.telegram_id=? AND p.active=1 ORDER BY c.created_at').all(uid);
  if(!rows.length)return res.status(400).json({error:'Savatcha bo‘sh.'});
  const items=[];
  for(const p of rows){if(p.stock<p.qty)return res.status(400).json({error:p.name+' uchun omborda yetarli mahsulot yo‘q.'});items.push({product_id:p.product_id,name:p.name,variant:'',qty:p.qty,unit_price:p.price});}
  const subtotal=items.reduce((n,x)=>n+x.qty*x.unit_price,0);
  let months=0,down=0,total=subtotal,monthly=0;
  if(!cash){months=Number(b.months);down=Number(b.down||0);if(!TERMS.includes(months))return res.status(400).json({error:'Nasiya muddatini tanlang.'});if(!Number.isSafeInteger(down)||down<0||down>=subtotal)return res.status(400).json({error:'Avans jami narxdan kam bo‘lishi kerak.'});total=Math.ceil((subtotal-down)*(1+markupFor(months)/100));monthly=Math.ceil(total/months);}
  const pending=db.prepare("SELECT COUNT(*) c FROM applications WHERE telegram_id=? AND status IN ('new','review')").get(uid).c;
  if(pending>=5)return res.status(429).json({error:'Sizda 5 ta ko‘rib chiqilayotgan ariza bor.'});
  if(!cash){const lim=limitFor(uid),used=lim>0?usedCredit(uid):0;if(lim>0&&used+total>lim)return res.status(400).json({error:'Nasiya limiti yetarli emas. Avansni oshiring yoki qarzni to‘lang.'});}
  const delivery=b.delivery==='delivery'?'delivery':'pickup', address=String(b.address||'').trim().slice(0,200), brs=getBranches();
  let branch='';
  if(delivery==='delivery'&&address.length<5)return res.status(400).json({error:'Yetkazish manzilini kiriting.'});
  if(delivery==='pickup'&&brs.length){const f=brs.find(x=>x.name===String(b.branch||''));if(!f)return res.status(400).json({error:'Filialni tanlang.'});branch=f.name;}
  const first=items[0];
  const tx=db.transaction(()=>{
    const r=db.prepare('INSERT INTO applications(telegram_id,customer,phone,product_id,months,down,total,monthly,pay_type,consent_at,variant,trade_model,trade_value,promo,delivery,branch,address,geo,items_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(uid,customer,phone,first.product_id,months,down,total,monthly,cash?'cash':'installment','',first.variant,'',0,'',delivery,branch,delivery==='delivery'?address:'','',JSON.stringify(items));
    db.prepare('DELETE FROM cart_items WHERE telegram_id=?').run(uid);
    return r.lastInsertRowid;
  });
  const id=tx();sendAppCard(id);notify(uid,'✅ Savatingizdagi '+items.length+' xil mahsulot uchun bitta ariza qabul qilindi (#'+id+').');
  res.json({id,status:'new',support:SUPPORT_PHONE,items:items.length,total});
});

app.post('/api/applications', auth, (req, res) => {
  if (req.authType !== 'telegram') return res.status(401).json({ error: 'Ariza yuborish uchun Telegram ichidan oching.' });
  const b = req.body || {}, cash = b.pay_type === 'cash', bad = m => res.status(400).json({ error: m });
  const customer = String(b.customer || '').trim(), phone = String(b.phone || '').trim();
  const raw = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(Number(b.product_id)), p0 = raw && shape(raw);
  if (!p0) return bad('Bu telefon hozir mavjud emas.');
  let price = p0.price, left = p0.stock, variant = '';
  if (p0.variants.length) { const v = p0.variants.find(x => x.name === b.variant); if (!v) return bad('Variantni tanlang.'); price = v.price; left = v.stock; variant = v.name; }
  if (left < 1) return bad('Bu telefon hozir mavjud emas.');
  const pr = promoFor(b.promo);
  if (b.promo && !pr) return bad('Promokod noto‘g‘ri yoki muddati tugagan.');
  if (pr) price = Math.round(price * (1 - pr.percent / 100));
  if (customer.length < 2 || customer.length > 100) return bad('Ism-familiyani to‘g‘ri kiriting.');
  if (!PHONE_RE.test(phone)) return bad('Telefon raqamini to‘g‘ri kiriting. Masalan: +998 90 123 45 67');
  const delivery = b.delivery === 'delivery' ? 'delivery' : 'pickup', brs = getBranches();
  let branch = '', address = String(b.address || '').trim().slice(0, 200), geo = '';
  if (/^-?\d{1,3}(\.\d+)?$/.test(String(b.lat)) && /^-?\d{1,3}(\.\d+)?$/.test(String(b.lng))) geo = b.lat + ',' + b.lng;
  if (delivery === 'pickup') { address = ''; geo = ''; if (brs.length) { const f = brs.find(x => x.name === b.branch); if (!f) return bad('Filialni tanlang.'); branch = f.name; } }
  else if (address.length < 5 && !geo) return bad('Yetkazish uchun manzilni yozing yoki joylashuvingizni yuboring.');
  let months = 0, down = price, total = price, monthly = 0, tradeModel = '', tradeValue = 0;
  if (!cash) {
    months = Number(b.months); tradeValue = Number(b.trade_value || 0); tradeModel = String(b.trade_model || '').trim().slice(0, 80);
    down = Number(b.down || 0) + tradeValue;
    if (!TERMS.includes(months)) return bad('Muddat noto‘g‘ri.');
    if (!Number.isSafeInteger(tradeValue) || tradeValue < 0 || !Number.isSafeInteger(down) || down < 0 || down >= price) return bad('Boshlang‘ich to‘lov (eski telefon bahosi bilan) telefon narxidan kam bo‘lsin.');
    total = Math.ceil((price - down) * (1 + markupFor(months) / 100)); monthly = Math.ceil(total / months);
  }
  const uid = String(req.user.id);
  if (db.prepare("SELECT COUNT(*) c FROM applications WHERE telegram_id=? AND status IN ('new','review')").get(uid).c >= 5) return res.status(429).json({ error: 'Sizda 5 ta ko‘rib chiqilayotgan ariza bor. Javobini kuting.' });
  if (!cash) { const lim = limitFor(uid), used = lim > 0 ? usedCredit(uid) : 0; if (lim > 0 && used + total > lim) return bad('Nasiya limiti ' + money(lim) + ' dan oshib ketadi. Hozirgi qarz va kutilayotgan arizalar: ' + money(used) + '. Avansni oshiring yoki qarzni to‘lab, qayta urining.'); }
  const dup = db.prepare("SELECT id FROM applications WHERE telegram_id=? AND product_id=? AND variant=? AND status IN ('new','review')").get(uid, p0.id, variant);
  if (dup) return res.status(409).json({ error: 'Bu telefon uchun arizangiz allaqachon bor (#' + dup.id + ').' });
  const r = db.prepare('INSERT INTO applications(telegram_id,customer,phone,product_id,months,down,total,monthly,pay_type,consent_at,variant,trade_model,trade_value,promo,delivery,branch,address,geo) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(uid, customer, phone, p0.id, months, down, total, monthly, cash ? 'cash' : 'installment', '', variant, tradeModel, tradeValue, pr ? pr.code : '', delivery, branch, address, geo);
  sendAppCard(r.lastInsertRowid);
  notify(uid, '✅ Arizangiz qabul qilindi (#' + r.lastInsertRowid + '). Tez orada siz bilan bog‘lanamiz.\n📞 Agar javob kelmasa, qo‘ng‘iroq qiling: ' + SUPPORT_PHONE);
  res.json({ id: r.lastInsertRowid, status: 'new', support: SUPPORT_PHONE });
});

app.get('/api/applications/mine', auth, (req, res) => {
  if (req.authType !== 'telegram') return res.status(403).json({ error: 'Bu bo‘lim Telegram foydalanuvchilari uchun.' });
  res.json(db.prepare('SELECT a.id,a.months,a.down,a.status,a.note,a.created_at,a.total,a.monthly,a.pay_type,a.approved_at,a.contract_sent,a.items_json,p.name AS product,p.price AS price FROM applications a LEFT JOIN products p ON a.product_id=p.id WHERE a.telegram_id=? ORDER BY a.id DESC').all(String(req.user.id)).map(x => {let items=[];try{items=x.items_json?JSON.parse(x.items_json):[]}catch(_){}return {...x,product:items.length?items.map(i=>i.name+' × '+i.qty).join(', '):x.product,...payInfo(x),hist:db.prepare('SELECT amount,paid_at FROM payments WHERE app_id=? ORDER BY id DESC LIMIT 24').all(x.id)}}));
});


/* ---------- Admin API ---------- */
app.get('/api/admin', auth, cashier, (req, res) => {
  const stats = db.prepare("SELECT COUNT(*) total, SUM(status='new') new_, SUM(status='review') review, SUM(status='approved') approved, SUM(status='rejected') rejected FROM applications").get();
  res.json({
    products: db.prepare('SELECT * FROM products ORDER BY id DESC').all().map(shape),
    markups: markupsMap(),
    applications: db.prepare('SELECT a.*,p.name AS product,COALESCE(u.risky,0) AS risky FROM applications a LEFT JOIN products p ON a.product_id=p.id LEFT JOIN users u ON u.telegram_id=a.telegram_id ORDER BY a.id DESC').all().map(({ passport_enc, card_enc, ...r }) => {let items=[];try{items=r.items_json?JSON.parse(r.items_json):[]}catch(_){}return {...r,product:items.length?items.map(i=>i.name+' × '+i.qty).join(', '):r.product,items,has_secret:Boolean(card_enc),...payInfo(r)}}),
    markup: Number(getSetting('markup', '50')),
    contact: { phone: getSetting('contact_phone'), telegram: getSetting('contact_telegram'), address: getSetting('contact_address'), hours: getSetting('contact_hours'), instagram: getSetting('contact_instagram') },
    promo: getSetting('promo'), admin_logo: getSetting('admin_logo'), banners: getBanners(), info: { installment: getSetting('info_installment'), delivery: getSetting('info_delivery'), about: getSetting('info_about') },
    remind_days: Number(getSetting('remind_days', '3')), default_limit: Number(getSetting('default_limit', '0')), group_chat_id: groupId(), usd_rate: usdRate(), promos: getSetting('promos'), role: roleOf(req), branches_raw: getSetting('branches'), company: getSetting('company'), stats: { total: stats.total || 0, new: stats.new_ || 0, review: stats.review || 0, approved: stats.approved || 0, rejected: stats.rejected || 0 }
  });
});

const validImage = s => (/^https:\/\/\S+$/i.test(s) || /^\/img\/\d+$/.test(s)) && s.length <= 500;
function parseImages(v) {
  const arr = (Array.isArray(v) ? v : String(v || '').split('\n')).map(x => String(x).trim()).filter(Boolean);
  return arr.length <= 6 && arr.every(validImage) ? arr : null;
}
/* ---------- Dollar kursi: narx $ da kiritiladi, so‘mga kurs bo‘yicha o‘giriladi ---------- */
const usdRate = () => Number(getSetting('usd_rate', '0')) || 0;
const toUzs = usd => Math.max(1000, Math.round(usd * usdRate() / 1000) * 1000); // 1000 so‘mgacha yaxlitlanadi
const usdOk = v => Number.isFinite(v) && v > 0 && v <= 1e6 && Math.abs(v * 100 - Math.round(v * 100)) < 1e-6; // 2 xonagacha kasr
function repriceUsd() { // kurs o‘zgarganda dollardagi hamma telefonlar narxini yangilaydi
  const rows = db.prepare('SELECT * FROM products WHERE price_usd > 0').all();
  const upd = db.prepare('UPDATE products SET price=?, old_price=?, variants=? WHERE id=?');
  db.transaction(() => {
    for (const p of rows) {
      let vs = []; try { vs = JSON.parse(p.variants || '[]'); } catch (_) {}
      vs = vs.map(v => v.usd > 0 ? { ...v, price: toUzs(v.usd) } : v);
      const price = vs.length ? Math.min(...vs.map(v => v.price)) : toUzs(p.price_usd);
      upd.run(price, p.old_price_usd > 0 ? toUzs(p.old_price_usd) : p.old_price, JSON.stringify(vs), p.id);
    }
  })();
  return rows.length;
}
function parseVariants(v, usd) {
  const lines = (Array.isArray(v) ? v : String(v || '').split('\n')).map(x => String(x).trim()).filter(Boolean), out = [];
  for (const line of lines) {
    const [n, p, st] = line.split('|').map(x => x.trim()), num = Number(p), stock = Number(st);
    if (!n || n.length > 50 || !Number.isSafeInteger(stock) || stock < 0) return null;
    if (usd) { if (!usdOk(num)) return null; out.push({ name: n, price: toUzs(num), stock, usd: num }); }
    else { if (!Number.isSafeInteger(num) || num < 1) return null; out.push({ name: n, price: num, stock }); }
  }
  return out.length <= 12 ? out : null;
}
const saleOk = (old, until, price) => (!old && !until) || (Number.isSafeInteger(old) && old > price && /^\d{4}-\d{2}-\d{2}$/.test(until));
const PBAD = 'Qiymatlarni tekshiring: nomi, narx, soni, rasm havolalari, variantlar («nom | narx | soni») yoki aksiya (eski narx va tugash sanasi).';
const NEED_RATE = 'Avval Sozlamalarda dollar kursini kiriting.';
app.post('/api/admin/products', auth, admin, (req, res) => {
  const b = req.body || {}, name = String(b.name || '').trim(), usd = b.currency === 'USD';
  if (usd && !usdRate()) return res.status(400).json({ error: NEED_RATE });
  let pin = Number(b.price), stock = Number(b.stock);
  const description = String(b.description || '').trim().slice(0, 1000), category = String(b.category || '').trim().slice(0, 40);
  const imgs = parseImages(b.images !== undefined ? b.images : b.image), vs = parseVariants(b.variants, usd);
  if (vs && vs.length) { pin = Math.min(...vs.map(v => usd ? v.usd : v.price)); stock = vs.reduce((t, v) => t + v.stock, 0); }
  const oin = Number(b.old_price || 0), until = String(b.sale_until || '');
  const priceOk = usd ? usdOk(pin) : (Number.isSafeInteger(pin) && pin >= 1), oldOk = !oin || (usd ? usdOk(oin) : Number.isSafeInteger(oin));
  const price = usd ? toUzs(pin) : pin, old = oin ? (usd ? toUzs(oin) : oin) : 0;
  if (!name || name.length > 100 || !priceOk || !oldOk || !Number.isSafeInteger(stock) || stock < 0 || !imgs || !vs || !saleOk(old, until, price)) return res.status(400).json({ error: PBAD });
  const r = db.prepare('INSERT INTO products(name,price,stock,image,images,description,category,variants,old_price,sale_until,price_usd,old_price_usd) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(name, price, stock, imgs[0] || '', JSON.stringify(imgs), description, category, JSON.stringify(vs), old, until, usd ? pin : 0, usd ? oin : 0);
  res.json({ id: r.lastInsertRowid });
});
app.patch('/api/admin/products/:id', auth, admin, (req, res) => {
  const id = Number(req.params.id), p = db.prepare('SELECT * FROM products WHERE id=?').get(id);
  if (!p) return res.status(404).json({ error: 'Mahsulot topilmadi.' });
  const b = req.body || {}, cur = shape(p), usd = b.currency === undefined ? p.price_usd > 0 : b.currency === 'USD';
  if (usd && !usdRate()) return res.status(400).json({ error: NEED_RATE });
  const name = String(b.name === undefined ? p.name : b.name).trim();
  let pin = Number(b.price === undefined ? (usd ? p.price_usd : p.price) : b.price), stock = Number(b.stock === undefined ? p.stock : b.stock);
  const active = Number(b.active === undefined ? p.active : b.active);
  const description = String(b.description === undefined ? p.description : b.description).trim().slice(0, 1000);
  const category = String(b.category === undefined ? p.category : b.category).trim().slice(0, 40);
  const imgs = b.images === undefined ? cur.images : parseImages(b.images);
  const vs = b.variants === undefined ? cur.variants : parseVariants(b.variants, usd);
  if (vs && vs.length) { pin = Math.min(...vs.map(v => usd ? v.usd : v.price)); stock = vs.reduce((t, v) => t + v.stock, 0); }
  const oin = Number(b.old_price === undefined ? (usd ? p.old_price_usd : p.old_price) : b.old_price || 0), until = String(b.sale_until === undefined ? p.sale_until : b.sale_until);
  const priceOk = usd ? usdOk(pin) : (Number.isSafeInteger(pin) && pin >= 1), oldOk = !oin || (usd ? usdOk(oin) : Number.isSafeInteger(oin));
  const price = usd ? toUzs(pin) : pin, old = oin ? (usd ? toUzs(oin) : oin) : 0;
  if (!name || name.length > 100 || !priceOk || !oldOk || !Number.isSafeInteger(stock) || stock < 0 || ![0, 1].includes(active) || !imgs || !vs || !saleOk(old, until, price)) return res.status(400).json({ error: PBAD });
  db.prepare('UPDATE products SET name=?,price=?,stock=?,active=?,image=?,images=?,description=?,category=?,variants=?,old_price=?,sale_until=?,price_usd=?,old_price_usd=? WHERE id=?').run(name, price, stock, active, imgs[0] || '', JSON.stringify(imgs), description, category, JSON.stringify(vs), old, until, usd ? pin : 0, usd ? oin : 0, id);
  productHooks(p, { id, name, price, stock });
  res.json({ ok: true });
});

app.delete('/api/admin/products/:id', auth, admin, (req, res) => {
  const id = Number(req.params.id);
  const used = db.prepare('SELECT COUNT(*) c FROM applications WHERE product_id=?').get(id).c;
  if (used) { // arizalar bog‘langan — o‘chirmasdan yashiramiz
    db.prepare('UPDATE products SET active=0 WHERE id=?').run(id);
    return res.json({ ok: true, hidden: true });
  }
  res.json({ ok: db.prepare('DELETE FROM products WHERE id=?').run(id).changes > 0 });
});

const TAKEN = ['approved', 'preparing', 'shipping', 'delivered'];
function adjStock(a, delta) {
  let multi=[]; try { multi=a.items_json?JSON.parse(a.items_json):[]; } catch (_) {}
  if(multi.length){
    for(const item of multi){
      const p=db.prepare('SELECT * FROM products WHERE id=?').get(item.product_id);
      if(!p)continue;
      if(p.stock+delta*item.qty<0)return false;
    }
    for(const item of multi)db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(delta*item.qty,item.product_id);
    return true;
  }
  const p = db.prepare('SELECT * FROM products WHERE id=?').get(a.product_id);
  if (!p) return true;
  if (a.variant) {
    const vs = JSON.parse(p.variants || '[]'), v = vs.find(x => x.name === a.variant);
    if (v) { if (v.stock + delta < 0) return false; v.stock += delta; db.prepare('UPDATE products SET variants=?, stock=? WHERE id=?').run(JSON.stringify(vs), vs.reduce((t, x) => t + x.stock, 0), p.id); return true; }
  }
  if (p.stock + delta < 0) return false;
  db.prepare('UPDATE products SET stock=stock+? WHERE id=?').run(delta, p.id);
  return true;
}
const changeStatus = db.transaction((id, status) => {
  const a = db.prepare('SELECT * FROM applications WHERE id=?').get(id);
  if (!a) return null;
  const take = TAKEN.includes(status);
  if (take && !a.stock_taken) { if (!adjStock(a, -1)) throw new Error('Omborda bu telefon qolmagan.'); db.prepare('UPDATE applications SET stock_taken=1 WHERE id=?').run(id); }
  else if (!take && a.stock_taken) { adjStock(a, 1); db.prepare('UPDATE applications SET stock_taken=0 WHERE id=?').run(id); }
  db.prepare("UPDATE applications SET status=?, approved_at=CASE WHEN ? IN ('approved','preparing','shipping','delivered') AND approved_at='' THEN datetime('now') ELSE approved_at END WHERE id=?").run(status, status, id);
  return a;
});

app.patch('/api/admin/applications/:id', auth, staff, (req, res) => {
  const b = req.body || {}, status = String(b.status || '');
  if (!STATUSES.includes(status)) return res.status(400).json({ error: 'Ariza holati noto‘g‘ri.' });
  const note = String(b.note === undefined ? '' : b.note).trim().slice(0, 300);
  const id = Number(req.params.id);
  let a;
  try { a = changeStatus(id, status); } catch (e) { return res.status(409).json({ error: e.message }); }
  if (!a) return res.status(404).json({ error: 'Ariza topilmadi.' });
  if (b.note !== undefined) db.prepare('UPDATE applications SET note=? WHERE id=?').run(note, id);
  if (a.status !== status) {
    let names='';try{names=(a.items_json?JSON.parse(a.items_json):[]).map(x=>x.name).join(', ')}catch(_){} if(!names){const p=db.prepare('SELECT name FROM products WHERE id=?').get(a.product_id);names=p?p.name:''}
    notify(a.telegram_id, '📋 Arizangiz #' + id + ' (' + names + ')\nHolat: ' + STATUS_UZ[status] + (note ? '\n💬 ' + note : ''));
  }
  res.json({ ok: true });
});

const deleteApp = db.transaction(id => {
  const a = db.prepare('SELECT * FROM applications WHERE id=?').get(id);
  if (!a) return false;
  if (a.stock_taken) adjStock(a, 1);
  db.prepare('DELETE FROM payments WHERE app_id=?').run(id);
  db.prepare('DELETE FROM applications WHERE id=?').run(id);
  return true;
});
app.delete('/api/admin/applications/:id', auth, admin, (req, res) => {
  if (!deleteApp(Number(req.params.id))) return res.status(404).json({ error: 'Ariza topilmadi.' });
  res.json({ ok: true });
});
app.delete('/api/admin/applications', auth, admin, (req, res) => {
  const ids = db.prepare("SELECT id FROM applications WHERE status='rejected'").all().map(r => r.id);
  ids.forEach(i => deleteApp(i));
  res.json({ ok: true, count: ids.length });
});

app.post('/api/admin/settings', auth, admin, (req, res) => {
  const b = req.body || {};
  let repriced = 0;
  if (b.markup !== undefined) {
    const markup = Number(b.markup);
    if (!Number.isFinite(markup) || markup < 0 || markup > 300) return res.status(400).json({ error: 'Ustama 0–300% oralig‘ida bo‘lsin.' });
    setSetting('markup', markup);
  }
  if (b.usd_rate !== undefined) {
    const v = Number(b.usd_rate);
    if (!Number.isFinite(v) || v < 1000 || v > 100000) return res.status(400).json({ error: 'Dollar kursi noto‘g‘ri. 1 dollar necha so‘m? Masalan: 12800' });
    setSetting('usd_rate', v);
    repriced = repriceUsd();
  }
  if (b.group_chat_id !== undefined) {
    const g = String(b.group_chat_id).trim();
    if (g && !/^-?\d{5,20}$/.test(g)) return res.status(400).json({ error: 'Guruh ID noto‘g‘ri. Masalan: -1001234567890' });
    setSetting('group_chat_id', g);
  }
  if (b.default_limit !== undefined) {
    const v = Number(b.default_limit);
    if (!Number.isSafeInteger(v) || v < 0) return res.status(400).json({ error: 'Limit 0 yoki musbat butun son bo‘lsin (0 = cheklovsiz).' });
    setSetting('default_limit', v);
  }
  if (b.remind_days !== undefined) {
    const v = Number(b.remind_days);
    if (!Number.isInteger(v) || v < 0 || v > 30) return res.status(400).json({ error: 'Eslatma kunlari 0–30 oralig‘ida bo‘lsin (0 = o‘chirilgan).' });
    setSetting('remind_days', v);
  }
  if (b.markups !== undefined) {
    const o = {};
    for (const t of TERMS) { const v = Number((b.markups || {})[t]); if (!Number.isFinite(v) || v < 0 || v > 300) return res.status(400).json({ error: 'Har bir muddat ustamasi 0–300% bo‘lsin.' }); o[t] = v; }
    setSetting('markups', JSON.stringify(o));
  }
  if (b.admin_logo !== undefined) { const logo = String(b.admin_logo || '').trim(); if (logo && !validImage(logo)) return res.status(400).json({ error: 'Logo rasmi noto‘g‘ri.' }); setSetting('admin_logo', logo); }
  if (b.banners !== undefined) {
    const arr = Array.isArray(b.banners) ? b.banners.slice(0, 6) : null;
    if (!arr || !arr.every(x => x && validImage(String(x.img || '')) && (!x.link || (/^https:\/\/\S+$/i.test(String(x.link)) && String(x.link).length <= 300))))
      return res.status(400).json({ error: 'Banner rasmi yoki havolasi noto‘g‘ri.' });
    setSetting('banners', JSON.stringify(arr.map(x => ({ img: String(x.img), link: String(x.link || '') }))));
  }
  const text = (k, max) => { if (b[k] !== undefined) setSetting(k, String(b[k]).trim().slice(0, max)); };
  if (b.contact_telegram !== undefined && !/^@?[A-Za-z0-9_]{0,32}$/.test(String(b.contact_telegram).trim()))
    return res.status(400).json({ error: 'Telegram username noto‘g‘ri (masalan @username).' });
  if (b.contact_instagram !== undefined && !/^@?[A-Za-z0-9_.]{0,31}$/.test(String(b.contact_instagram).trim())) return res.status(400).json({ error: 'Instagram username noto‘g‘ri (masalan @username).' });
  text('contact_instagram', 32); text('contact_phone', 30); text('contact_telegram', 33); text('contact_address', 200); text('contact_hours', 100); text('promo', 200); text('info_installment', 1500); text('info_delivery', 1500); text('info_about', 1500); text('promos', 1500); text('branches', 1000); text('company', 200);
  res.json({ ok: true, repriced });
});

app.post('/api/products/:id/view', auth, (req, res) => {
  if (req.authType !== 'telegram') return res.status(403).json({ error: 'Faqat Telegram ichida.' });
  const id = Number(req.params.id), uid = String(req.user.id);
  if (!Number.isSafeInteger(id) || !db.prepare('SELECT 1 FROM products WHERE id=? AND active=1').get(id)) return res.status(404).json({ error: 'Mahsulot topilmadi.' });
  db.prepare('INSERT INTO product_views(product_id,telegram_id,viewed_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(product_id,telegram_id) DO UPDATE SET viewed_at=CURRENT_TIMESTAMP').run(id, uid);
  res.json({ views: db.prepare('SELECT COUNT(DISTINCT telegram_id) n FROM product_views WHERE product_id=?').get(id).n, likes: db.prepare('SELECT COUNT(*) n FROM favorites WHERE product_id=?').get(id).n });
});
app.get('/api/favorites', auth, (req, res) => res.json(db.prepare('SELECT product_id FROM favorites WHERE telegram_id=?').all(String(req.user.id)).map(r => r.product_id)));
app.post('/api/favorites/:id', auth, (req, res) => {
  if (req.authType !== 'telegram') return res.status(403).json({ error: 'Faqat Telegram ichida.' });
  const id = Number(req.params.id), uid = String(req.user.id);
  if (!db.prepare('SELECT 1 FROM products WHERE id=?').get(id)) return res.status(404).json({ error: 'Topilmadi.' });
  const has = db.prepare('SELECT 1 FROM favorites WHERE telegram_id=? AND product_id=?').get(uid, id);
  if (has) db.prepare('DELETE FROM favorites WHERE telegram_id=? AND product_id=?').run(uid, id);
  else db.prepare('INSERT INTO favorites(telegram_id,product_id) VALUES(?,?)').run(uid, id);
  res.json({ fav: !has });
});
app.post('/api/admin/broadcast', auth, admin, (req, res) => {
  if (!bot) return res.status(503).json({ error: 'Bot ulanmagan.' });
  const text = String((req.body || {}).text || '').trim().slice(0, 1000);
  if (text.length < 3) return res.status(400).json({ error: 'Xabar juda qisqa.' });
  const ids = db.prepare('SELECT telegram_id FROM users WHERE blocked=0').all().map(r => r.telegram_id);
  res.json({ count: ids.length });
  (async () => { for (const id of ids) { await sendUser(id, '📣 ' + text, appBtn()); await new Promise(r => setTimeout(r, 60)); } })();
});
app.get('/api/admin/customers', auth, staff, (req, res) => res.json(db.prepare('SELECT u.telegram_id id,u.name,u.username,u.note,u.risky,u.credit_limit,(SELECT COUNT(*) FROM applications a WHERE a.telegram_id=u.telegram_id) apps FROM users u ORDER BY apps DESC, u.rowid DESC LIMIT 500').all()));
app.patch('/api/admin/customers/:id', auth, staff, (req, res) => {
  const b = req.body || {};
  const lim = roleOf(req) === 'admin' && b.limit !== undefined ? Math.max(0, Math.floor(Number(b.limit) || 0)) : null;
  res.json({ ok: db.prepare('UPDATE users SET note=?, risky=?, credit_limit=COALESCE(?, credit_limit) WHERE telegram_id=?').run(String(b.note || '').trim().slice(0, 500), b.risky ? 1 : 0, lim, String(req.params.id)).changes > 0 });
});
app.post('/api/admin/export', auth, staff, async (req, res) => {
  if (!bot) return res.status(503).json({ error: 'Bot ulanmagan.' });
  const rows = db.prepare('SELECT a.*,p.name pname FROM applications a LEFT JOIN products p ON p.id=a.product_id ORDER BY a.id DESC').all();
  const q = v => { let t = String(v == null ? '' : v); if (/^[=@]|^[+\-](?![\d\s])/.test(t)) t = "'" + t; return '"' + t.replace(/"/g, '""') + '"'; };
  const head = ['ID', 'Sana', 'Mijoz', 'Telefon', 'Telefon modeli', 'Variant', 'Turi', 'Muddat (oy)', 'Avans', 'Oylik', 'Jami', 'Eski telefon', 'Eski telefon bahosi', 'Promokod', 'Holat', 'Izoh'];
  const csv = '\ufeff' + [head, ...rows.map(a => [a.id, a.created_at, a.customer, a.phone, a.pname, a.variant, a.pay_type === 'cash' ? 'Naxt' : 'Nasiya', a.months, a.down, a.monthly, a.total, a.trade_model, a.trade_value, a.promo, STATUS_UZ[a.status] || a.status, a.note])].map(r => r.map(q).join(',')).join('\r\n');
  let ok = false;
  for (const id of (req.authType === 'telegram' ? [String(req.user.id)] : adminIds())) {
    try { await bot.sendDocument(id, Buffer.from(csv), { caption: '📊 Arizalar (Excel/CSV)' }, { filename: 'arizalar-' + new Date().toISOString().slice(0, 10) + '.csv', contentType: 'text/csv' }); ok = true; } catch (e) { console.error('Export:', e.message); }
  }
  res.json({ ok });
});
app.get('/api/admin/audit', auth, admin, (req, res) => res.json(db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT 200').all()));
app.post('/api/admin/applications/:id/contract', auth, staff, async (req, res) => {
  if (process.env.CONTRACT_SENDING_ENABLED !== 'true') return res.status(503).json({ error: 'Shartnoma yuborish vaqtincha o‘chirilgan.' });
  if (!PDFDocument) return res.status(503).json({ error: 'PDF moduli (pdfkit) o‘rnatilmagan. package.json ni yangilab, qayta deploy qiling.' });
  if (!bot) return res.status(503).json({ error: 'Bot ulanmagan.' });
  res.json({ ok: await sendContract(Number(req.params.id), req.authType === 'telegram' ? req.user.id : adminIds()[0]) });
});
app.get('/api/admin/applications/:id/contract.pdf', auth, staff, async (req, res) => {
  if (!PDFDocument) return res.status(503).json({ error: 'pdfkit o‘rnatilmagan.' });
  const a = db.prepare('SELECT a.*, p.name pname FROM applications a LEFT JOIN products p ON p.id=a.product_id WHERE a.id=?').get(Number(req.params.id));
  if (!a || a.pay_type !== 'installment') return res.status(404).json({ error: 'Nasiya arizasi topilmadi.' });
  res.set('Content-Type', 'application/pdf').send(await makeContract(a));
});
app.post('/api/admin/applications/:id/payments', auth, cashier, (req, res) => {
  const a = db.prepare('SELECT * FROM applications WHERE id=?').get(Number(req.params.id));
  if (!a || a.pay_type !== 'installment' || !a.approved_at) return res.status(400).json({ error: 'To‘lov faqat tasdiqlangan nasiya arizasiga qabul qilinadi.' });
  const b = req.body || {}, amount = Number(b.amount), left = debtInfo(a).left, u = req.user || {};
  if (!Number.isSafeInteger(amount) || amount < 1 || amount > left) return res.status(400).json({ error: 'Summa 1 dan ' + money(left) + ' gacha bo‘lsin.' });
  db.prepare('INSERT INTO payments(app_id,amount,note,taker) VALUES(?,?,?,?)').run(a.id, amount, String(b.note || '').slice(0, 100), req.authType === 'web' ? 'Veb-admin' : String(u.first_name || u.id));
  notify(a.telegram_id, '✅ To‘lov qabul qilindi: ' + money(amount) + '\nQolgan: ' + money(left - amount));
  res.json({ ok: true, left: left - amount });
});
app.get('/api/admin/debtors', auth, cashier, (req, res) => {
  const rows = db.prepare("SELECT a.*, p.name pname FROM applications a LEFT JOIN products p ON p.id=a.product_id WHERE a.pay_type='installment' AND a.approved_at!='' AND a.months>0 AND a.status IN ('approved','preparing','shipping','delivered')").all();
  res.json(rows.map(a => ({ a, d: debtInfo(a) })).filter(x => x.d.overdue > 0).sort((x, y) => y.d.days - x.d.days).map(({ a, d }) => ({ id: a.id, customer: a.customer, phone: a.phone, product: a.pname, overdue: d.overdue, days: d.days, left: d.left })));
});
app.get('/api/admin/payments', auth, cashier, (req, res) => res.json(db.prepare('SELECT p.id,p.app_id,p.amount,p.paid_at,p.note,p.taker,a.customer,a.phone FROM payments p LEFT JOIN applications a ON a.id=p.app_id ORDER BY p.id DESC LIMIT 300').all()));
app.delete('/api/admin/payments/:id', auth, admin, (req, res) => {
  const p = db.prepare('SELECT * FROM payments WHERE id=?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'To‘lov topilmadi.' });
  db.prepare('DELETE FROM payments WHERE id=?').run(p.id);
  const a = db.prepare('SELECT telegram_id FROM applications WHERE id=?').get(p.app_id);
  if (a) notify(a.telegram_id, 'ℹ️ Ariza #' + p.app_id + ': ' + money(p.amount) + ' miqdoridagi to‘lov yozuvi bekor qilindi (xato kiritilgan edi). Savollar bo‘lsa, biz bilan bog‘laning.');
  res.json({ ok: true });
});
app.post('/api/admin/export-payments', auth, cashier, async (req, res) => {
  if (!bot) return res.status(503).json({ error: 'Bot ulanmagan.' });
  const rows = db.prepare('SELECT p.*, a.customer, a.phone FROM payments p LEFT JOIN applications a ON a.id=p.app_id ORDER BY p.id DESC').all();
  const q = v => { let t = String(v == null ? '' : v); if (/^[=@]|^[+\-](?![\d\s])/.test(t)) t = "'" + t; return '"' + t.replace(/"/g, '""') + '"'; };
  const head = ['ID', 'Sana (UTC)', 'Ariza', 'Mijoz', 'Telefon', 'Summa', 'Qabul qildi', 'Izoh'];
  const csv = '\ufeff' + [head, ...rows.map(p => [p.id, p.paid_at, p.app_id, p.customer, p.phone, p.amount, p.taker, p.note])].map(r => r.map(q).join(',')).join('\r\n');
  let ok = false;
  for (const id of (req.authType === 'telegram' ? [String(req.user.id)] : adminIds())) {
    try { await bot.sendDocument(id, Buffer.from(csv), { caption: '💵 To‘lovlar (Excel/CSV)' }, { filename: 'tolovlar-' + new Date().toISOString().slice(0, 10) + '.csv', contentType: 'text/csv' }); ok = true; } catch (e) { console.error('ExportPay:', e.message); }
  }
  res.json({ ok });
});
app.get('/api/admin/stats', auth, admin, (req, res) => {
  const apps = db.prepare("SELECT * FROM applications WHERE pay_type='installment' AND approved_at!='' AND months>0 AND status IN ('approved','preparing','shipping','delivered')").all();
  let outstanding = 0, overdue = 0;
  for (const a of apps) { const d = debtInfo(a); outstanding += d.left; overdue += d.overdue; }
  const monthly = [];
  for (let i = 5; i >= 0; i--) { const d = new Date(Date.now() + 5 * 3600 * 1000); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - i); const m = d.toISOString().slice(0, 7); monthly.push({ m, sum: db.prepare('SELECT COALESCE(SUM(amount),0) s FROM payments WHERE substr(paid_at,1,7)=?').get(m).s }); }
  const c = db.prepare("SELECT SUM(status IN ('approved','preparing','shipping','delivered')) ok, SUM(status='rejected') no FROM applications").get(), ok = c.ok || 0, no = c.no || 0;
  const visitors = {
    total: db.prepare('SELECT COUNT(DISTINCT telegram_id) n FROM app_visits').get().n,
    today: db.prepare("SELECT COUNT(DISTINCT telegram_id) n FROM app_visits WHERE visit_date=date('now','+5 hours')").get().n,
    week: db.prepare("SELECT COUNT(DISTINCT telegram_id) n FROM app_visits WHERE visit_date>=date('now','+5 hours','-6 days') AND visit_date<=date('now','+5 hours')").get().n,
    month: db.prepare("SELECT COUNT(DISTINCT telegram_id) n FROM app_visits WHERE visit_date>=date('now','+5 hours','-29 days') AND visit_date<=date('now','+5 hours')").get().n,
    registered: db.prepare('SELECT COUNT(*) n FROM users').get().n,
    referrals: db.prepare('SELECT COUNT(*) n FROM referrals').get().n,
    referralLeaders: db.prepare('SELECT r.referrer_id id, u.name, u.username, COUNT(*) invited FROM referrals r LEFT JOIN users u ON u.telegram_id=r.referrer_id GROUP BY r.referrer_id ORDER BY invited DESC LIMIT 10').all()
  };
  res.json({ paid: db.prepare('SELECT COALESCE(SUM(amount),0) s FROM payments').get().s, outstanding, overdue, rate: ok + no ? Math.round(ok * 100 / (ok + no)) : 0, monthly, top: db.prepare('SELECT p.name, COUNT(*) c FROM applications a JOIN products p ON p.id=a.product_id GROUP BY a.product_id ORDER BY c DESC LIMIT 5').all(), visitors });
});
app.post('/api/notify/:id', auth, (req, res) => {
  if (req.authType !== 'telegram') return res.status(403).json({ error: 'Faqat Telegram ichida.' });
  const id = Number(req.params.id);
  if (!db.prepare('SELECT 1 FROM products WHERE id=?').get(id)) return res.status(404).json({ error: 'Topilmadi.' });
  db.prepare('INSERT OR IGNORE INTO notify_me(telegram_id,product_id) VALUES(?,?)').run(String(req.user.id), id);
  res.json({ ok: true });
});
const cReq = new Map();
app.post('/api/applications/:id/contract', auth, async (req, res) => {
  if (process.env.CONTRACT_SENDING_ENABLED !== 'true') return res.status(503).json({ error: 'Shartnoma yuborish vaqtincha o‘chirilgan.' });
  if (req.authType !== 'telegram') return res.status(403).json({ error: 'Faqat Telegram ichida.' });
  const id = Number(req.params.id), a = db.prepare('SELECT * FROM applications WHERE id=? AND telegram_id=?').get(id, String(req.user.id));
  if (!a || a.pay_type !== 'installment' || !TAKEN.includes(a.status)) return res.status(404).json({ error: 'Shartnoma topilmadi (ariza hali tasdiqlanmagan).' });
  if (!PDFDocument || !bot) return res.status(503).json({ error: 'Shartnoma xizmati hozir mavjud emas.' });
  if (Date.now() - (cReq.get(id) || 0) < 20000) return res.status(429).json({ error: 'Biroz kuting va qayta urinib ko‘ring.' });
  cReq.set(id, Date.now());
  res.json({ ok: await sendContract(id, req.user.id) });
});
app.post('/api/admin/upload', auth, admin, (req, res) => {
  const d = String((req.body || {}).data || '');
  if (!d || d.length > 900000 || !/^[A-Za-z0-9+/=]+$/.test(d)) return res.status(400).json({ error: 'Rasm noto‘g‘ri yoki juda katta.' });
  if (Buffer.from(d.slice(0, 8), 'base64')[0] !== 0xff) return res.status(400).json({ error: 'Faqat rasm (JPEG) qabul qilinadi.' });
  res.json({ url: '/img/' + db.prepare('INSERT INTO images(data) VALUES(?)').run(d).lastInsertRowid });
});
app.get('/img/:id', (req, res) => {
  const r = db.prepare('SELECT data FROM images WHERE id=?').get(Number(req.params.id));
  if (!r) return res.status(404).end();
  res.set({ 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' }).send(Buffer.from(r.data, 'base64'));
});

/* ---------- Guruhga yuborish ---------- */
app.post('/api/admin/applications/:id/to-group', auth, staff, (req, res) => {
  if (!bot) return res.status(503).json({ error: 'Bot ulanmagan.' });
  if (!groupId()) return res.status(400).json({ error: 'Guruh ID kiritilmagan (Sozlamalar → Guruh).' });
  if (!sendAppCard(Number(req.params.id), true)) return res.status(404).json({ error: 'Ariza topilmadi.' });
  res.json({ ok: true });
});
app.post('/api/admin/products/:id/prepare-share', auth, staff, async (req, res) => {
  try {
    if (!bot || !process.env.BOT_TOKEN) return res.status(503).json({ error: 'Bot ulanmagan.' });
    const p = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(Number(req.params.id));
    if (!p) return res.status(404).json({ error: 'Mahsulot topilmadi.' });
    const base = String(process.env.WEBAPP_URL || '').replace(/\/$/, '');
    if (!/^https:\/\//i.test(base)) return res.status(500).json({ error: 'WEBAPP_URL HTTPS manzili sozlanmagan.' });
    let images = []; try { images = JSON.parse(p.images || '[]'); } catch (_) {}
    let photo = images[0] || p.image || '';
    if (photo && /^\/img\/\d+$/.test(photo)) photo = base + photo;
    else if (photo && photo.startsWith('/')) photo = base + photo;
    const link = 'https://t.me/' + botUser + '?start=p' + p.id;
    const monthly12 = Math.ceil(Number(p.price) * (1 + markupFor(12) / 100) / 12);
    const caption = ['📱 KALIBR MOBILE', '', '📱 ' + p.name, '💵 Naqd narxi: ' + Number(p.price).toLocaleString('uz-UZ') + ' so‘m', '💳 12 oyga: ' + monthly12.toLocaleString('uz-UZ') + ' so‘mdan / oyiga', '', '📦 Mavjud: ' + Number(p.stock) + ' dona', '', 'Buyurtma berish uchun quyidagi tugmani bosing.'].join('\n').slice(0, 1024);
    const keyboard = { inline_keyboard: [[{ text: '🛒 Sotib olish / Buyurtma berish', url: link }]] };
    const result = photo && /^https:\/\//i.test(photo)
      ? { type: 'photo', id: 'p' + p.id + '_' + Date.now(), photo_url: photo, thumbnail_url: photo, caption, reply_markup: keyboard }
      : { type: 'article', id: 'p' + p.id + '_' + Date.now(), title: p.name, description: 'Mahsulotni ulashish', input_message_content: { message_text: caption }, reply_markup: keyboard };
    const tg = await fetch('https://api.telegram.org/bot' + process.env.BOT_TOKEN + '/savePreparedInlineMessage', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: Number(req.user.id), result, allow_user_chats: true, allow_group_chats: true, allow_channel_chats: true })
    });
    const data = await tg.json();
    if (!data.ok) throw new Error(data.description || 'Telegram ulashish xatosi');
    res.json({ id: data.result.id });
  } catch (e) {
    console.error('Prepare product share:', e.message);
    res.status(502).json({ error: 'Ulashib bo‘lmadi: ' + String(e.message || e).slice(0, 180) });
  }
});
app.post('/api/admin/products/:id/to-group', auth, staff, async (req, res) => {
  if (!bot) return res.status(503).json({ error: 'Bot ulanmagan.' });
  const g = String(groupId());
  if (!g || !/^-?\d+$/.test(g)) return res.status(400).json({ error: 'Guruh ID kiritilmagan (Sozlamalar → Guruh).' });
  const p = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: 'Mahsulot topilmadi.' });
  let images = []; try { images = JSON.parse(p.images || '[]'); } catch (_) {}
  const photo = images[0] || p.image || '';
  const link = 'https://t.me/' + botUser + '?start=p' + p.id;
  const monthly12 = Math.ceil(Number(p.price) * (1 + markupFor(12) / 100) / 12);
  const caption = ['📱 KALIBR MOBILE', '', '📱 ' + p.name, '💵 Naqd narxi: ' + Number(p.price).toLocaleString('uz-UZ') + ' so‘m', '💳 12 oyga: ' + monthly12.toLocaleString('uz-UZ') + ' so‘mdan / oyiga', '', '📦 Mavjud: ' + Number(p.stock) + ' dona', '', 'Buyurtma berish uchun quyidagi tugmani bosing.'].join('\n').slice(0, 1000);
  const opts = { caption, reply_markup: { inline_keyboard: [[{ text: '🛒 Sotib olish / Buyurtma berish', url: link }]] } };
  try {
    if (photo && /^\/img\/\d+$/.test(photo)) {
      const row = db.prepare('SELECT data FROM images WHERE id=?').get(Number(photo.split('/').pop()));
      if (!row) throw new Error('Mahsulot rasmi bazadan topilmadi.');
      await bot.sendPhoto(g, Buffer.from(row.data, 'base64'), opts, { filename: 'kalibr-mobile-product.jpg', contentType: 'image/jpeg' });
    } else if (photo && /^https:\/\//i.test(photo)) {
      await bot.sendPhoto(g, photo, opts);
    } else {
      await bot.sendMessage(g, caption + '\n\n🖼 Rasm biriktirilmagan.', { reply_markup: opts.reply_markup, disable_web_page_preview: true });
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('Product to group:', e.message);
    res.status(502).json({ error: 'Guruhga yuborilmadi: ' + String(e.message || e).slice(0, 180) });
  }
});

const broadcastJobs = new Map();
app.post('/api/admin/broadcast/product', auth, admin, async (req,res)=>{
  if(!bot)return res.status(503).json({error:'Bot ulanmagan.'});
  if(!botUser)return res.status(503).json({error:'Bot username hali yuklanmadi. Birozdan keyin urinib ko‘ring.'});
  const id=Number(req.body&&req.body.product_id);
  const p=db.prepare('SELECT * FROM products WHERE id=? AND active=1 AND stock>0').get(id);
  if(!Number.isSafeInteger(id)||!p)return res.status(400).json({error:'Faol va omborda bor mahsulotni tanlang.'});
  const jobId=crypto.randomBytes(8).toString('hex');
  const targets=db.prepare('SELECT telegram_id FROM users WHERE blocked=0 AND ads_enabled=1').all().map(x=>String(x.telegram_id));
  const job={id:jobId,product_id:id,total:targets.length,sent:0,failed:0,status:'sending',created_at:Date.now()};
  broadcastJobs.set(jobId,job);
  res.json({ok:true,job_id:jobId,total:targets.length});
  (async()=>{
    let images=[];try{images=JSON.parse(p.images||'[]')}catch(_){}
    const photo=images[0]||p.image||'';
    const monthly12=Math.ceil(Number(p.price)*(1+markupFor(12)/100)/12);
    const caption=['📱 KALIBR MOBILE','', '📱 Mahsulot: '+p.name, '💵 Naqd narxi: '+Number(p.price).toLocaleString('uz-UZ')+' so‘m', '💳 12 oyga: '+monthly12.toLocaleString('uz-UZ')+' so‘mdan / oyiga', '', '📦 Mavjud: '+Number(p.stock)+' dona', '🚚 Yetkazib berish mavjud', '', 'Buyurtma berish va boshqa muddatlarni ko‘rish uchun quyidagi tugmani bosing.', '', 'Reklama xabarlarini to‘xtatish: /stopads'].join('\n');
    const link='https://t.me/'+botUser+'?start=p'+p.id;
    for(const uid of targets){
      try{
        const opts={reply_markup:{inline_keyboard:[[{text:'📱 Batafsil ko‘rish',url:link}]]}};
        if(photo){
          try{await bot.sendPhoto(uid,photo,{...opts,caption:caption.slice(0,1000)});}
          catch(photoErr){console.error('Broadcast photo failed '+uid+':',photoErr.message);await bot.sendMessage(uid,caption+'\\n\\n🖼 Rasmni hozir yuklab bo‘lmadi.',opts);}
        }else await bot.sendMessage(uid,caption,opts);
        job.sent++;
      }catch(e){
        job.failed++;
        const reason=String(e.message||e).slice(0,240);
        job.last_error=reason;
        job.errors=(job.errors||0)+1;
        job.error_samples=job.error_samples||[];
        if(job.error_samples.length<3)job.error_samples.push({user:uid,reason});
        if(/blocked|deactivated|chat not found|bot was blocked|user is deactivated/i.test(reason))db.prepare('UPDATE users SET blocked=1 WHERE telegram_id=?').run(uid);
        console.error('Broadcast send failed '+uid+':',reason);
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    job.status='done';job.finished_at=Date.now();
  })().catch(e=>{job.status='error';job.error=String(e.message||e)});
});
app.post('/api/admin/broadcast/text', auth, admin, (req,res)=>{
  if(!bot)return res.status(503).json({error:'Bot ulanmagan.'});
  const message=String(req.body&&req.body.text||'').trim();
  if(message.length<3)return res.status(400).json({error:'Xabar matni kamida 3 ta belgidan iborat bo‘lsin.'});
  if(message.length>3500)return res.status(400).json({error:'Xabar 3500 belgidan oshmasin.'});
  const jobId=crypto.randomBytes(8).toString('hex');
  const targets=db.prepare('SELECT telegram_id FROM users WHERE blocked=0 AND ads_enabled=1').all().map(x=>String(x.telegram_id));
  const job={id:jobId,type:'text',total:targets.length,sent:0,failed:0,status:'sending',created_at:Date.now()};
  broadcastJobs.set(jobId,job);
  res.json({ok:true,job_id:jobId,total:targets.length});
  (async()=>{
    const markup={inline_keyboard:[
      [{text:'📱 Kalibr Mobile ilovasini ochish',web_app:{url:process.env.WEBAPP_URL}}],
      [{text:'🔕 Reklama xabarlarini to‘xtatish',callback_data:'marketing:off'}]
    ]};
    for(const uid of targets){
      try{
        await bot.sendMessage(uid,message,{reply_markup:markup,disable_web_page_preview:true});
        job.sent++;
      }catch(e){
        job.failed++;
        const reason=String(e.message||e).slice(0,240);
        job.last_error=reason;
        job.error_samples=job.error_samples||[];
        if(job.error_samples.length<3)job.error_samples.push({user:uid,reason});
        if(/blocked|deactivated|chat not found|bot was blocked|user is deactivated/i.test(reason))
          db.prepare('UPDATE users SET blocked=1 WHERE telegram_id=?').run(uid);
        console.error('Text broadcast failed '+uid+':',reason);
      }
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    job.status='done';job.finished_at=Date.now();
  })().catch(e=>{job.status='error';job.error=String(e.message||e)});
});
app.get('/api/admin/broadcast/:jobId', auth, admin, (req,res)=>{
  const job=broadcastJobs.get(String(req.params.jobId));
  if(!job)return res.status(404).json({error:'Yuborish jarayoni topilmadi.'});
  res.json(job);
});
app.post('/api/admin/group-test', auth, admin, async (req, res) => {
  if (!bot) return res.status(503).json({ error: 'Bot ulanmagan.' });
  const g = String(groupId());
  if (!/^-?\d{5,20}$/.test(g)) return res.status(400).json({ error: 'Avval guruh ID ni kiriting va saqlang.' });
  try { await bot.sendMessage(g, '✅ KALIBR MOBILE: guruh ulandi. Endi yangi arizalar shu yerga tushadi.'); res.json({ ok: true }); }
  catch (e) { res.status(400).json({ error: 'Guruhga yuborib bo‘lmadi. Botni guruhga qo‘shib, admin qiling va ID ni tekshiring. (' + e.message + ')' }); }
});

/* ---------- Xodimlar (admin paneldan qo‘shish) ---------- */
app.get('/api/admin/staff', auth, admin, (req, res) => res.json({
  env: { admin: envIds('ADMIN_IDS'), manager: envIds('MANAGER_IDS'), cashier: envIds('CASHIER_IDS') },
  list: db.prepare("SELECT s.telegram_id id, s.role, COALESCE(NULLIF(s.name,''), u.name, '') name FROM staff_users s LEFT JOIN users u ON u.telegram_id=s.telegram_id ORDER BY s.rowid DESC").all()
}));
app.post('/api/admin/staff', auth, admin, (req, res) => {
  const b = req.body || {}, id = String(b.id || '').trim(), role = String(b.role || ''), name = String(b.name || '').trim().slice(0, 60);
  if (!/^\d{5,15}$/.test(id)) return res.status(400).json({ error: 'Telegram ID faqat raqamlardan iborat bo‘lsin.' });
  if (!['admin', 'manager', 'cashier'].includes(role)) return res.status(400).json({ error: 'Rol noto‘g‘ri.' });
  db.prepare('INSERT INTO staff_users(telegram_id,role,name) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET role=excluded.role, name=excluded.name').run(id, role, name);
  notify(id, '🎉 Sizga ' + ({ admin: 'ADMIN', manager: 'MENEJER', cashier: 'KASSIR' })[role] + ' huquqi berildi. Ilovani oching — “🔐 Admin” tugmasi paydo bo‘ladi.');
  res.json({ ok: true });
});
app.delete('/api/admin/staff/:id', auth, admin, (req, res) => {
  res.json({ ok: db.prepare('DELETE FROM staff_users WHERE telegram_id=?').run(String(req.params.id)).changes > 0 });
});
app.post('/api/admin/backup', auth, admin, async (req, res) => {
  if (!bot) return res.status(503).json({ error: 'Bot ulanmagan (BOT_TOKEN va WEBAPP_URL tekshiring).' });
  if (!adminIds().length) return res.status(503).json({ error: 'ADMIN_IDS sozlanmagan.' });
  res.json({ ok: await sendBackup() });
});

require('./shop_features')({ app, db, auth, admin, staff });

channel.init({ app, db, auth, admin, getSetting, setSetting, adminIds, usdRate, usdOk, toUzs, money, productHooks, scheduleBackup: () => { clearTimeout(bkTimer); bkTimer = setTimeout(sendBackup, 60000); } });

app.use((err, req, res, next) => { // noto‘g‘ri JSON va h.k.
  if (res.headersSent) return next(err);
  res.status(err.status || 500).json({ error: err.status === 400 ? 'So‘rov noto‘g‘ri.' : 'Serverda xatolik.' });
});

const port = Number(process.env.PORT || 3000);
app.listen(port, '0.0.0.0', () => console.log('KALIBR MOBILE Mini App ready on port ' + port));

if (process.env.BOT_TOKEN && process.env.WEBAPP_URL && process.env.WEBAPP_URL.startsWith('https://')) {
  const TelegramBot = require('node-telegram-bot-api');
  const url = process.env.WEBAPP_URL;
  bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });
  // MUHIM: oddiy (keyboard) tugma orqali ochilganda Telegram initData bermaydi,
  // shuning uchun ariza/admin ishlamaydi. Inline tugma va Menu tugmasi ishlatiladi.
  bot.setChatMenuButton({ menu_button: JSON.stringify({ type: 'web_app', text: '📱 Ilova', web_app: { url } }) })
    .catch(e => console.error('MenuButton:', e.message));
  bot.getMe().then(me => { botUser = me.username || ''; }).catch(() => {});
  const upsertUser = u => { try { db.prepare('INSERT INTO users(telegram_id,name,username) VALUES(?,?,?) ON CONFLICT(telegram_id) DO UPDATE SET name=excluded.name, username=excluded.username, blocked=0').run(String(u.id), String(u.first_name || '').slice(0, 80), String(u.username || '').slice(0, 40)); } catch (_) {} };
  bot.onText(/\/start(?:\s+(\w+))?/, async (msg, m) => {
    try {
      upsertUser(msg.from);
      const payload = m && m[1] || '';
      const referral = /^ref(\\d+)$/.exec(payload);
      if (referral && referral[1] !== String(msg.from.id)) {
        try { db.prepare('INSERT OR IGNORE INTO referrals(referrer_id,referred_id) VALUES(?,?)').run(referral[1], String(msg.from.id)); } catch (_) {}
      }
      if (m && /^p\d+$/.test(m[1] || '')) return bot.sendMessage(msg.chat.id, '📱 Telefonni ko‘rish uchun tugmani bosing 👇', { reply_markup: { inline_keyboard: [[{ text: '📱 Ochish', web_app: { url: url + (url.includes('?') ? '&' : '?') + 'p=' + m[1].slice(1) } }]] } });
      if (m && m[1] === 'support') { db.prepare('INSERT INTO support_sessions(telegram_id) VALUES(?) ON CONFLICT(telegram_id) DO UPDATE SET started_at=CURRENT_TIMESTAMP').run(String(msg.from.id)); return bot.sendMessage(msg.chat.id, '🆘 TEXNIK YORDAM\n\nMurojaatingizni shu chatga yozing yoki rasm yuboring. Xabaringiz operatorga tartibli ko‘rinishda yetkaziladi. Javob shu chatga keladi.\n\nBekor qilish: /cancel'); }
      await bot.sendMessage(msg.chat.id, '📱 KALIBR MOBILE', { reply_markup: { remove_keyboard: true } });
      const inviteUrl = 'https://t.me/' + botUser + '?start=ref' + msg.from.id;
      const shareUrl = 'https://t.me/share/url?url=' + encodeURIComponent(inviteUrl) + '&text=' + encodeURIComponent('📱 KALIBR MOBILE — telefonlarni qulay shartlarda xarid qiling!');
      const invited = db.prepare('SELECT COUNT(*) n FROM referrals WHERE referrer_id=?').get(String(msg.from.id)).n;
      await bot.sendMessage(msg.chat.id, 'Telefonlarni ko‘ring, oylik to‘lovni hisoblang va ariza yuboring.\\n\\n🎁 Do‘stlaringizni taklif qiling! Taklif qilganlaringiz: ' + invited, {
        reply_markup: { inline_keyboard: [[{ text: '📱 Ilovani ochish', web_app: { url } }], [{ text: '🎁 Do‘stni taklif qilish', url: shareUrl }], [{ text: '🆘 Texnik yordam', callback_data: 'support' }]] }
      });
      if (adminIds().includes(String(msg.from.id))) bot.sendMessage(msg.chat.id, '👨‍💼 Admin: mijoz yozsa xabar shu yerga keladi. Javob berish uchun xabarga REPLY qiling — javob mijozga yetadi.');
    } catch (e) { console.error('/start:', e.message); }
  });
  bot.onText(/^\/stopads(?:@\w+)?\s*$/i, msg => {
    if (msg.chat.type !== 'private') return;
    upsertUser(msg.from);
    db.prepare('UPDATE users SET ads_enabled=0 WHERE telegram_id=?').run(String(msg.from.id));
    bot.sendMessage(msg.chat.id, '🔕 Reklama xabarlari to‘xtatildi. Qayta yoqish uchun /startads buyrug‘ini yuboring.').catch(() => {});
  });
  bot.onText(/^\/cancel(?:@\w+)?\s*$/i, msg => { if(msg.chat.type!=='private')return; db.prepare('DELETE FROM support_sessions WHERE telegram_id=?').run(String(msg.from.id)); bot.sendMessage(msg.chat.id,'✅ Texnik yordam rejimi yopildi. Qayta murojaat qilish uchun “🆘 Texnik yordam” tugmasini bosing.').catch(()=>{}); });
  bot.onText(/^\/startads(?:@\w+)?\s*$/i, msg => {
    if (msg.chat.type !== 'private') return;
    upsertUser(msg.from);
    db.prepare('UPDATE users SET ads_enabled=1,blocked=0 WHERE telegram_id=?').run(String(msg.from.id));
    bot.sendMessage(msg.chat.id, '🔔 Reklama xabarlari yoqildi. Kuniga 3 martagacha mahsulot tavsiyasi olasiz.').catch(() => {});
  });
  bot.on('callback_query', q => {
    if (q.data !== 'marketing:off') return;
    const uid=String(q.from.id);
    db.prepare('UPDATE users SET ads_enabled=0 WHERE telegram_id=?').run(uid);
    bot.answerCallbackQuery(q.id,{text:'Reklama xabarlari to‘xtatildi.'}).catch(()=>{});
    if(q.message) bot.editMessageReplyMarkup({inline_keyboard:[]},{chat_id:q.message.chat.id,message_id:q.message.message_id}).catch(()=>{});
    bot.sendMessage(uid,'🔕 Reklama xabarlari o‘chirildi. Qayta yoqish: /startads').catch(()=>{});
  });
  bot.onText(/^\/id(@\w+)?\s*$/, msg => bot.sendMessage(msg.chat.id, msg.chat.type === 'private' ? '🆔 Sizning Telegram ID raqamingiz: ' + msg.from.id : '🆔 Bu guruhning ID raqami: ' + msg.chat.id + '\nUni admin paneldagi Sozlamalar → Guruh bo‘limiga kiriting.').catch(() => {}));
  bot.on('callback_query', q => {
    const ap = /^ap:(\d+):(approved|rejected)$/.exec(q.data || '');
    if (ap) { // guruh/DM dagi tugmalar orqali ariza holatini o‘zgartirish
      const alert = text => bot.answerCallbackQuery(q.id, { text, show_alert: true }).catch(() => {});
      if (!staffIds().includes(String(q.from.id))) return alert('Bu tugma faqat xodimlar uchun.');
      const id = Number(ap[1]), st = ap[2];
      let a;
      try { a = changeStatus(id, st); } catch (e) { return alert(e.message); }
      if (!a) return alert('Ariza topilmadi (o‘chirilgan).');
      const who = [q.from.first_name, q.from.username ? '@' + q.from.username : ''].filter(Boolean).join(' ');
      try { db.prepare('INSERT INTO audit(actor,role,text) VALUES(?,?,?)').run(who + ' (' + q.from.id + ')', 'bot', 'Ariza #' + id + ': ' + STATUS_UZ[st] + ' (tugma orqali)'); } catch (_) {}
      if (a.status !== st) {
        const p = db.prepare('SELECT name FROM products WHERE id=?').get(a.product_id);
        notify(a.telegram_id, '📋 Arizangiz #' + id + ' (' + (p ? p.name : '') + ')\nHolat: ' + STATUS_UZ[st]);
        if (st === 'approved') sendContract(id, null, true).catch(e => console.error('Contract:', e.message));
      }
      bot.answerCallbackQuery(q.id, { text: 'Holat: ' + STATUS_UZ[st] }).catch(() => {});
      if (q.message) bot.editMessageText(appCard(id) + '\n✍️ ' + who, { chat_id: q.message.chat.id, message_id: q.message.message_id, disable_web_page_preview: true }).catch(() => {});
      return;
    }
    if (q.data === 'support') { const uid=String(q.from.id); db.prepare('INSERT INTO support_sessions(telegram_id) VALUES(?) ON CONFLICT(telegram_id) DO UPDATE SET started_at=CURRENT_TIMESTAMP').run(uid); bot.answerCallbackQuery(q.id,{text:'Texnik yordam yoqildi'}).catch(() => {}); bot.sendMessage(q.message.chat.id, '🆘 TEXNIK YORDAM\n\nMurojaatingizni shu chatga yozing yoki rasm yuboring. Xabaringiz operatorga tartibli ko‘rinishda yetkaziladi. Javob shu chatga keladi.\n\nBekor qilish: /cancel').catch(() => {}); }
  });
  const hits = new Map();
  bot.on('message', async msg => { // texnik yordam: mijoz -> adminlar, admin REPLY -> mijoz
    try {
      if (msg.chat.type !== 'private' || msg.web_app_data || /^\/(start|help|id|cancel)\b/.test(msg.text || '')) return;
      const uid = String(msg.from.id);
      if (staffIds().includes(uid)) {
        const rt = msg.reply_to_message;
        const m = rt && db.prepare('SELECT user_id FROM support_msgs WHERE admin_chat=? AND admin_msg=?').get(String(msg.chat.id), rt.message_id);
        if (!m) return;
        await bot.sendMessage(m.user_id, '👨‍💼 Texnik yordam javobi:');
        await bot.copyMessage(m.user_id, msg.chat.id, msg.message_id);
        return bot.sendMessage(msg.chat.id, '✅ Mijozga yuborildi.', { reply_to_message_id: msg.message_id });
      }
      if (!db.prepare('SELECT 1 FROM support_sessions WHERE telegram_id=?').get(uid)) return;
      upsertUser(msg.from);
      const t = (hits.get(uid) || []).filter(x => Date.now() - x < 60000);
      if (t.length >= 8) return;
      t.push(Date.now()); hits.set(uid, t);
      const who = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ') + (msg.from.username ? ' (@' + msg.from.username + ')' : '') + ' · ID ' + uid;
      for (const a of staffIds()) {
        const h = await bot.sendMessage(a, '🆘 TEXNIK YORDAM MUROJAATI\n━━━━━━━━━━━━━━\n👤 Mijoz: ' + who + '\n🆔 ID: ' + uid + '\n🕒 Vaqt: ' + new Date().toLocaleString('uz-UZ',{timeZone:'Asia/Tashkent'}) + '\n\n📩 Quyidagi xabarga REPLY qilib mijozga javob bering.');
        const c = await bot.copyMessage(a, msg.chat.id, msg.message_id);
        for (const mid of [h.message_id, c.message_id]) db.prepare('INSERT OR REPLACE INTO support_msgs(admin_chat,admin_msg,user_id) VALUES(?,?,?)').run(String(a), mid, uid);
      }
      bot.sendMessage(msg.chat.id, '✅ Murojaatingiz operatorga yuborildi. Javob shu chatga keladi.');
    } catch (e) { console.error('Support:', e.message); }
  });
  const tz = () => new Date(Date.now() + 5 * 3600 * 1000); // Toshkent vaqti (UTC+5), UTC getter'lar bilan o‘qiladi
  async function runReminders() {
    const now = tz(), hour = now.getUTCHours();
    if (hour < 10 || hour >= 20) return; // kechasi xabar yubormaymiz
    const days = Number(getSetting('remind_days', '3'));
    if (days > 0) { // yoqqan telefon + 12/18/24 oylik to‘lovlar
      const us = db.prepare("SELECT u.telegram_id id FROM users u WHERE u.blocked=0 AND EXISTS(SELECT 1 FROM favorites f JOIN products p ON p.id=f.product_id AND p.active=1 AND p.stock>0 WHERE f.telegram_id=u.telegram_id) AND (u.last_remind='' OR julianday('now')-julianday(u.last_remind)>=?) LIMIT 25").all(days);
      for (const u of us) {
        const ps = db.prepare('SELECT p.* FROM favorites f JOIN products p ON p.id=f.product_id WHERE f.telegram_id=? AND p.active=1 AND p.stock>0 ORDER BY f.created_at DESC LIMIT 3').all(u.id);
        const lines = ps.map(p => '📱 ' + p.name + ' — ' + money(p.price) + '\n' + [12, 18, 24].map(mm => '   ' + mm + ' oy: ' + money(Math.ceil(p.price * (1 + markupFor(mm) / 100) / mm)) + '/oy').join('\n'));
        await sendUser(u.id, '❤️ Sizga yoqqan telefon' + (ps.length > 1 ? 'lar' : '') + ':\n\n' + lines.join('\n\n') + '\n\nAriza qoldiring — tez javob beramiz 👇', appBtn());
        db.prepare("UPDATE users SET last_remind=datetime('now') WHERE telegram_id=?").run(u.id);
        await new Promise(r => setTimeout(r, 80));
      }
    }
    const today = now.toISOString().slice(0, 10), tmr = new Date(now.getTime() + 86400000); // oylik to‘lovdan 1 kun oldin
    const apps = db.prepare("SELECT a.*, p.name pname FROM applications a LEFT JOIN products p ON p.id=a.product_id WHERE a.status IN ('approved','preparing','shipping','delivered') AND a.pay_type='installment' AND a.months>0 AND a.approved_at!='' AND a.last_pay_remind!=?").all(today);
    for (const a of apps) {
      const ap = new Date(new Date(a.approved_at.replace(' ', 'T') + 'Z').getTime() + 5 * 3600 * 1000);
      const passed = (tmr.getUTCFullYear() * 12 + tmr.getUTCMonth()) - (ap.getUTCFullYear() * 12 + ap.getUTCMonth());
      if (tmr.getUTCDate() !== Math.min(ap.getUTCDate(), 28) || passed < 1 || passed > a.months) continue;
      await sendUser(a.telegram_id, '⏰ Eslatma: ertaga oylik to‘lov kuni.\n📱 ' + (a.pname || '') + '\n💳 To‘lov: ' + money(a.monthly) + ' (' + passed + '/' + a.months + '-oy)');
      db.prepare('UPDATE applications SET last_pay_remind=? WHERE id=?').run(today, a.id);
    }
  }
  const marketingSlots=[{hour:10,slot:'10:00'},{hour:15,slot:'15:00'},{hour:20,slot:'20:00'}];
  const marketingNow=()=>{const p={};new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Tashkent',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date()).forEach(x=>{if(x.type!=='literal')p[x.type]=x.value});return {date:p.year+'-'+p.month+'-'+p.day,hour:Number(p.hour),minute:Number(p.minute)}};
  const marketingProductFor=uid=>db.prepare(`SELECT p.* FROM product_views v JOIN products p ON p.id=v.product_id WHERE v.telegram_id=? AND p.active=1 AND p.stock>0 ORDER BY v.viewed_at DESC LIMIT 1`).get(uid)||db.prepare('SELECT * FROM products WHERE active=1 AND stock>0 ORDER BY price ASC,id DESC LIMIT 1').get();
  let marketingBusy=false;
  async function runMarketing(){
    if(marketingBusy)return;
    const now=marketingNow(),slot=marketingSlots.find(x=>x.hour===now.hour&&now.minute<=2);if(!slot)return;
    marketingBusy=true;
    try{
      const users=db.prepare("SELECT telegram_id FROM users WHERE blocked=0 AND ads_enabled=1 AND NOT EXISTS(SELECT 1 FROM marketing_sends m WHERE m.telegram_id=users.telegram_id AND m.send_date=? AND m.slot=?)").all(now.date,slot.slot);
      for(const row of users){
        const uid=String(row.telegram_id),p=marketingProductFor(uid);if(!p)break;
        let images=[];try{images=JSON.parse(p.images||'[]')}catch(_){}
        const photo=images[0]||p.image||'',link='https://t.me/'+botUser+'?start=p'+p.id;
        const monthly12=Math.ceil(Number(p.price)*(1+markupFor(12)/100)/12);
        const caption=['📱 KALIBR MOBILE','', '📱 Siz ko‘rgan mahsulot: '+p.name, '💵 Naqd narxi: '+Number(p.price).toLocaleString('uz-UZ')+' so‘m', '💳 12 oyga: '+monthly12.toLocaleString('uz-UZ')+' so‘mdan / oyiga', '', '📦 Mavjud: '+Number(p.stock)+' dona', '🚚 Yetkazib berish mavjud', '', 'Batafsil ma’lumot va buyurtma uchun tugmani bosing.', '', 'Reklama xabarlarini to‘xtatish: /stopads'].join('\n');
        try{
          const opts={reply_markup:{inline_keyboard:[[{text:'📱 Batafsil ko‘rish',url:link}]]}};
          if(photo)await bot.sendPhoto(uid,photo,{...opts,caption:caption.slice(0,1000)});else await bot.sendMessage(uid,caption,opts);
          db.prepare('INSERT OR IGNORE INTO marketing_sends(telegram_id,send_date,slot,product_id) VALUES(?,?,?,?)').run(uid,now.date,slot.slot,p.id);
        }catch(e){if(/blocked|deactivated|chat not found/i.test(e.message||''))db.prepare('UPDATE users SET blocked=1 WHERE telegram_id=?').run(uid);else console.error('Marketing send '+uid+':',e.message)}
        await new Promise(resolve=>setTimeout(resolve,45));
      }
    }finally{marketingBusy=false}
  }
  setTimeout(()=>runMarketing().catch(e=>console.error('Marketing:',e.message)),5000);
  setInterval(()=>runMarketing().catch(e=>console.error('Marketing:',e.message)),60000);
  setTimeout(() => runReminders().catch(e => console.error('Reminders:', e.message)), 90000);
  setInterval(() => runReminders().catch(e => console.error('Reminders:', e.message)), 30 * 60 * 1000);
  setInterval(() => runOverdue().catch(e => console.error('Overdue:', e.message)), 60 * 60 * 1000);
  bot.on('document', async msg => { // admin zaxira faylini yuborsa — tiklanadi
    try {
      if (msg.chat.type !== 'private' || !adminIds().includes(String(msg.from.id))) return;
      const d = msg.document;
      if (!/\.json$/i.test(d.file_name || '') || Number(d.file_size || 0) > 19 * 1024 * 1024) return;
      const data = JSON.parse(await (await fetch(await bot.getFileLink(d.file_id))).text());
      restoreBackup(data);
      bot.sendMessage(msg.chat.id, '✅ Tiklandi: ' + data.products.length + ' ta telefon, ' + data.applications.length + ' ta ariza.');
    } catch (e) { bot.sendMessage(msg.chat.id, '❌ Tiklab bo‘lmadi: ' + e.message); }
  });
  (async () => { // baza bo‘sh bo‘lsa (deploydan keyin) — qadalgan zaxiradan o‘zi tiklaydi
    try {
      if (db.prepare('SELECT (SELECT COUNT(*) FROM products)+(SELECT COUNT(*) FROM applications) c').get().c !== 0) return;
      for (const id of adminIds()) {
        const doc = (await bot.getChat(id)).pinned_message && (await bot.getChat(id)).pinned_message.document;
        if (!doc || !/\.json$/i.test(doc.file_name || '')) continue;
        restoreBackup(JSON.parse(await (await fetch(await bot.getFileLink(doc.file_id))).text()));
        notify(id, '♻️ Baza bo‘sh edi — oxirgi zaxiradan avtomatik tiklandi.');
        break;
      }
    } catch (e) { console.error('AutoRestore:', e.message); }
  })();
  bot.on('polling_error', err => console.error('Telegram polling:', err.message));
  channel.attachBot(bot); // kanal postlarini katalogga avtomatik qo‘shish
} else {
  console.warn('BOT_TOKEN yoki WEBAPP_URL (https://...) sozlanmagan — bot ishlamaydi.');
}
