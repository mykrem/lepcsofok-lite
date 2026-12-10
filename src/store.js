// Egyszerű JSON-alapú tároló. Csak felhasználói adatokat (passkey, titkosított
// Gemini kulcs, szintbecslés, eredmény-napló) tárol — feladatot SOHA.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.DATA_DIR || path.resolve('data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');

fs.mkdirSync(DATA_DIR, { recursive: true });

// --- Szerver titok (session aláírás + kulcs titkosítás) ---
function loadSecret() {
  if (process.env.APP_SECRET) {
    return crypto.createHash('sha256').update(process.env.APP_SECRET).digest();
  }
  if (fs.existsSync(SECRET_FILE)) return Buffer.from(fs.readFileSync(SECRET_FILE, 'utf8').trim(), 'hex');
  const s = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_FILE, s.toString('hex'), { mode: 0o600 });
  return s;
}
export const SECRET = loadSecret();
const ENC_KEY = crypto.createHmac('sha256', SECRET).update('gemini-key-encryption').digest();

export function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), enc].map((b) => b.toString('base64')).join('.');
}
export function decrypt(blob) {
  if (!blob) return null;
  try {
    const [iv, tag, enc] = blob.split('.').map((s) => Buffer.from(s, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', ENC_KEY, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(enc), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}

// --- Adatbázis ---
let db = { users: {}, credentials: {} };
if (fs.existsSync(DB_FILE)) {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    console.error('db.json olvasási hiba, biztonsági mentés készül:', e.message);
    fs.copyFileSync(DB_FILE, DB_FILE + '.broken-' + Date.now());
  }
}
db.users ||= {};
db.credentials ||= {};

let saveTimer = null;
export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 300);
}
export function flush() {
  clearTimeout(saveTimer);
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE);
}
process.on('SIGTERM', () => { flush(); process.exit(0); });
process.on('SIGINT', () => { flush(); process.exit(0); });

export const SKILLS = ['grammar', 'vocabulary', 'listening', 'speaking', 'writing'];

export function createUser(name, id = crypto.randomBytes(16).toString('base64url')) {
  if (db.users[id]) throw new Error('A fiókazonosító már létezik.');
  const now = Date.now();
  const user = {
    id,
    name,
    createdAt: now,
    passkeys: [],
    geminiKey: null,
    groqKey: null,
    metaKey: null,
    settings: { textModel: null, ttsModel: null, voice: 'Kore', dailyGoal: 10 },
    ratings: Object.fromEntries(SKILLS.map((s) => [s, { r: 150, n: 0 }])),
    log: [], // {t, skill, type, d, s, topic}
    topics: {}, // topic -> {wrong, total, last}
    snapshots: {}, // YYYY-MM-DD -> {overall, skills}
  };
  db.users[id] = user;
  save();
  return user;
}

export const getUser = (id) => db.users[id] || null;

export function addPasskey(user, cred) {
  user.passkeys.push(cred);
  db.credentials[cred.id] = user.id;
  save();
}

export function findByCredential(credId) {
  const uid = db.credentials[credId];
  if (!uid) return null;
  const user = db.users[uid];
  if (!user) return null;
  const pk = user.passkeys.find((p) => p.id === credId);
  return pk ? { user, pk } : null;
}

export function deleteUser(user) {
  for (const p of user.passkeys) delete db.credentials[p.id];
  delete db.users[user.id];
  flush();
}

/** Külső szöveges szolgáltatók visszafejtett kulcsai: { groq: '…', meta: '…' } (csak a megadottak). */
export function providerKeys(user) {
  const out = {};
  for (const p of ['groq', 'meta']) {
    const k = user[`${p}Key`] ? decrypt(user[`${p}Key`]) : null;
    if (k) out[p] = k;
  }
  return out;
}
