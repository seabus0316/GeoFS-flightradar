// server.js (混合版 - Socket.IO + WebSocket)
// ✅ v2 新增：FlightSession 歷史紀錄 + Discord OAuth + 緊急 Squawk 警報
require('dotenv').config();
const express = require('express');
const http = require('http');
const fs = require('fs');
const WebSocket = require('ws');
const path = require('path');
const mongoose = require('mongoose');
const multer = require('multer');
const mime = require('mime-types');
const FormData = require('form-data');
const fetch = require('node-fetch');
const compression = require('compression');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const { Server: IOServer } = require('socket.io');
const { appendAirlineSubmission } = require('./airline-submission-log');
const { allowPosition, allowControl, TRUSTED_ORIGINS, GEOFS_ORIGIN } = require('./ingest-guard');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });
app.set('trust proxy', true);

// ============ 環境變數 ============
const PORT = process.env.PORT || 3000;
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/geofs_flightradar';
const IMGBB_API_KEY = process.env.IMGBB_API_KEY || '';
const DISCORD_ADMIN_IDS = new Set(
  String(process.env.DISCORD_ADMIN_IDS || '')
    .split(',')
    .map(id => id.trim())
    .filter(Boolean)
);
const AIRLINE_WEBHOOK_URL = process.env.AIRLINE_WEBHOOK_URL || '';
const FLIGHT_WEBHOOK_URL = process.env.FLIGHT_WEBHOOK_URL || ''; // 飛行完成通報
const ALERT_WEBHOOK_URL = process.env.ALERT_WEBHOOK_URL || ''; // 緊急 Squawk 警報
// Discord OAuth
const DISCORD_CLIENT_ID = process.env.DISCORD_CLIENT_ID || '';
const DISCORD_CLIENT_SECRET = process.env.DISCORD_CLIENT_SECRET || '';
const DISCORD_REDIRECT_URI = process.env.DISCORD_REDIRECT_URI || ''; // fallback，當 host 不在白名單內時使用
const JWT_SECRET = process.env.JWT_SECRET || 'change_this_secret';

// 雙網域並行：依照使用者實際訪問的網域動態組 redirect_uri，
// 避免在 A 網域種的 state cookie 被導回 B 網域時讀不到（State mismatch）
const DISCORD_OAUTH_ALLOWED_HOSTS = new Set(
  String(process.env.DISCORD_OAUTH_ALLOWED_HOSTS || 'geofs-flightradar.duckdns.org,geotracker.mooo.com')
    .split(',')
    .map(h => h.trim())
    .filter(Boolean)
);

function getDiscordRedirectUri(req) {
  const host = req.headers.host;
  if (host && DISCORD_OAUTH_ALLOWED_HOSTS.has(host)) {
    return `https://${host}/auth/discord/callback`;
  }
  // 非白名單網域（例如直接用 IP 訪問），退回固定值，避免被偽造 Host header 利用
  return DISCORD_REDIRECT_URI;
}

// ============ 共用變數 ============
const aircrafts = new Map();
const RETENTION_MS = 12 * 60 * 60 * 1000;
const FLIGHT_SESSION_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;
const DEFAULT_REPLAY_WINDOW_MS = 6 * 60 * 60 * 1000;
const MAX_REPLAY_POINTS_PER_AIRCRAFT = 720;
const MIN_REPLAY_BUCKET_MS = 15 * 1000;
const PRUNE_INTERVAL_MS = 5 * 60 * 1000;
const SESSION_SNAPSHOT_MAX_POINTS = 40;

const clients = new Set();
const atcClients = new Set();
const playerClients = new Set();
const ioAtcClients = new Set();
const ioPlayerClients = new Set();
const aircraftBroadcastState = new Map();

const SMART_UPDATE_ENABLED = process.env.SMART_UPDATE_ENABLED !== 'false';
const SMART_UPDATE_MIN_MS = parsePositiveInt(process.env.SMART_UPDATE_MIN_MS, 1500);
const SMART_UPDATE_MAX_MS = parsePositiveInt(process.env.SMART_UPDATE_MAX_MS, 10000);
const SMART_UPDATE_TIERS = [
  { users: 10, intervalMs: 1500 },
  { users: 25, intervalMs: 2500 },
  { users: 50, intervalMs: 4000 },
  { users: 100, intervalMs: 6000 },
  { users: Infinity, intervalMs: 10000 }
];
let lastSmartUpdateIntervalMs = null;

const alertedSquawks = new Map(); // aircraftId → squawk code（防重複警報）
const waypointState = new Map(); // aircraftId → { planHash, triggered }

let lastFlightPointPruneAt = 0;

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function clampNumber(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

// 產生飛機追蹤用的 aircraftId：
// 1. 優先使用客戶端提供的 id
// 2. 其次用 callsign（+ playerId）組成
// 3. 沒有 callsign 時，若已知起點/終點，仍視為有效飛行紀錄，改用 playerId/userId 組成 fallback id
//    （時間不用另外判斷：每筆 position_update 本來就會帶伺服器端 ts，不會缺）
// 三者皆無則視為無效資料，回傳 null（不記錄）
function resolveAircraftId(p) {
  if (p.id) return p.id;
  if (p.callsign) return p.callsign + ':' + (p.playerId || 'p');
  if (p.departure && p.arrival) {
    return 'NOCALL:' + (p.playerId || p.userId || 'p');
  }
  return null;
}

function normalizeFlightLookup(value) {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function normalizeAirlineRegistryValue(value) {
  return String(value || '').trim().toUpperCase().replace(/\s+/g, ' ');
}

function loadAirlineRegistry() {
  const registryPath = path.join(__dirname, 'public', 'airlines.json');
  return JSON.parse(fs.readFileSync(registryPath, 'utf8'));
}

function findExistingAirlineEntry(registry, { icao, iata, name }) {
  const normalizedIcao = normalizeAirlineRegistryValue(icao);
  const normalizedIata = normalizeAirlineRegistryValue(iata);
  const normalizedName = normalizeAirlineRegistryValue(name);

  for (const [key, entry] of Object.entries(registry || {})) {
    const entryIcao = normalizeAirlineRegistryValue(entry?.icao || key);
    const entryIata = normalizeAirlineRegistryValue(entry?.iata);
    const entryName = normalizeAirlineRegistryValue(entry?.name);

    if (normalizedIcao && entryIcao === normalizedIcao) {
      return { field: 'icao', entry };
    }
    if (normalizedIata && entryIata && entryIata === normalizedIata) {
      return { field: 'iata', entry };
    }
    if (normalizedName && entryName && entryName === normalizedName) {
      return { field: 'name', entry };
    }
  }

  return null;
}

function haversineNm(lat1, lon1, lat2, lon2) {
  const R = 3440.065; // Earth radius in nautical miles
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function checkWaypointReminder(payload) {
  const { id: aircraftId, flightPlan, lat, lon, userId, callsign, arrival } = payload;

  // 至少要有 2 個航點，且飛機有綁定用戶
  if (!flightPlan || flightPlan.length < 2 || !userId) return;

  const penultimate = flightPlan[flightPlan.length - 2];
  if (!penultimate || typeof penultimate.lat === 'undefined') return;

  // planHash：用來偵測換了航線就重置觸發狀態
  const planHash = `${flightPlan.length}_${penultimate.lat?.toFixed(3)}_${penultimate.lon?.toFixed(3)}`;
  let state = waypointState.get(aircraftId) || { planHash: null, triggered: false };
  if (state.planHash !== planHash) state = { planHash, triggered: false };

  // 已經觸發過就跳過
  if (state.triggered) { waypointState.set(aircraftId, state); return; }

  // 距離倒數第二航點超過 30 nm 就不處理
  const dist = haversineNm(lat, lon, penultimate.lat, penultimate.lon);
  if (dist > 30) { waypointState.set(aircraftId, state); return; }

  // 查找用戶與提醒設定
  const user = await User.findOne({ geofsUserId: String(userId) }).lean();
  if (!user?.discordId) { state.triggered = true; waypointState.set(aircraftId, state); return; }

  const pref = await ReminderPreference.findOne({ discordId: user.discordId, enabled: true }).lean();
  if (!pref) { state.triggered = true; waypointState.set(aircraftId, state); return; }

  // 航點名稱：優先用 name/id，fallback 座標
  const wpLabel = penultimate.name || penultimate.id ||
    `${penultimate.lat?.toFixed(2)}, ${penultimate.lon?.toFixed(2)}`;

  await PendingNotification.create({
    discordId: user.discordId,
    callsign: callsign || 'N/A',
    arrival: arrival || '',
    penultimateWaypoint: wpLabel,
    sent: false,
  });

  state.triggered = true;
  waypointState.set(aircraftId, state);
  console.log(`[Reminder] Queued for ${user.discordId} (${callsign}) approaching ${wpLabel}`);
}
// ============ Middleware ============
app.use(compression({
  filter: (req, res) => {
    if (req.path && req.path.match(/\.(png|jpg|jpeg|gif|webp)$/i)) {
      return false;
    }
    return compression.filter(req, res);
  }
}));
app.use(cookieParser());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use((req, res, next) => {
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self' https: data: blob:",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https: blob:",
      "style-src 'self' 'unsafe-inline' https:",
      "img-src 'self' data: blob: https:",
      "font-src 'self' data: https:",
      "connect-src 'self' https: wss: ws:",
      "worker-src 'self' blob:",
      "child-src 'self' blob: https://geotracker-atc-chat.vercel.app"
    ].join('; ')
  );
  next();
});
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (GEOFS_ORIGIN.test(origin || '') || TRUSTED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
require('dotenv').config();
const AIRTIME_URL = 'https://smile-code-test.duckdns.org/airtime/api/v1/estimate';

app.post('/api/airtime/estimate', express.json(), async (req, res) => {
  try {
    const upstream = await fetch(AIRTIME_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': process.env.AIRTIME_API_KEY // 依 API 文件改成正確的 header 名稱
      },
      body: JSON.stringify(req.body),
      signal: AbortSignal.timeout(8000)
    });
    res.status(upstream.status).type('json').send(await upstream.text());
  } catch (err) {
    res.status(502).json({ error: 'airtime upstream failed' });
  }
});
// ============ Schemas ============

const photoSchema = new mongoose.Schema({
  file: String, thumb: String, photographer: String, caption: String,
  tags: [String], lat: Number, userId: String, lon: Number,
  discordId: { type: String, index: true, sparse: true },
  rejectReason: String,
  status: { type: String, default: 'pending' },
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
const Photo = mongoose.model('Photo', photoSchema);

const flightPointSchema = new mongoose.Schema({
  aircraftId: { type: String, index: true },
  callsign: String, type: String,
  lat: Number, lon: Number, alt: Number,
  userId: String, flightNo: String,
  departure: String, arrival: String,
  takeoffTime: String, squawk: String,
  flightConfirmed: Boolean,
  speed: Number, heading: Number,
  ts: { type: Number, index: true }
}, { versionKey: false });
const FlightPoint = mongoose.model('FlightPoint', flightPointSchema);

// ✅ 新增：已完成飛行存檔
const flightSessionSchema = new mongoose.Schema({
  aircraftId: { type: String, index: true },
  discordId: { type: String, index: true, sparse: true },
  geofsUserId: { type: String, sparse: true },
  callsign: String,
  flightNo: String,
  type: String,
  departure: String,
  arrival: String,
  startTime: { type: Number, index: true },
  endTime: Number,
  duration: Number,    // 秒
  maxAlt: Number,    // 英尺
  maxSpeed: Number,    // 節
  distanceNm: Number,    // 海里
  expiresAt: { type: Date, index: true },
  trackSnapshot: [{ lat: Number, lon: Number, alt: Number, ts: Number }],
  status: { type: String, default: 'completed' }, // 'completed' | 'aborted'
  landingQuality: { type: String, default: null }, // 'BUTTER' | 'GREAT' | 'ACCEPTABLE' | 'HARD LANDING' | 'CRASH'
  flightConfirmed: { type: Boolean, default: false }
}, { versionKey: false, timestamps: true });
flightSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
const FlightSession = mongoose.model('FlightSession', flightSessionSchema);

const flightHistorySchema = new mongoose.Schema({
  sessionId: { type: mongoose.Schema.Types.ObjectId, index: true, sparse: true },
  aircraftId: { type: String, index: true },
  discordId: { type: String, index: true, sparse: true },
  geofsUserId: { type: String, index: true, sparse: true },
  username: String,
  displayName: String,
  callsign: { type: String, index: true },
  flightNo: String,
  type: String,
  departure: { type: String, index: true },
  arrival: { type: String, index: true },
  startTime: { type: Number, index: true },
  endTime: Number,
  takeoffTime: Number,
  landingTime: Number,
  duration: Number,
  maxAlt: Number,
  maxSpeed: Number,
  distanceNm: Number,
  status: { type: String, default: 'completed', index: true },
  landingQuality: { type: String, default: null }, // 'BUTTER' | 'GREAT' | 'ACCEPTABLE' | 'HARD LANDING' | 'CRASH'
  flightConfirmed: { type: Boolean, default: false }
}, { versionKey: false, timestamps: true });
flightHistorySchema.index({ sessionId: 1 }, { unique: true, sparse: true });
const FlightHistory = mongoose.model('FlightHistory', flightHistorySchema, 'flightHistory');

const DISCONNECT_FINALIZE_GRACE_MS = 90 * 1000;
const NETWORK_OUTAGE_FINALIZE_GRACE_MS = Math.max(
  DISCONNECT_FINALIZE_GRACE_MS,
  Number(process.env.NETWORK_OUTAGE_GRACE_MS || 9 * 60 * 60 * 1000)
);
const COMPLETION_GROUND_ALT_FT = 150;
const COMPLETION_GROUND_SPEED_KTS = 40;
const COMPLETION_STABLE_POINTS = 3;
const MAX_ACTIVE_FLIGHT_POINT_GAP_MS = 15 * 1000;
const RECORD_ALTITUDE_MIN_FT = -1500;
const RECORD_ALTITUDE_MAX_FT = 100000;
const RECORD_SPEED_MIN_KTS = 0;
const RECORD_SPEED_MAX_KTS = 2500;
const pendingFlightFinalizations = new Map();

// ✅ 新增：Discord 用戶帳號
const userSchema = new mongoose.Schema({
  discordId: { type: String, unique: true, index: true },
  username: String,
  displayName: String,   // 顯示名稱（Discord global_name 或 username）
  discriminator: String,
  photos: [String], // Discord avatar URL 陣列
  geofsUserId: { type: String, index: true, sparse: true },
  apiKey: { type: String, index: true, sparse: true },
  lastLoginIp: { type: String, index: true, sparse: true },
  loginIps: { type: [String], default: [] },
  uploadBanned: { type: Boolean, default: false, index: true },
  uploadBanReason: String,
  uploadBanIps: { type: [String], default: [] },
  uploadBannedAt: Date,
  uploadBannedBy: {
    discordId: String,
    username: String,
    displayName: String
  },
  // 管理員權限
  isSuperAdmin: { type: Boolean, default: false },
  managedAirlines: { type: [String], default: [] }, // e.g. ['EVA', 'CAL']
  geofsUpdatedBy: {
    discordId: String,
    username: String,
    displayName: String,
    previousGeofsUserId: String,
    at: Date
  },
  accessToken: String,
  refreshToken: String,
  linkedAt: Date,
  createdAt: { type: Date, default: Date.now }
}, { versionKey: false });
const User = mongoose.model('User', userSchema);

const TOTAL_FLIGHT_TIME_MEDALS = [
  {
    medalId: 'time-gray',
    name: 'First Wing',
    description: 'Logged 1 hour of flight time',
    thresholdSeconds: 1 * 3600,
    iconUrl: '/medals/time-gray.png',
    tier: 'gray'
  },
  {
    medalId: 'time-bronze',
    name: 'Cloud Walker',
    description: 'Logged 10 hours of flight time',
    thresholdSeconds: 10 * 3600,
    iconUrl: '/medals/time-bronze.png',
    tier: 'bronze'
  },
  {
    medalId: 'time-silver',
    name: 'Wind Breaker',
    description: 'Logged 50 hours of flight time',
    thresholdSeconds: 50 * 3600,
    iconUrl: '/medals/time-silver.png',
    tier: 'silver'
  },
  {
    medalId: 'time-gold',
    name: 'Apex Aviator',
    description: 'Logged 100 hours of flight time',
    thresholdSeconds: 100 * 3600,
    iconUrl: '/medals/time-gold.png',
    tier: 'gold'
  }
  ,
  {
    medalId: 'time-glow',
    name: 'Eternal Astral',
    description: 'Logged 300 hours of flight time',
    thresholdSeconds: 300 * 3600,
    iconUrl: '/medals/time-glow.png',
    tier: 'glow'
  }
];
const VISITED_AIRPORTS_MEDALS = [
  {
    medalId: 'visited-gray',
    name: 'First Departure',
    description: 'Visited 5 airports',
    thresholdCount: 5,
    iconUrl: '/medals/visited-gray.png',
    tier: 'gray'
  },
  {
    medalId: 'visited-bronze',
    name: 'Constellation Track',
    description: 'Visited 10 airports',
    thresholdCount: 10,
    iconUrl: '/medals/visited-bronze.png',
    tier: 'bronze'
  },
  {
    medalId: 'visited-silver',
    name: 'Global Tide',
    description: 'Visited 50 airports',
    thresholdCount: 50,
    iconUrl: '/medals/visited-silver.png',
    tier: 'silver'
  },
  {
    medalId: 'visited-gold',
    name: 'Boundless Horizon',
    description: 'Visited 100 airports',
    thresholdCount: 100,
    iconUrl: '/medals/visited-gold.png',
    tier: 'gold'
  },
  {
    medalId: 'visited-glow',
    name: 'Universal Vault',
    description: 'Visited 200 airports',
    thresholdCount: 200,
    iconUrl: '/medals/visited-glow.png',
    tier: 'glow'
  }
];
const medalSchema = new mongoose.Schema({
  medalId: { type: String, required: true },
  name: String,
  description: String,
  iconUrl: String,
  tier: String,
  metric: Number,
  unlockedAt: { type: Date, default: Date.now },
  featured: { type: Boolean, default: false }
}, { _id: false, versionKey: false });

const medalInventorySchema = new mongoose.Schema({
  discordId: { type: String, required: true, unique: true, index: true },
  medals: { type: [medalSchema], default: [] },
  updatedAt: { type: Date, default: Date.now }
}, { versionKey: false });

const MedalInventory = mongoose.model('MedalInventory', medalInventorySchema);

const adminAuditSchema = new mongoose.Schema({
  action: { type: String, index: true },
  targetType: { type: String, index: true },
  targetId: { type: String, index: true },
  admin: {
    discordId: String,
    username: String,
    displayName: String
  },
  before: mongoose.Schema.Types.Mixed,
  after: mongoose.Schema.Types.Mixed,
  createdAt: { type: Date, default: Date.now, index: true }
}, { versionKey: false });
const AdminAudit = mongoose.model('AdminAudit', adminAuditSchema);

// 產生隨機 API Key
function generateApiKey() {
  return require('crypto').randomBytes(24).toString('hex');
}

function normalizeIp(ip) {
  return String(ip || '')
    .trim()
    .replace(/^::ffff:/, '')
    .replace(/^\[|\]$/g, '');
}

function getRequestIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map(normalizeIp)
    .find(Boolean);
  return normalizeIp(forwarded || req.ip || req.socket?.remoteAddress || '');
}

function uniqueStrings(values) {
  return [...new Set((values || []).map(v => String(v || '').trim()).filter(Boolean))];
}

// 把 User document 轉成前端期望的格式
function formatUserForClient(user) {
  return {
    authenticated: true,
    user: {
      discordId: user.discordId,
      displayName: user.displayName || user.username,
      username: user.username,
      photos: user.photos || [],
      apiKey: user.apiKey || null,
      geofsUserId: user.geofsUserId || null,
      uploadBanned: Boolean(user.uploadBanned),
      uploadBanReason: user.uploadBanReason || null
    },
    admin: {
      isSuperAdmin: user.isSuperAdmin || false,
      managedAirlines: user.managedAirlines || []
    }
  };
}
const ReminderPreference = mongoose.model('ReminderPreference', new mongoose.Schema({
  discordId: { type: String, unique: true, index: true },
  enabled: { type: Boolean, default: true },
  updatedAt: { type: Date, default: Date.now },
}, { versionKey: false }));

const PendingNotification = mongoose.model('PendingNotification', new mongoose.Schema({
  discordId: String,
  callsign: String,
  arrival: String,
  penultimateWaypoint: String,
  sent: { type: Boolean, default: false, index: true },
  createdAt: { type: Date, default: Date.now, expires: '7d' },
}, { versionKey: false }));

const PhotoNotification = mongoose.model('PhotoNotification', new mongoose.Schema({
  discordId: String,
  photoId: String,
  type: { type: String, enum: ['approved', 'rejected'] },
  caption: String,
  thumbUrl: String,
  rejectReason: String,
  sent: { type: Boolean, default: false, index: true },
  createdAt: { type: Date, default: Date.now, expires: '7d' },
}, { versionKey: false }));
// ============ MongoDB 連線 ============
mongoose.connect(MONGODB_URI)
  .then(async () => {
    console.log('✅ MongoDB connected');
    await FlightPoint.collection.createIndex({ aircraftId: 1, ts: 1 });
    await FlightPoint.collection.createIndex({ ts: 1 });
    await FlightSession.collection.createIndex({ startTime: -1 });
    await FlightSession.collection.createIndex({ discordId: 1 });
    await FlightSession.collection.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await FlightHistory.collection.createIndex({ startTime: -1 });
    await FlightHistory.collection.createIndex({ discordId: 1 });
    await FlightHistory.collection.createIndex({ geofsUserId: 1 });
    await FlightHistory.collection.createIndex({ sessionId: 1 }, { unique: true, sparse: true });
    await User.collection.createIndex({ discordId: 1 }, { unique: true });
    await User.collection.createIndex({ geofsUserId: 1 }, { sparse: true });
    await User.collection.createIndex({ loginIps: 1 });
    await User.collection.createIndex({ uploadBanned: 1, uploadBanIps: 1 });
    await MedalInventory.collection.createIndex({ discordId: 1 }, { unique: true });
    console.log('✅ MongoDB indexes created');
    await maintainFlightSessions();
    await backfillFlightHistoryFromSessions();
  })
  .catch(err => console.error('MongoDB connection error:', err));

// ============ 工具函數 ============

function simplifyTrack(track, maxPoints = 1000) {
  if (track.length <= maxPoints) return track;
  const timeSpan = track[track.length - 1].ts - track[0].ts;
  const targetInterval = timeSpan / maxPoints;
  const simplified = [track[0]];
  let lastTime = track[0].ts;
  for (let i = 1; i < track.length - 1; i++) {
    const point = track[i];
    const timeDiff = point.ts - lastTime;
    const altChange = Math.abs(point.alt - track[i - 1].alt);
    const speedChange = Math.abs(point.speed - track[i - 1].speed);
    if (timeDiff >= targetInterval || altChange > 500 || speedChange > 50) {
      simplified.push(point);
      lastTime = point.ts;
    }
  }
  simplified.push(track[track.length - 1]);
  return simplified;
}

function isRecordAltitude(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= RECORD_ALTITUDE_MIN_FT && num <= RECORD_ALTITUDE_MAX_FT;
}

function isRecordSpeed(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= RECORD_SPEED_MIN_KTS && num <= RECORD_SPEED_MAX_KTS;
}

function sanitizeRecordAltitude(value) {
  return isRecordAltitude(value) ? Number(value) : null;
}

function sanitizeRecordSpeed(value) {
  return isRecordSpeed(value) ? Number(value) : null;
}

function sanitizeFlightHistoryRecord(record) {
  if (!record) return record;
  return {
    ...record,
    maxAlt: sanitizeRecordAltitude(record.maxAlt) ?? 0,
    maxSpeed: sanitizeRecordSpeed(record.maxSpeed) ?? 0
  };
}

function buildSessionTrackSnapshot(track) {
  return simplifyTrack(track, SESSION_SNAPSHOT_MAX_POINTS)
    .map(({ lat, lon, alt, ts }) => ({ lat, lon, alt: sanitizeRecordAltitude(alt) ?? 0, ts }));
}

function getFlightSessionExpiryDate(baseTime) {
  const baseMs = Number.isFinite(baseTime) ? baseTime : Date.now();
  return new Date(baseMs + FLIGHT_SESSION_RETENTION_MS);
}

function clearPendingFlightFinalization(aircraftId) {
  const pending = pendingFlightFinalizations.get(aircraftId);
  if (!pending) return false;
  clearTimeout(pending.timer);
  pendingFlightFinalizations.delete(aircraftId);
  return true;
}

function inferFlightCompletionStatus(docs, requestedStatus = 'completed') {
  if (requestedStatus !== 'completed') return requestedStatus;
  if (!Array.isArray(docs) || docs.length < COMPLETION_STABLE_POINTS) return 'aborted';

  const hasFormalFlight = docs.some(point => point.flightConfirmed === true) ||
    docs.some(point => String(point.departure || '').trim() && String(point.arrival || '').trim());
  if (!hasFormalFlight) return 'aborted';

  const hasTakeoff = docs.some(point => String(point.takeoffTime || '').trim());
  if (!hasTakeoff) return 'aborted';

  const hasAirborneSegment = docs.some(point => {
    const alt = Number(point.alt);
    const speed = Number(point.speed);
    return (Number.isFinite(alt) && alt > COMPLETION_GROUND_ALT_FT) ||
      (Number.isFinite(speed) && speed > COMPLETION_GROUND_SPEED_KTS);
  });
  if (!hasAirborneSegment) return 'aborted';

  const tail = docs.slice(-COMPLETION_STABLE_POINTS);
  const grounded = tail.every(point => {
    const alt = Number(point.alt);
    const speed = Number(point.speed);
    return Number.isFinite(alt) &&
      Number.isFinite(speed) &&
      alt <= COMPLETION_GROUND_ALT_FT &&
      speed <= COMPLETION_GROUND_SPEED_KTS;
  });

  return grounded ? 'completed' : 'aborted';
}

function scheduleFlightFinalization(aircraftId, requestedStatus = 'completed', delayMs = DISCONNECT_FINALIZE_GRACE_MS) {
  if (!aircraftId) return;

  const existing = pendingFlightFinalizations.get(aircraftId);
  if (existing && existing.requestedStatus === 'aborted') {
    requestedStatus = 'aborted';
  }
  clearPendingFlightFinalization(aircraftId);

  const timer = setTimeout(async () => {
    pendingFlightFinalizations.delete(aircraftId);
    try {
      const finalized = await finalizeFlightSession(aircraftId, requestedStatus);
      if (finalized) {
        broadcastToATC({ type: 'aircraft_track_clear', payload: { aircraftId } });
      }
    } catch (err) {
      console.error('scheduled finalize error', err);
    }
  }, Math.max(0, delayMs));

  pendingFlightFinalizations.set(aircraftId, {
    requestedStatus,
    timer,
    scheduledAt: Date.now()
  });
}

function buildFlightHistoryDocument(session, user = null) {
  const sessionId = session._id || session.sessionId || null;
  const history = {
    aircraftId: session.aircraftId || '',
    discordId: session.discordId || user?.discordId || null,
    geofsUserId: session.geofsUserId || user?.geofsUserId || null,
    username: user?.username || session.username || '',
    displayName: user?.displayName || session.displayName || '',
    callsign: session.callsign || 'UNK',
    flightNo: session.flightNo || '',
    type: session.type || '',
    departure: session.departure || '',
    arrival: session.arrival || '',
    startTime: session.startTime || null,
    endTime: session.endTime || null,
    takeoffTime: session.startTime || null,
    landingTime: session.endTime || null,
    duration: session.duration || 0,
    maxAlt: sanitizeRecordAltitude(session.maxAlt) ?? 0,
    maxSpeed: sanitizeRecordSpeed(session.maxSpeed) ?? 0,
    distanceNm: session.distanceNm || 0,
    status: session.status || 'completed',
    landingQuality: session.landingQuality || null,
    flightConfirmed: Boolean(session.flightConfirmed)
  };
  if (sessionId) history.sessionId = sessionId;
  return history;
}

async function upsertFlightHistoryFromSession(session, user = null) {
  const history = buildFlightHistoryDocument(session, user);
  if (!history.departure && !history.arrival) {
    return null;
  }

  if (!history.sessionId) {
    return FlightHistory.create(history);
  }

  await FlightHistory.updateOne(
    { sessionId: history.sessionId },
    { $set: history },
    { upsert: true }
  );
  return FlightHistory.findOne({ sessionId: history.sessionId }).lean();
}

async function recalculateTotalFlightTimeMedal(discordId) {
  if (!discordId) return null;

  const [stats] = await FlightHistory.aggregate([
    { $match: { discordId } },
    { $group: { _id: '$discordId', totalDuration: { $sum: '$duration' } } }
  ]);
  const totalDuration = Number(stats?.totalDuration || 0);

  const existing = await MedalInventory.findOne({ discordId }).lean();
  const previousById = new Map((existing?.medals || []).map(m => [m.medalId, m]));
  const previousFeaturedId = (existing?.medals || []).find(m => m.featured)?.medalId || null;
  // 精選狀態只在本類別（time-*）內有效
  const featuredIsHere = previousFeaturedId?.startsWith('time-') ?? false;

  const timeMedals = TOTAL_FLIGHT_TIME_MEDALS
    .filter(def => totalDuration >= def.thresholdSeconds)
    .map(def => {
      const prev = previousById.get(def.medalId);
      return {
        medalId: def.medalId,
        name: def.name,
        description: def.description,
        iconUrl: def.iconUrl,
        tier: def.tier,
        metric: totalDuration,
        unlockedAt: prev?.unlockedAt || new Date(),
        featured: featuredIsHere && previousFeaturedId === def.medalId
      };
    });

  // 精選的 time medal 不再達標時（極罕見），自動改精選最高等級
  if (featuredIsHere && !timeMedals.some(m => m.featured)) {
    timeMedals.sort((a, b) => {
      const aDef = TOTAL_FLIGHT_TIME_MEDALS.find(d => d.medalId === a.medalId);
      const bDef = TOTAL_FLIGHT_TIME_MEDALS.find(d => d.medalId === b.medalId);
      return (bDef?.thresholdSeconds || 0) - (aDef?.thresholdSeconds || 0);
    });
    if (timeMedals[0]) timeMedals[0].featured = true;
  }

  // 保留非 time-* 類別的 medals（如 visited-*），只替換 time-* 部分
  const otherMedals = (existing?.medals || []).filter(m => !m.medalId.startsWith('time-'));
  const mergedMedals = [...otherMedals, ...timeMedals];

  return MedalInventory.findOneAndUpdate(
    { discordId },
    { $set: { medals: mergedMedals, updatedAt: new Date() } },
    { new: true, upsert: true }
  ).lean();
}
async function recalculateVisitedAirportsMedal(discordId) {
  if (!discordId) return null;

  // 統計所有飛行紀錄中的唯一機場代碼
  const flights = await FlightHistory.find(
    { discordId },
    { departure: 1, arrival: 1, _id: 0 }
  ).lean();

  const INVALID_CODES = new Set(['', 'N/A', 'UNK', 'UNKNOWN', '?', '-', 'NONE', 'NULL']);
  const visitedSet = new Set();
  for (const f of flights) {
    for (const code of [f.departure, f.arrival]) {
      if (!code) continue;
      const normalized = String(code).trim().toUpperCase();
      if (normalized.length >= 3 && !INVALID_CODES.has(normalized)) {
        visitedSet.add(normalized);
      }
    }
  }
  const uniqueAirportCount = visitedSet.size;

  const existing = await MedalInventory.findOne({ discordId }).lean();
  const previousById = new Map((existing?.medals || []).map(m => [m.medalId, m]));
  const previousFeaturedId = (existing?.medals || []).find(m => m.featured)?.medalId || null;
  const featuredIsHere = previousFeaturedId?.startsWith('visited-') ?? false;

  const visitedMedals = VISITED_AIRPORTS_MEDALS
    .filter(def => uniqueAirportCount >= def.thresholdCount)
    .map(def => {
      const prev = previousById.get(def.medalId);
      return {
        medalId: def.medalId,
        name: def.name,
        description: def.description,
        iconUrl: def.iconUrl,
        tier: def.tier,
        metric: uniqueAirportCount,
        unlockedAt: prev?.unlockedAt || new Date(),
        featured: featuredIsHere && previousFeaturedId === def.medalId
      };
    });

  if (featuredIsHere && !visitedMedals.some(m => m.featured)) {
    visitedMedals.sort((a, b) => {
      const aDef = VISITED_AIRPORTS_MEDALS.find(d => d.medalId === a.medalId);
      const bDef = VISITED_AIRPORTS_MEDALS.find(d => d.medalId === b.medalId);
      return (bDef?.thresholdCount || 0) - (aDef?.thresholdCount || 0);
    });
    if (visitedMedals[0]) visitedMedals[0].featured = true;
  }

  // 保留非 visited-* 類別的 medals，只替換 visited-* 部分
  const otherMedals = (existing?.medals || []).filter(m => !m.medalId.startsWith('visited-'));
  const mergedMedals = [...otherMedals, ...visitedMedals];

  return MedalInventory.findOneAndUpdate(
    { discordId },
    { $set: { medals: mergedMedals, updatedAt: new Date() } },
    { new: true, upsert: true }
  ).lean();
}

// 統一入口：一次重算所有 Medal 類別
async function recalculateAllMedals(discordId) {
  if (!discordId) return null;
  await recalculateTotalFlightTimeMedal(discordId);
  return recalculateVisitedAirportsMedal(discordId); // 回傳最終 inventory
}
async function backfillFlightHistoryFromSessions() {
  try {
    let copied = 0;
    while (true) {
      const sessions = await FlightSession.find({
        _id: { $nin: await FlightHistory.distinct('sessionId') }
      })
        .sort({ startTime: -1 })
        .limit(200)
        .lean();

      if (!sessions.length) break;

      for (const session of sessions) {
        const user = session.discordId
          ? await User.findOne({ discordId: session.discordId }).select('discordId geofsUserId username displayName').lean()
          : session.geofsUserId
            ? await User.findOne({ geofsUserId: session.geofsUserId }).select('discordId geofsUserId username displayName').lean()
            : null;
        await upsertFlightHistoryFromSession(session, user);
        copied += 1;
      }

      if (sessions.length < 200) break;
    }

    if (copied) console.log(`[FlightHistory] Backfilled ${copied} sessions`);
  } catch (err) {
    console.error('FlightHistory backfill error', err);
  }
}

async function maintainFlightSessions() {
  try {
    const cutoff = Date.now() - FLIGHT_SESSION_RETENTION_MS;
    const pruneResult = await FlightSession.deleteMany({ startTime: { $lt: cutoff } });
    if (pruneResult.deletedCount) {
      console.log(`[FlightSession] Pruned ${pruneResult.deletedCount} sessions older than ${new Date(cutoff).toISOString()}`);
    }

    let backfilled = 0;
    while (true) {
      const missingExpiry = await FlightSession.find({
        $or: [
          { expiresAt: { $exists: false } },
          { expiresAt: null }
        ]
      })
        .select('_id endTime startTime createdAt')
        .limit(500)
        .lean();

      if (!missingExpiry.length) break;

      const updates = missingExpiry.map(session => {
        const expiryBase = session.endTime || session.startTime || session.createdAt?.getTime();
        return {
          updateOne: {
            filter: { _id: session._id },
            update: { $set: { expiresAt: getFlightSessionExpiryDate(expiryBase) } }
          }
        };
      });

      await FlightSession.bulkWrite(updates, { ordered: false });
      backfilled += missingExpiry.length;

      if (missingExpiry.length < 500) break;
    }

    if (backfilled) {
      console.log(`[FlightSession] Backfilled expiresAt for ${backfilled} sessions`);
    }

    const oversized = await FlightSession.find({
      [`trackSnapshot.${SESSION_SNAPSHOT_MAX_POINTS}`]: { $exists: true }
    })
      .select('_id trackSnapshot')
      .limit(200)
      .lean();

    if (!oversized.length) return;

    let compacted = 0;
    for (const session of oversized) {
      const compactedSnapshot = buildSessionTrackSnapshot(session.trackSnapshot || []);
      await FlightSession.updateOne(
        { _id: session._id },
        { $set: { trackSnapshot: compactedSnapshot } }
      );
      compacted += 1;
    }

    console.log(`[FlightSession] Compacted ${compacted} oversized session snapshots`);
  } catch (err) {
    console.error('FlightSession maintenance error', err);
  }
}

function getReplayBucketMs(startTime, endTime = Date.now()) {
  const windowMs = Math.max(60 * 1000, endTime - startTime);
  const targetBucketMs = Math.ceil(windowMs / MAX_REPLAY_POINTS_PER_AIRCRAFT / 1000) * 1000;
  return Math.max(MIN_REPLAY_BUCKET_MS, targetBucketMs);
}

async function loadReplayTrackForAircraft(aircraftId, startTime, endTime, bucketMs) {
  const docs = await FlightPoint.aggregate([
    { $match: { aircraftId, ts: { $gte: startTime, $lte: endTime } } },
    {
      $project: {
        _id: 0,
        lat: 1,
        lon: 1,
        alt: { $ifNull: ['$alt', 0] },
        speed: { $ifNull: ['$speed', 0] },
        ts: 1,
        bucket: { $subtract: ['$ts', { $mod: ['$ts', bucketMs] }] }
      }
    },
    { $sort: { ts: 1 } },
    {
      $group: {
        _id: '$bucket',
        point: {
          $first: {
            lat: '$lat',
            lon: '$lon',
            alt: '$alt',
            speed: '$speed',
            ts: '$ts'
          }
        }
      }
    },
    { $sort: { 'point.ts': 1 } }
  ]);

  if (!Array.isArray(docs) || docs.length < 2) return null;
  return simplifyTrack(docs.map(doc => doc.point), MAX_REPLAY_POINTS_PER_AIRCRAFT);
}

async function loadReplayMetaForAircraft(aircraftId, startTime, endTime) {
  const livePayload = aircrafts.get(aircraftId)?.payload;
  if (livePayload) {
    return {
      id: aircraftId,
      callsign: livePayload.callsign || aircraftId,
      flightNo: livePayload.flightNo || '',
      type: livePayload.type || '',
      departure: livePayload.departure || '',
      arrival: livePayload.arrival || '',
      takeoffTime: livePayload.takeoffTime || '',
      squawk: livePayload.squawk || '',
      userId: livePayload.userId || null,
      flightPlan: Array.isArray(livePayload.flightPlan) ? livePayload.flightPlan : []
    };
  }

  const [pointMeta, sessionMeta] = await Promise.all([
    FlightPoint.findOne({ aircraftId, ts: { $gte: startTime, $lte: endTime } })
      .sort({ ts: -1 })
      .select('callsign type userId flightNo departure arrival takeoffTime squawk -_id')
      .lean(),
    FlightSession.findOne({
      aircraftId,
      startTime: { $lte: endTime },
      $or: [
        { endTime: { $gte: startTime } },
        { endTime: { $exists: false } },
        { endTime: null }
      ]
    })
      .sort({ endTime: -1, startTime: -1 })
      .select('callsign flightNo type departure arrival geofsUserId -_id')
      .lean()
  ]);

  return {
    id: aircraftId,
    callsign: pointMeta?.callsign || sessionMeta?.callsign || aircraftId,
    flightNo: pointMeta?.flightNo || sessionMeta?.flightNo || '',
    type: pointMeta?.type || sessionMeta?.type || '',
    departure: pointMeta?.departure || sessionMeta?.departure || '',
    arrival: pointMeta?.arrival || sessionMeta?.arrival || '',
    takeoffTime: pointMeta?.takeoffTime || '',
    squawk: pointMeta?.squawk || '',
    userId: pointMeta?.userId || sessionMeta?.geofsUserId || null,
    flightPlan: []
  };
}

async function saveFlightPoint(pt) {
  try {
    await FlightPoint.create({
      ...pt,
      alt: sanitizeRecordAltitude(pt.alt),
      speed: sanitizeRecordSpeed(pt.speed)
    });
    const now = Date.now();
    if (now - lastFlightPointPruneAt >= PRUNE_INTERVAL_MS) {
      lastFlightPointPruneAt = now;
      const cutoff = now - RETENTION_MS;
      FlightPoint.deleteMany({ ts: { $lt: cutoff } })
        .catch(err => console.error('Prune error', err));
    }
  } catch (err) {
    console.error('saveFlightPoint error', err);
  }
}

async function loadHistoryForAircraft(aircraftId, limit = 10000) {
  try {
    const docs = await FlightPoint.find({ aircraftId }).sort({ ts: 1 }).limit(limit).lean();
    const fullTrack = docs.map(d => ({ lat: d.lat, lon: d.lon, alt: d.alt, speed: d.speed, ts: d.ts }));
    return simplifyTrack(fullTrack, 2000);
  } catch (err) {
    console.error('loadHistoryForAircraft error', err);
    return [];
  }
}

function broadcastToATC(obj) {
  const msg = JSON.stringify(obj);
  for (const ws of atcClients) {
    if (ws.readyState === WebSocket.OPEN) ws.send(msg);
  }
  ioAtcClients.forEach(socket => socket.emit(obj.type, obj.payload || obj));
}

function getOnlineUserCount() {
  return atcClients.size + playerClients.size + ioAtcClients.size + ioPlayerClients.size;
}

function getSmartUpdateIntervalMs() {
  if (!SMART_UPDATE_ENABLED) return 0;
  const users = getOnlineUserCount();
  const tier = SMART_UPDATE_TIERS.find(t => users <= t.users) || SMART_UPDATE_TIERS[SMART_UPDATE_TIERS.length - 1];
  return clampNumber(tier.intervalMs, SMART_UPDATE_MIN_MS, SMART_UPDATE_MAX_MS);
}

function buildSmartUpdateConfig() {
  return {
    smartUpdateEnabled: SMART_UPDATE_ENABLED,
    onlineUsers: getOnlineUserCount(),
    positionIntervalMs: getSmartUpdateIntervalMs()
  };
}

function sendSmartUpdateConfig(target) {
  const payload = buildSmartUpdateConfig();
  try {
    if (typeof target.emit === 'function') {
      target.emit('server_config', payload);
    } else if (target.readyState === WebSocket.OPEN) {
      target.send(JSON.stringify({ type: 'server_config', payload }));
    }
  } catch (err) {
    console.warn('sendSmartUpdateConfig error', err);
  }
}

function publishSmartUpdateConfigIfChanged() {
  const intervalMs = getSmartUpdateIntervalMs();
  if (intervalMs === lastSmartUpdateIntervalMs) return;
  lastSmartUpdateIntervalMs = intervalMs;
  playerClients.forEach(sendSmartUpdateConfig);
  ioPlayerClients.forEach(sendSmartUpdateConfig);
  console.log(`[SmartUpdate] interval=${intervalMs}ms users=${getOnlineUserCount()}`);
}

function flushAdaptiveAircraftUpdate(aircraftId) {
  const state = aircraftBroadcastState.get(aircraftId);
  if (!state?.payload) return;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.lastSentAt = Date.now();

  const message = { type: 'aircraft_update', payload: state.payload };
  if (state.trackPoint) message.trackPoint = state.trackPoint;
  state.payload = null;
  state.trackPoint = null;
  broadcastToATC(message);
}

function scheduleAdaptiveAircraftUpdate(payload, trackPoint = null) {
  if (!payload?.id) return;
  const intervalMs = getSmartUpdateIntervalMs();
  if (!SMART_UPDATE_ENABLED || intervalMs <= 0) {
    broadcastToATC({ type: 'aircraft_update', payload, ...(trackPoint ? { trackPoint } : {}) });
    return;
  }

  const now = Date.now();
  const state = aircraftBroadcastState.get(payload.id) || { lastSentAt: 0, timer: null, payload: null, trackPoint: null };
  state.payload = payload;
  state.trackPoint = trackPoint || null;

  const elapsed = now - state.lastSentAt;
  if (elapsed >= intervalMs) {
    aircraftBroadcastState.set(payload.id, state);
    flushAdaptiveAircraftUpdate(payload.id);
    return;
  }

  if (!state.timer) {
    state.timer = setTimeout(() => flushAdaptiveAircraftUpdate(payload.id), intervalMs - elapsed);
  }
  aircraftBroadcastState.set(payload.id, state);
}

function clearAdaptiveAircraftUpdate(aircraftId) {
  const state = aircraftBroadcastState.get(aircraftId);
  if (state?.timer) clearTimeout(state.timer);
  aircraftBroadcastState.delete(aircraftId);
}

// Haversine 距離（海里）
function haversineNm(lat1, lon1, lat2, lon2) {
  const R = 3440.065;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

// ✅ 存檔飛行紀錄（斷線時呼叫）
async function finalizeFlightSession(aircraftId, status = 'completed') {
  try {
    const docs = await FlightPoint.find({ aircraftId }).sort({ ts: 1 }).lean();
    if (docs.length < 5) return; // 太少點，略過

    clearPendingFlightFinalization(aircraftId);
    const aircraft = aircrafts.get(aircraftId);
    const payload = aircraft?.payload || {};
    const landingQuality = aircraft?.landingQuality || null;
    const finalStatus = inferFlightCompletionStatus(docs, status);

    // 找對應的 Discord 用戶
    const user = payload.userId
      ? await User.findOne({ geofsUserId: String(payload.userId) }).lean()
      : null;

    // 計算飛行統計
    let distanceNm = 0, maxAlt = 0, maxSpeed = 0;
    let activeDurationMs = 0;
    for (let i = 1; i < docs.length; i++) {
      const pointGapMs = Number(docs[i].ts || 0) - Number(docs[i - 1].ts || 0);
      const isActiveSegment = pointGapMs > 0 && pointGapMs <= MAX_ACTIVE_FLIGHT_POINT_GAP_MS;
      if (isActiveSegment) {
        activeDurationMs += pointGapMs;
        distanceNm += haversineNm(docs[i - 1].lat, docs[i - 1].lon, docs[i].lat, docs[i].lon);
      }
      if (isRecordAltitude(docs[i].alt)) maxAlt = Math.max(maxAlt, Number(docs[i].alt));
      if (isRecordSpeed(docs[i].speed)) maxSpeed = Math.max(maxSpeed, Number(docs[i].speed));
    }
    distanceNm = Math.round(distanceNm);

    const startTime = docs[0].ts;
    const endTime = docs[docs.length - 1].ts;
    const duration = Math.round(activeDurationMs / 1000);
    const trackSnapshot = buildSessionTrackSnapshot(
      docs.map(d => ({ lat: d.lat, lon: d.lon, alt: d.alt || 0, ts: d.ts }))
    );

    const session = await FlightSession.create({
      aircraftId,
      discordId: user?.discordId || null,
      geofsUserId: payload.userId ? String(payload.userId) : null,
      callsign: payload.callsign || docs[0].callsign || 'UNK',
      flightNo: payload.flightNo || '',
      type: payload.type || docs[0].type || '',
      departure: payload.departure || '',
      arrival: payload.arrival || '',
      expiresAt: getFlightSessionExpiryDate(endTime),
      startTime, endTime, duration,
      maxAlt: Math.round(maxAlt), maxSpeed: Math.round(maxSpeed), distanceNm,
      trackSnapshot, status: finalStatus,
      landingQuality,  // ← 附帶著陸品質（若有）
      flightConfirmed: docs.some(d => d.flightConfirmed === true)
    });

    console.log(`[FlightSession] ${finalStatus} ${session._id} — ${session.callsign}, ${distanceNm} nm, ${Math.floor(duration / 60)}m`);
    await upsertFlightHistoryFromSession(session, user);
    await FlightPoint.deleteMany({ aircraftId });
    clearAdaptiveAircraftUpdate(aircraftId);
    aircrafts.delete(aircraftId);
    alertedSquawks.delete(aircraftId);
    waypointState.delete(aircraftId);
    if (user?.discordId) {
      recalculateAllMedals(user.discordId).catch(e =>
        console.error('[Medal] background recalc error', e)
      );
    }

    // Discord 飛行完成通報（飛行時間 > 2 分鐘才通報）
    if (FLIGHT_WEBHOOK_URL && duration >= 120) {
      const durationStr = `${Math.floor(duration / 3600)}h ${Math.floor((duration % 3600) / 60)}m`;
      const pilot = user
        ? `<@${user.discordId}> (${user.username})`
        : (payload.userId ? `GeoFS #${payload.userId}` : 'Unknown');

      fetch(FLIGHT_WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'Flight Logger',
          avatar_url: 'https://i.ibb.co/fzm8m0LS/geofs-flightradar.webp',
          embeds: [{
            title: `${finalStatus === 'completed' ? '🛬' : '⚠️'} Flight ${finalStatus === 'completed' ? 'Completed' : 'Aborted'} — ${session.callsign}`,
            color: finalStatus === 'completed' ? 0x00b4d8 : 0x888888,
            fields: [
              { name: '✈ Aircraft', value: session.type || 'Unknown', inline: true },
              { name: '📡 Callsign', value: session.callsign || 'N/A', inline: true },
              { name: '👤 Pilot', value: pilot, inline: true },
              { name: '🛫 Departure', value: session.departure || 'N/A', inline: true },
              { name: '🛬 Arrival', value: session.arrival || 'N/A', inline: true },
              { name: '⏱ Duration', value: durationStr, inline: true },
              { name: '📏 Distance', value: `${distanceNm} nm`, inline: true },
              { name: '🔝 Max Alt', value: `${Math.round(maxAlt)} ft`, inline: true },
              { name: '💨 Max Speed', value: `${Math.round(maxSpeed)} kts`, inline: true }
            ],
            footer: { text: `Flight Logger · ${new Date().toISOString()}` }
          }]
        })
      }).catch(e => console.error('Flight webhook error', e));
    }

    return session;
  } catch (err) {
    console.error('finalizeFlightSession error', err);
  }
}

// ✅ 緊急 Squawk 警報（7700 / 7500 / 7600）
async function sendSquawkAlert(payload) {
  if (!ALERT_WEBHOOK_URL) return;
  if (!['7700', '7500', '7600'].includes(payload.squawk)) {
    // 如果 squawk 恢復正常，重置警報狀態
    if (alertedSquawks.has(payload.id)) alertedSquawks.delete(payload.id);
    return;
  }
  if (alertedSquawks.get(payload.id) === payload.squawk) return; // 已通報

  alertedSquawks.set(payload.id, payload.squawk);

  const info = {
    '7700': { emoji: '🆘', label: 'GENERAL EMERGENCY', color: 0xff0000 },
    '7500': { emoji: '🔫', label: 'HIJACK', color: 0xff4500 },
    '7600': { emoji: '📻', label: 'RADIO FAILURE', color: 0xffa500 }
  }[payload.squawk];

  fetch(ALERT_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      content: '@here',
      username: 'ATC Alert',
      avatar_url: 'https://i.ibb.co/fzm8m0LS/geofs-flightradar.webp',
      embeds: [{
        title: `${info.emoji} SQUAWK ${payload.squawk} — ${info.label}`,
        color: info.color,
        fields: [
          { name: 'Callsign', value: payload.callsign || 'N/A', inline: true },
          { name: 'Aircraft', value: payload.type || 'Unknown', inline: true },
          { name: 'Altitude', value: `${Math.round(payload.alt)} ft`, inline: true },
          { name: 'Speed', value: `${Math.round(payload.speed)} kts`, inline: true },
          { name: 'Position', value: `${payload.lat.toFixed(4)}, ${payload.lon.toFixed(4)}`, inline: true }
        ],
        footer: { text: new Date().toISOString() }
      }]
    })
  }).catch(e => console.error('Alert webhook error', e));
}

// ============ JWT Middleware ============
function authMiddleware(req, res, next) {
  const token = req.cookies.auth_token || (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Not authenticated' });
  try {
    req.jwtUser = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

function getOptionalAuthUser(req) {
  const token = req.cookies.auth_token || (req.headers.authorization || '').replace('Bearer ', '');
  if (!token) return null;
  try {
    return jwt.verify(token, JWT_SECRET);
  } catch {
    return null;
  }
}

async function requirePhotoUploadAccess(req, res, next) {
  try {
    const token = req.cookies.auth_token || (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'Discord login required to upload jet photos' });

    const decoded = jwt.verify(token, JWT_SECRET);
    const currentIp = getRequestIp(req);
    const user = await User.findOne({ discordId: decoded.discordId })
      .select('discordId username displayName uploadBanned uploadBanReason loginIps lastLoginIp')
      .lean();
    if (!user) return res.status(401).json({ error: 'User not found' });

    if (currentIp) {
      await User.updateOne(
        { discordId: user.discordId },
        { $set: { lastLoginIp: currentIp }, $addToSet: { loginIps: currentIp } }
      );
    }

    const candidateIps = uniqueStrings([currentIp, user.lastLoginIp, ...(user.loginIps || [])]);
    const ipBan = candidateIps.length
      ? await User.findOne({ uploadBanned: true, uploadBanIps: { $in: candidateIps } })
        .select('discordId uploadBanReason uploadBanIps')
        .lean()
      : null;

    if (user.uploadBanned || ipBan) {
      return res.status(403).json({
        error: user.uploadBanReason || ipBan?.uploadBanReason || 'Upload access is banned for this Discord account or IP'
      });
    }

    req.uploadUser = user;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid Discord session' });
  }
}

async function requireAdmin(req, res, next) {
  try {
    const token = req.cookies.auth_token || (req.headers.authorization || '').replace('Bearer ', '');
    if (!token) return res.status(401).json({ error: 'Not authenticated' });

    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await User.findOne({ discordId: decoded.discordId })
      .select('discordId username displayName isSuperAdmin')
      .lean();

    if (!user) return res.status(401).json({ error: 'User not found' });
    if (!DISCORD_ADMIN_IDS.has(user.discordId) && !user.isSuperAdmin) {
      return res.status(403).json({ error: 'Admin access denied' });
    }

    req.adminUser = {
      discordId: user.discordId,
      username: user.username,
      displayName: user.displayName || user.username
    };
    next();
  } catch {
    res.status(401).json({ error: 'Invalid token' });
  }
}

function getAdminActor(req) {
  return req.adminUser || null;
}

async function logAdminAction(req, { action, targetType, targetId, before = null, after = null }) {
  const admin = getAdminActor(req);
  if (!admin) return;
  await AdminAudit.create({ action, targetType, targetId, admin, before, after });
}

async function handlePlayerPositionUpdate(p, context = {}) {
  const id = resolveAircraftId(p);
  if (!id) return null;
  clearPendingFlightFinalization(id);
  if (context.client) context.client.aircraftId = id;

  const payload = {
    id, callsign: p.callsign || 'UNK', type: p.type || '',
    lat: +p.lat || 0, lon: +p.lon || 0, alt: +p.alt || 0,
    altMSL: (typeof p.altMSL !== 'undefined') ? +p.altMSL || 0 : null,
    heading: (typeof p.heading !== 'undefined') ? +p.heading : 0,
    speed: (typeof p.speed !== 'undefined') ? +p.speed : 0,
    speedType: p.speedType === 'ground' ? 'ground' : 'air',
    speedSource: typeof p.speedSource === 'string' ? p.speedSource.slice(0, 24) : '',
    speedUnit: p.speedUnit === 'kt' ? 'kt' : '',
    speedRaw: (typeof p.speedRaw !== 'undefined') ? +p.speedRaw || 0 : null,
    geofsVersion: typeof p.geofsVersion === 'string' ? p.geofsVersion.slice(0, 32) : '',
    geofsMajorMinor: typeof p.geofsMajorMinor === 'string' ? p.geofsMajorMinor.slice(0, 8) : '',
    userId: p.userId || null, flightNo: p.flightNo || '',
    departure: p.departure || '', arrival: p.arrival || '',
    takeoffTime: p.takeoffTime || '', squawk: p.squawk || '',
    flightConfirmed: Boolean(p.flightConfirmed),
    flightPlan: Array.isArray(p.flightPlan) ? p.flightPlan : [],
    ts: Date.now()
  };

  aircrafts.set(id, { payload, lastSeen: Date.now() });
  scheduleAdaptiveAircraftUpdate(
    payload,
    context.includeTrackPoint ? { lat: payload.lat, lon: payload.lon, alt: payload.alt, timestamp: payload.ts } : null
  );
  saveFlightPoint({
    aircraftId: id,
    callsign: payload.callsign,
    type: payload.type,
    userId: payload.userId || null,
    flightNo: payload.flightNo || '',
    departure: payload.departure || '',
    arrival: payload.arrival || '',
    takeoffTime: payload.takeoffTime || '',
    squawk: payload.squawk || '',
    flightConfirmed: Boolean(payload.flightConfirmed),
    lat: payload.lat,
    lon: payload.lon,
    alt: payload.alt,
    speed: payload.speed,
    heading: payload.heading,
    ts: payload.ts
  });
  checkWaypointReminder(payload).catch(err => console.error(`[Reminder] ${context.source || 'player'} check failed:`, err));
  sendSquawkAlert(payload).catch(err => console.error('sendSquawkAlert error', err));
  return payload;
}

function handlePlayerPause(p, context = {}) {
  const aircraftId = String(p?.aircraftId || p?.id || p?.callsign || context.aircraftId || '').trim();
  if (!aircraftId) return false;
  if (context.client) context.client.aircraftId = aircraftId;
  clearAdaptiveAircraftUpdate(aircraftId);
  aircrafts.delete(aircraftId);
  broadcastToATC({ type: 'aircraft_remove', payload: [aircraftId] });
  return true;
}

async function handleLandingReport(p, context = {}) {
  if (!p) return false;
  const VALID_QUALITIES = ['BUTTER', 'GREAT', 'ACCEPTABLE', 'HARD LANDING', 'CRASH'];
  const quality = VALID_QUALITIES.includes(p.landingQuality) ? p.landingQuality : null;
  if (!quality) return false;

  const aircraftId = context.aircraftId || p.aircraftId || p.id || null;
  const payload = aircraftId ? aircrafts.get(aircraftId)?.payload : null;
  const isConfirmedFlight = Boolean(payload?.flightConfirmed || p.flightConfirmed);
  if (!isConfirmedFlight) return false;
  console.log(`[Landing] ${p.callsign || 'UNK'} -> ${quality} | VS: ${p.verticalSpeed} fpm | GS: ${p.groundSpeed} kts | G: ${p.gForce}g | Roll: ${p.rollAngle}deg`);

  if (aircraftId && aircrafts.has(aircraftId)) {
    const entry = aircrafts.get(aircraftId);
    entry.landingQuality = quality;
    aircrafts.set(aircraftId, entry);
  }

  try {
    const filter = aircraftId
      ? { aircraftId }
      : p.userId
        ? { geofsUserId: String(p.userId) }
        : p.callsign
          ? { callsign: p.callsign }
          : null;

    if (filter) {
      await FlightHistory.findOneAndUpdate(
        { ...filter, landingQuality: null },
        { $set: { landingQuality: quality, flightConfirmed: true } },
        { sort: { startTime: -1 } }
      );
    }
  } catch (err) {
    console.error('[Landing] FlightHistory update error', err);
  }

  return true;
}

// ============ Socket.IO ============
const io = new IOServer(server, {
  cors: {
    origin: [GEOFS_ORIGIN, ...TRUSTED_ORIGINS],
    methods: ['GET', 'POST'],
    credentials: true
  },
  pingInterval: 25000,
  pingTimeout: 60000
});

io.on('connection', async (socket) => {
  console.log('Socket.IO client connected:', socket.id);

  // 如果 client 帶了 JWT（query 或 cookie），推送用戶資料
  try {
    const token = socket.handshake.auth?.token
      || socket.handshake.query?.token
      || (socket.handshake.headers?.cookie || '').match(/auth_token=([^;]+)/)?.[1];
    if (token) {
      const decoded = jwt.verify(token, JWT_SECRET);
      const user = await User.findOne({ discordId: decoded.discordId })
        .select('-accessToken -refreshToken').lean();
      if (user) socket.emit('user_data', formatUserForClient(user));
    }
  } catch { /* 未登入，忽略 */ }

  socket.on('hello', async (msg) => {
    ioAtcClients.delete(socket);
    ioPlayerClients.delete(socket);
    socket.role = msg.role || 'unknown';
    if (socket.role === 'atc') {
      ioAtcClients.add(socket);
      socket.emit('aircraft_snapshot', Array.from(aircrafts.values()).map(x => x.payload));
      for (const [aircraftId] of aircrafts) {
        const tracks = await loadHistoryForAircraft(aircraftId);
        if (tracks?.length) socket.emit('aircraft_track_history', { aircraftId, tracks });
      }
    }
    if (socket.role === 'player') {
      ioPlayerClients.add(socket);
      socket.aircraftId = null;
      sendSmartUpdateConfig(socket);
    }
    publishSmartUpdateConfigIfChanged();
  });

  socket.on('position_update', async (p) => {
    if (!allowPosition(p, socket.handshake.headers, socket.handshake.address, resolveAircraftId)) return;
    const id = resolveAircraftId(p);
    if (!id) return;
    clearPendingFlightFinalization(id);
    if (socket.role === 'player') socket.aircraftId = id;

    if (p.userId && !socket.userIdBindNotified) {
      socket.userIdBindNotified = true;
      try {
        const user = await User.findOne({ geofsUserId: String(p.userId) }).lean();
        if (!user || !user.discordId) {
          socket.emit('bind_reminder', { message: 'Your GeoFS account is not linked to Discord! Please log in to use full features.' });
        }
      } catch (err) { }
    }

    const payload = {
      id, callsign: p.callsign || 'UNK', type: p.type || '',
      lat: +p.lat || 0, lon: +p.lon || 0, alt: +p.alt || 0,
      altMSL: (typeof p.altMSL !== 'undefined') ? +p.altMSL || 0 : null,
      heading: +p.heading || 0, speed: +p.speed || 0,
      speedType: p.speedType === 'ground' ? 'ground' : 'air',
      speedSource: typeof p.speedSource === 'string' ? p.speedSource.slice(0, 24) : '',
      speedUnit: p.speedUnit === 'kt' ? 'kt' : '',
      speedRaw: (typeof p.speedRaw !== 'undefined') ? +p.speedRaw || 0 : null,
      geofsVersion: typeof p.geofsVersion === 'string' ? p.geofsVersion.slice(0, 32) : '',
      geofsMajorMinor: typeof p.geofsMajorMinor === 'string' ? p.geofsMajorMinor.slice(0, 8) : '',
      flightNo: p.flightNo || '', userId: p.userId || null,
      departure: p.departure || '', arrival: p.arrival || '',
      takeoffTime: p.takeoffTime || '', squawk: p.squawk || '',
      flightConfirmed: Boolean(p.flightConfirmed),
      flightPlan: p.flightPlan || [], ts: Date.now()
    };

    aircrafts.set(id, { payload, lastSeen: Date.now() });
    scheduleAdaptiveAircraftUpdate(payload);
    saveFlightPoint({
      aircraftId: id,
      callsign: payload.callsign,
      type: payload.type,
      userId: payload.userId || null,
      flightNo: payload.flightNo || '',
      departure: payload.departure || '',
      arrival: payload.arrival || '',
      takeoffTime: payload.takeoffTime || '',
      squawk: payload.squawk || '',
      flightConfirmed: Boolean(payload.flightConfirmed),
      lat: payload.lat,
      lon: payload.lon,
      alt: payload.alt,
      speed: payload.speed,
      heading: payload.heading,
      ts: payload.ts
    });
    checkWaypointReminder(payload).catch(err => console.error('[Reminder] Socket.IO check failed:', err));
    sendSquawkAlert(payload).catch(err => console.error('sendSquawkAlert error', err));
  });

  socket.on('flight_pause', (p) => {
    const target = p?.aircraftId || p?.id || p?.callsign || socket.aircraftId;
    if (!allowControl(target, socket.handshake.headers, socket.handshake.address)) return;
    handlePlayerPause(p, { source: 'Socket.IO', client: socket, aircraftId: socket.aircraftId });
  });

  socket.on('landing_report', async (p) => {
    if (!p) return;
    const VALID_QUALITIES = ['BUTTER', 'GREAT', 'ACCEPTABLE', 'HARD LANDING', 'CRASH'];
    const quality = VALID_QUALITIES.includes(p.landingQuality) ? p.landingQuality : null;
    if (!quality) return;

    const aircraftId = socket.aircraftId || null;
    const payload = aircraftId ? aircrafts.get(aircraftId)?.payload : null;
    const isConfirmedFlight = Boolean(payload?.flightConfirmed || p.flightConfirmed);
    if (!isConfirmedFlight) return;
    console.log(`[Landing] ${p.callsign || 'UNK'} — ${quality} | VS: ${p.verticalSpeed} fpm | GS: ${p.groundSpeed} kts | G: ${p.gForce}g | Roll: ${p.rollAngle}°`);

    if (aircraftId && aircrafts.has(aircraftId)) {
      const entry = aircrafts.get(aircraftId);
      entry.landingQuality = quality;
      aircrafts.set(aircraftId, entry);
    }

    try {
      const filter = aircraftId
        ? { aircraftId }
        : p.userId
          ? { geofsUserId: String(p.userId) }
          : p.callsign
            ? { callsign: p.callsign }
            : null;

      if (filter) {
        await FlightHistory.findOneAndUpdate(
          { ...filter, landingQuality: null },
          { $set: { landingQuality: quality, flightConfirmed: true } },
          { sort: { startTime: -1 } }
        );
      }
    } catch (err) {
      console.error('[Landing] FlightHistory update error', err);
    }
  });

  socket.on('clear_track', async (msg) => {
    if (msg && msg.aircraftId) {
      await FlightPoint.deleteMany({ aircraftId: msg.aircraftId });
      broadcastToATC({ type: 'aircraft_track_clear', payload: { aircraftId: msg.aircraftId } });
    }
  });

  socket.on('disconnect', async () => {
    ioAtcClients.delete(socket);
    ioPlayerClients.delete(socket);
    if (socket.role === 'player' && socket.aircraftId) {
      scheduleFlightFinalization(socket.aircraftId, 'completed');
    }
    publishSmartUpdateConfigIfChanged();
    console.log('Socket.IO client disconnected:', socket.id);
  });
});

// ============ WebSocket 分塊發送 ============
function sendInChunks(ws, aircraftId, tracks, chunkSize = 200) {
  if (!tracks.length) return;
  const totalChunks = Math.ceil(tracks.length / chunkSize);
  for (let i = 0; i < totalChunks; i++) {
    const chunk = tracks.slice(i * chunkSize, (i + 1) * chunkSize);
    ws.send(JSON.stringify({
      type: 'aircraft_track_history',
      payload: {
        aircraftId, tracks: chunk,
        chunkInfo: { current: i + 1, total: totalChunks, isLast: i === totalChunks - 1 }
      }
    }));
  }
  console.log(`[ATC] Sent ${tracks.length} history points (${totalChunks} chunks) for ${aircraftId}`);
}

// ============ WebSocket ============
server.on('upgrade', (request, socket, head) => {
  const pathname = new URL(request.url, 'http://localhost').pathname;
  if (pathname === '/ws' || pathname === '/') {
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request));
  } else if (pathname.startsWith('/socket.io')) {
    // 讓 Socket.IO 的處理器接管，不要銷毀
    return;
  } else {
    socket.destroy();
  }
});

wss.on('connection', (ws, request) => {
  clients.add(ws);
  ws.role = 'unknown';
  console.log('WebSocket connected. total clients:', clients.size);

  ws.on('message', async (data) => {
    try {
      const msg = JSON.parse(data);

      if (msg.type === 'hello') {
        atcClients.delete(ws);
        playerClients.delete(ws);
        ws.role = msg.role || 'unknown';
        if (ws.role === 'atc') {
          atcClients.add(ws);
          ws.send(JSON.stringify({ type: 'aircraft_snapshot', payload: Array.from(aircrafts.values()).map(x => x.payload) }));
          for (const [aircraftId] of aircrafts) {
            const tracks = await loadHistoryForAircraft(aircraftId, 10000);
            if (tracks?.length) sendInChunks(ws, aircraftId, tracks, 200);
          }
        } else if (ws.role === 'player') {
          playerClients.add(ws);
          ws.aircraftId = null;
          sendSmartUpdateConfig(ws);
        }
        publishSmartUpdateConfigIfChanged();
        return;
      }

      if (msg.type === 'position_update' && msg.payload) {
        const p = msg.payload;
        if (!allowPosition(p, request.headers, request.socket.remoteAddress, resolveAircraftId)) return;
        const id = resolveAircraftId(p);
        if (!id) return;
        clearPendingFlightFinalization(id);
        if (ws.role === 'player') ws.aircraftId = id;

        if (p.userId && !ws.userIdBindNotified) {
          ws.userIdBindNotified = true;
          try {
            const user = await User.findOne({ geofsUserId: String(p.userId) }).lean();
            if (!user || !user.discordId) {
              ws.send(JSON.stringify({ type: 'bind_reminder', payload: { message: 'Your GeoFS account is not linked to Discord! Please log in to use full features.' } }));
            }
          } catch (err) { }
        }

        const payload = {
          id, callsign: p.callsign || 'UNK', type: p.type || '',
          lat: +p.lat || 0, lon: +p.lon || 0, alt: +p.alt || 0,
          altMSL: (typeof p.altMSL !== 'undefined') ? +p.altMSL || 0 : null,
          heading: (typeof p.heading !== 'undefined') ? +p.heading : 0,
          speed: (typeof p.speed !== 'undefined') ? +p.speed : 0,
          speedType: p.speedType === 'ground' ? 'ground' : 'air',
          speedSource: typeof p.speedSource === 'string' ? p.speedSource.slice(0, 24) : '',
          speedUnit: p.speedUnit === 'kt' ? 'kt' : '',
          speedRaw: (typeof p.speedRaw !== 'undefined') ? +p.speedRaw || 0 : null,
          geofsVersion: typeof p.geofsVersion === 'string' ? p.geofsVersion.slice(0, 32) : '',
          geofsMajorMinor: typeof p.geofsMajorMinor === 'string' ? p.geofsMajorMinor.slice(0, 8) : '',
          userId: p.userId || null, flightNo: p.flightNo || '',
          departure: p.departure || '', arrival: p.arrival || '',
          takeoffTime: p.takeoffTime || '', squawk: p.squawk || '',
          flightConfirmed: Boolean(p.flightConfirmed),
          ts: Date.now(), flightPlan: p.flightPlan || []
        };

        aircrafts.set(id, { payload, lastSeen: Date.now() });
        scheduleAdaptiveAircraftUpdate(payload, { lat: payload.lat, lon: payload.lon, alt: payload.alt, timestamp: payload.ts });
        saveFlightPoint({
          aircraftId: id,
          callsign: payload.callsign,
          type: payload.type,
          userId: payload.userId || null,
          flightNo: payload.flightNo || '',
          departure: payload.departure || '',
          arrival: payload.arrival || '',
          takeoffTime: payload.takeoffTime || '',
          squawk: payload.squawk || '',
          flightConfirmed: Boolean(payload.flightConfirmed),
          lat: payload.lat,
          lon: payload.lon,
          alt: payload.alt,
          speed: payload.speed,
          heading: payload.heading,
          ts: payload.ts
        });
        checkWaypointReminder(payload).catch(err => console.error('[Reminder] WebSocket check failed:', err));
        sendSquawkAlert(payload).catch(err => console.error('sendSquawkAlert error', err));
        return;
      }

      if (msg.type === 'landing_report' && msg.payload) {
        const p = msg.payload;
        const VALID_QUALITIES = ['BUTTER', 'GREAT', 'ACCEPTABLE', 'HARD LANDING', 'CRASH'];
        const quality = VALID_QUALITIES.includes(p.landingQuality) ? p.landingQuality : null;
        if (!quality) return;

        const aircraftId = ws.aircraftId || null;
        const payload = aircraftId ? aircrafts.get(aircraftId)?.payload : null;
        const isConfirmedFlight = Boolean(payload?.flightConfirmed || p.flightConfirmed);
        if (!isConfirmedFlight) return;
        console.log(`[Landing] ${p.callsign || 'UNK'} — ${quality} | VS: ${p.verticalSpeed} fpm | GS: ${p.groundSpeed} kts | G: ${p.gForce}g | Roll: ${p.rollAngle}°`);

        // 暫存著陸品質到 aircrafts map，finalizeFlightSession 時會帶入
        if (aircraftId && aircrafts.has(aircraftId)) {
          const entry = aircrafts.get(aircraftId);
          entry.landingQuality = quality;
          aircrafts.set(aircraftId, entry);
        }

        // 若 FlightHistory 已存在（session 已 finalize），直接更新
        try {
          const filter = aircraftId
            ? { aircraftId }
            : p.userId
              ? { geofsUserId: String(p.userId) }
              : p.callsign
                ? { callsign: p.callsign }
                : null;

          if (filter) {
            await FlightHistory.findOneAndUpdate(
              { ...filter, landingQuality: null },
              { $set: { landingQuality: quality, flightConfirmed: true } },
              { sort: { startTime: -1 } }
            );
          }
        } catch (err) {
          console.error('[Landing] FlightHistory update error', err);
        }
        return;
      }

      if (msg.type === 'flight_pause' && msg.payload) {
        if (!allowControl(msg.payload.aircraftId || msg.payload.id || msg.payload.callsign || ws.aircraftId, request.headers, request.socket.remoteAddress)) return;
        handlePlayerPause(msg.payload, { source: 'WebSocket', client: ws, aircraftId: ws.aircraftId });
        return;
      }

      if (msg.type === 'clear_track' && msg.aircraftId) {
        await FlightPoint.deleteMany({ aircraftId: msg.aircraftId });
        broadcastToATC({ type: 'aircraft_track_clear', payload: { aircraftId: msg.aircraftId } });
        return;
      }

      if (msg.type === 'disconnect' && msg.aircraftId) {
        if (!allowControl(msg.aircraftId, request.headers, request.socket.remoteAddress)) return;
        scheduleFlightFinalization(msg.aircraftId, 'completed');
        return;
      }

    } catch (e) {
      console.warn('Bad WebSocket message', e);
    }
  });

  ws.on('close', async () => {
    clients.delete(ws);
    atcClients.delete(ws);
    playerClients.delete(ws);
    if (ws.role === 'player' && ws.aircraftId) {
      try {
        scheduleFlightFinalization(ws.aircraftId, 'completed');
      } catch (err) {
        console.error('Error finalizing on close', err);
      }
    }
    publishSmartUpdateConfigIfChanged();
    console.log('WebSocket closed. total clients:', clients.size);
  });

  ws.on('error', (e) => console.warn('WebSocket error', e));
});

// ============ Discord OAuth Routes ============

// Step 1：導向 Discord 授權頁
app.get('/auth/discord', (req, res) => {
  if (!DISCORD_CLIENT_ID) return res.status(500).send('Discord OAuth not configured');
  const state = Math.random().toString(36).slice(2);
  const returnTo = req.query.return_to || '/';
  const redirectUri = getDiscordRedirectUri(req);
  res.cookie('discord_oauth_state', state, { httpOnly: true, maxAge: 300_000, sameSite: 'lax', secure: true });
  res.cookie('discord_return_to', returnTo, { httpOnly: true, maxAge: 300_000, sameSite: 'lax', secure: true });
  const params = new URLSearchParams({
    client_id: DISCORD_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'identify',
    state
  });
  res.redirect(`https://discord.com/api/oauth2/authorize?${params}`);
});

// Step 2：OAuth Callback
app.get('/auth/discord/callback', async (req, res) => {
  try {
    const { code, state } = req.query;
    if (!code) return res.status(400).send('No code provided');
    if (state !== req.cookies.discord_oauth_state) return res.status(400).send('State mismatch');

    // 兌換 Token
    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: 'authorization_code',
        code, redirect_uri: getDiscordRedirectUri(req)
      })
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) return res.status(400).send('Token exchange failed');

    // 取得 Discord 用戶資料
    const userRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tokenData.access_token}` }
    });
    const du = await userRes.json();

    const avatarUrl = du.avatar
      ? `https://cdn.discordapp.com/avatars/${du.id}/${du.avatar}.png`
      : `https://cdn.discordapp.com/embed/avatars/${Number(du.discriminator || 0) % 5}.png`;

    const loginIp = getRequestIp(req);
    const update = {
      $set: {
        discordId: du.id,
        username: du.username,
        displayName: du.global_name || du.username,
        discriminator: du.discriminator || '0',
        photos: [avatarUrl],
        accessToken: tokenData.access_token,
        refreshToken: tokenData.refresh_token || null,
        ...(loginIp ? { lastLoginIp: loginIp } : {})
      },
      // 首次登入才產生 API Key
      $setOnInsert: { apiKey: generateApiKey() }
    };
    if (loginIp) update.$addToSet = { loginIps: loginIp };

    const user = await User.findOneAndUpdate(
      { discordId: du.id },
      update,
      { upsert: true, new: true }
    );

    // 發放 JWT
    const token = jwt.sign(
      { discordId: user.discordId, username: user.username },
      JWT_SECRET,
      { expiresIn: '30d' }
    );
    res.clearCookie('discord_oauth_state');
    res.clearCookie('discord_return_to');
    const returnTo = req.cookies.discord_return_to || '/';
    res.cookie('auth_token', token, { httpOnly: true, maxAge: 30 * 24 * 60 * 60 * 1000, sameSite: 'lax', secure: true });
    res.redirect(returnTo + (returnTo.includes('?') ? '&' : '?') + 'discord_linked=1');
  } catch (err) {
    console.error('Discord OAuth error', err);
    res.status(500).send('OAuth error: ' + err.message);
  }
});

// 登出
// GET 跳轉登出（前端用 <a href="/auth/logout"> ）
app.get('/auth/logout', (req, res) => {
  res.clearCookie('auth_token');
  res.redirect('/');
});
// POST 登出（API 呼叫用）
app.post('/auth/logout', (req, res) => {
  res.clearCookie('auth_token');
  res.json({ ok: true });
});

// ============ User API Routes ============

// 取得目前登入用戶（前端呼叫 /api/user/me）
app.get('/api/user/me', authMiddleware, async (req, res) => {
  try {
    const user = await User.findOne({ discordId: req.jwtUser.discordId })
      .select('-accessToken -refreshToken').lean();
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(formatUserForClient(user));
  } catch { res.status(500).json({ error: 'server error' }); }
});

// 重新產生 API Key
app.post('/api/user/regenerate-key', authMiddleware, async (req, res) => {
  try {
    const newKey = generateApiKey();
    await User.findOneAndUpdate(
      { discordId: req.jwtUser.discordId },
      { apiKey: newKey }
    );
    res.json({ apiKey: newKey });
  } catch { res.status(500).json({ error: 'server error' }); }
});

// 綁定 GeoFS userId ↔ Discord 帳號
app.post('/api/user/link', authMiddleware, async (req, res) => {
  try {
    const geofsUserId = String(req.body.geofsUserId || '').trim();
    if (!geofsUserId) return res.status(400).json({ error: 'geofsUserId required' });
    if (!/^\d+$/.test(geofsUserId)) return res.status(400).json({ error: 'GeoFS ID must be numbers' });
    const taken = await User.findOne({ geofsUserId, discordId: { $ne: req.jwtUser.discordId } }).lean();
    if (taken) return res.status(409).json({ error: 'GeoFS ID is already linked to another user' });
    await User.findOneAndUpdate(
      { discordId: req.jwtUser.discordId },
      { geofsUserId, linkedAt: new Date() }
    );
    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'server error' }); }
});
//得到用戶數量端點以打臉雷達東西
app.get('/api/count', (req, res) => {
  res.json({ count: aircrafts.size });
});
// 取得個人飛行紀錄（需登入）
app.get('/api/my-flights', authMiddleware, async (req, res) => {
  try {
    const user = await User.findOne({ discordId: req.jwtUser.discordId }).lean();
    if (!user) return res.status(404).json({ error: 'User not found' });
    const limit = Math.min(parseInt(req.query.limit) || 50, 200);
    const flights = await FlightHistory.find({ discordId: user.discordId })
      .sort({ startTime: -1 }).limit(limit).lean();
    res.json(flights.map(sanitizeFlightHistoryRecord));
  } catch { res.status(500).json({ error: 'server error' }); }
});

// 取得任一用戶公開資料
app.get('/api/users/:discordId', async (req, res) => {
  try {
    const user = await User.findOne({ discordId: req.params.discordId })
      .select('discordId username displayName photos geofsUserId createdAt').lean();
    if (!user) return res.status(404).json({ error: 'not found' });
    res.json(user);
  } catch { res.status(500).json({ error: 'server error' }); }
});

app.get('/api/users/geofs/:geofsUserId', async (req, res) => {
  try {
    const user = await User.findOne({ geofsUserId: req.params.geofsUserId })
      .select('discordId username displayName photos geofsUserId createdAt').lean();
    if (!user) return res.status(404).json({ error: 'not found' });
    res.json(user);
  } catch { res.status(500).json({ error: 'server error' }); }
});

app.get('/api/users/geofs/:geofsUserId/live', async (req, res) => {
  try {
    const geofsUserId = String(req.params.geofsUserId || '').trim();
    if (!geofsUserId) return res.status(400).json({ error: 'geofsUserId required' });

    const live = Array.from(aircrafts.values()).find(({ payload }) =>
      String(payload?.userId || '').trim() === geofsUserId
    );

    if (!live?.payload) {
      return res.json({
        live: false,
        geofsUserId,
        lastSeen: null
      });
    }

    const user = await User.findOne({ geofsUserId }).lean();

    res.json({
      live: true,
      geofsUserId,
      aircraft: {
        callsign: live.payload.callsign || '',
        flightNo: live.payload.flightNo || '',
        type: live.payload.type || '',
        departure: live.payload.departure || '',
        arrival: live.payload.arrival || '',
        lastSeen: live.lastSeen || Date.now()
      },
      discordId: user?.discordId || null,
      username: user?.username || null,
      displayName: user?.displayName || null
    });
  } catch (err) {
    console.error('GET /api/users/geofs/:geofsUserId/live error', err);
    res.status(500).json({ error: 'Failed to lookup live status' });
  }
});
// ── Medal API ──────────────────────────────────────────────────────────

app.get('/api/users/:discordId/medals', async (req, res) => {
  try {
    const inventory = await recalculateAllMedals(req.params.discordId);
    res.json({ medals: inventory?.medals || [] });
  } catch (err) {
    console.error('[Medal] load error', err);
    res.status(500).json({ error: 'server error' });
  }
});

app.post('/api/user/medals/featured', authMiddleware, async (req, res) => {
  try {
    const { medalId } = req.body;
    const { discordId } = req.jwtUser;
    const inventory = await MedalInventory.findOne({ discordId });
    if (!inventory) return res.status(404).json({ error: 'No medals found' });
    const targetId = (medalId && medalId !== 'none') ? medalId : null;
    inventory.medals.forEach(m => {
      m.featured = Boolean(targetId && m.medalId === targetId);
    });
    await inventory.save();
    res.json({ ok: true, medals: inventory.medals });
  } catch (err) {
    console.error('[Medal] featured update error', err);
    res.status(500).json({ error: 'server error' });
  }
});

app.post('/api/user/medals/recalculate', authMiddleware, async (req, res) => {
  try {
    await recalculateAllMedals(req.jwtUser.discordId);
    const inventory = await MedalInventory.findOne({ discordId: req.jwtUser.discordId }).lean();
    res.json({ ok: true, medals: inventory?.medals || [] });
  } catch (err) {
    console.error('[Medal] recalc error', err);
    res.status(500).json({ error: 'server error' });
  }
});
// ============ Flight History API Routes ============

// 所有歷史飛行（含分頁 & 篩選）
app.get('/api/flights/history', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const page = Math.max(parseInt(req.query.page) || 0, 0);
    const filter = {};
    if (req.query.callsign) filter.callsign = new RegExp(req.query.callsign, 'i');
    if (req.query.discordId) filter.discordId = req.query.discordId;
    if (req.query.geofsUserId) filter.geofsUserId = String(req.query.geofsUserId).trim();
    if (req.query.departure) filter.departure = req.query.departure.toUpperCase();
    if (req.query.arrival) filter.arrival = req.query.arrival.toUpperCase();

    const [flights, total] = await Promise.all([
      FlightHistory.find(filter).sort({ startTime: -1 }).skip(page * limit).limit(limit).lean(),
      FlightHistory.countDocuments(filter)
    ]);
    res.json({ flights: flights.map(sanitizeFlightHistoryRecord), total, page, limit, pages: Math.ceil(total / limit) });
  } catch { res.status(500).json({ error: 'server error' }); }
});

// 特定用戶的歷史飛行（by discordId）
app.get('/api/flights/user/:discordId', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const flights = await FlightHistory.find({ discordId: req.params.discordId })
      .sort({ startTime: -1 }).limit(limit).lean();
    res.json(flights.map(sanitizeFlightHistoryRecord));
  } catch { res.status(500).json({ error: 'server error' }); }
});

// 特定用戶的歷史飛行（by geofsUserId）
app.get('/api/flights/geofs/:geofsUserId', async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 20, 100);
    const flights = await FlightHistory.find({ geofsUserId: req.params.geofsUserId })
      .sort({ startTime: -1 }).limit(limit).lean();
    res.json(flights.map(sanitizeFlightHistoryRecord));
  } catch { res.status(500).json({ error: 'server error' }); }
});

// 特定用戶所有造訪過的機場代碼（全部歷史，不受 limit 影響）
async function sendVisitedAirports(filter, res) {
  try {
    const [deps, arrs] = await Promise.all([
      FlightHistory.distinct('departure', filter),
      FlightHistory.distinct('arrival', filter)
    ]);
    const INVALID = new Set(['', 'N/A', 'UNK', 'UNKNOWN', '?', '-', 'NONE', 'NULL']);
    const codes = new Set();
    for (const c of [...deps, ...arrs]) {
      const n = String(c || '').trim().toUpperCase();
      if (n.length >= 3 && !INVALID.has(n)) codes.add(n);
    }
    res.json({ airports: [...codes] });
  } catch { res.status(500).json({ error: 'server error' }); }
}
app.get('/api/flights/airports/user/:discordId', (req, res) =>
  sendVisitedAirports({ discordId: req.params.discordId }, res));
app.get('/api/flights/airports/geofs/:geofsUserId', (req, res) =>
  sendVisitedAirports({ geofsUserId: req.params.geofsUserId }, res));

// 單次飛行詳情（長期資料只保存摘要；舊 session ID 仍可查短期詳細資料）
app.get('/api/flights/:sessionId', async (req, res) => {
  try {
    const history = await FlightHistory.findById(req.params.sessionId).lean();
    if (history) {
      // 歷史摘要不含軌跡，從對應的 FlightSession 帶入簡化軌跡與到期時間
      const session = history.sessionId
        ? await FlightSession.findById(history.sessionId).select('trackSnapshot expiresAt').lean()
        : null;
      const record = sanitizeFlightHistoryRecord(history);
      record.trackSnapshot = session?.trackSnapshot || null;
      record.trackExpiresAt = session?.expiresAt || null;
      return res.json(record);
    }
    const session = await FlightSession.findById(req.params.sessionId).lean();
    if (!session) return res.status(404).json({ error: 'not found' });
    const record = sanitizeFlightHistoryRecord(session);
    record.trackExpiresAt = session.expiresAt || null;
    res.json(record);
  } catch { res.status(500).json({ error: 'server error' }); }
});

// 飛行統計（by discordId）
app.get('/api/flights/stats/:discordId', async (req, res) => {
  try {
    const stats = await FlightHistory.aggregate([
      { $match: { discordId: req.params.discordId } },
      {
        $group: {
          _id: '$discordId',
          totalFlights: { $sum: 1 },
          totalDistanceNm: { $sum: '$distanceNm' },
          totalDuration: { $sum: '$duration' },
          maxAlt: {
            $max: {
              $cond: [
                {
                  $and: [
                    { $gte: ['$maxAlt', RECORD_ALTITUDE_MIN_FT] },
                    { $lte: ['$maxAlt', RECORD_ALTITUDE_MAX_FT] }
                  ]
                },
                '$maxAlt',
                0
              ]
            }
          },
          maxSpeed: {
            $max: {
              $cond: [
                {
                  $and: [
                    { $gte: ['$maxSpeed', RECORD_SPEED_MIN_KTS] },
                    { $lte: ['$maxSpeed', RECORD_SPEED_MAX_KTS] }
                  ]
                },
                '$maxSpeed',
                0
              ]
            }
          }
        }
      }
    ]);
    res.json(stats[0] || { totalFlights: 0, totalDistanceNm: 0, totalDuration: 0 });
  } catch { res.status(500).json({ error: 'server error' }); }
});

// 刪除飛行紀錄（管理員）
app.get('/api/whois/:callsign', async (req, res) => {
  try {
    const callsign = String(req.params.callsign || '').trim().toUpperCase();
    const normalizedQuery = normalizeFlightLookup(callsign);
    if (!normalizedQuery) return res.status(400).json({ error: 'Callsign is required' });

    const live = Array.from(aircrafts.values()).find(({ payload }) =>
      normalizeFlightLookup(payload?.callsign) === normalizedQuery ||
      normalizeFlightLookup(payload?.flightNo) === normalizedQuery
    );

    if (!live?.payload) {
      return res.status(404).json({ error: 'Live aircraft not found' });
    }

    const geofsUserId = live.payload.userId ? String(live.payload.userId).trim() : null;
    const user = geofsUserId ? await User.findOne({ geofsUserId }).lean() : null;

    res.json({
      live: true,
      callsign,
      aircraft: {
        callsign: live.payload.callsign || callsign,
        flightNo: live.payload.flightNo || '',
        type: live.payload.type || '',
        departure: live.payload.departure || '',
        arrival: live.payload.arrival || '',
        geofsUserId,
        discordId: user?.discordId || null,
        username: user?.username || null,
        displayName: user?.displayName || null,
        lastSeen: live.lastSeen || Date.now(),
      }
    });
  } catch (err) {
    console.error('GET /api/whois/:callsign error', err);
    res.status(500).json({ error: 'Failed to lookup callsign' });
  }
});

app.get('/admin/me', requireAdmin, async (req, res) => {
  res.json({ ok: true, admin: req.adminUser });
});

app.delete('/admin/flights/:sessionId', requireAdmin, async (req, res) => {
  try {
    const history = await FlightHistory.findByIdAndDelete(req.params.sessionId).lean();
    const flight = history?.sessionId
      ? await FlightSession.findByIdAndDelete(history.sessionId).lean()
      : await FlightSession.findByIdAndDelete(req.params.sessionId).lean();
    if (!history && flight) {
      await FlightHistory.deleteOne({ sessionId: flight._id });
    }
    if (history || flight) {
      await logAdminAction(req, {
        action: 'flight.delete',
        targetType: 'flight',
        targetId: req.params.sessionId,
        before: history || flight
      });
    }
    res.json({ ok: true });
  } catch { res.status(500).json({ error: 'server error' }); }
});

// ============ Airline Registry API ============
app.post('/api/airline', authMiddleware, async (req, res) => {
  try {
    if (!AIRLINE_WEBHOOK_URL) return res.status(500).json({ error: 'Webhook not configured' });
    const { icao, iata, name, country, logo } = req.body;
    if (!icao || !iata || !name || !country)
      return res.status(400).json({ error: 'Missing required fields: icao, iata, name, country' });

    const registry = loadAirlineRegistry();
    const duplicate = findExistingAirlineEntry(registry, { icao, iata, name });
    if (duplicate) {
      const existingName = duplicate.entry?.name || name;
      const existingIcao = duplicate.entry?.icao || icao;
      return res.status(409).json({
        error: `Airline already exists in database (${duplicate.field}: ${existingName} / ${existingIcao})`
      });
    }

    const authUser = getOptionalAuthUser(req);
    const submitter = authUser?.discordId
      ? await User.findOne({ discordId: authUser.discordId }).select('discordId username displayName').lean()
      : null;

    const entry = { name, icao, iata, country };
    if (logo) entry.logo = logo;
    const jsonStr = JSON.stringify({ [icao]: entry }, null, 2);

    const webhookRes = await fetch(AIRLINE_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'Airline Registry',
        avatar_url: 'https://i.ibb.co/fzm8m0LS/geofs-flightradar.webp',
        embeds: [{
          title: `✈ New Airline — ${name}`,
          color: 0xf0a500,
          fields: [
            { name: 'ICAO', value: `\`${icao}\``, inline: true },
            { name: 'IATA', value: `\`${iata}\``, inline: true },
            { name: 'Country', value: country, inline: true },
            ...(submitter ? [{
              name: 'Submitted by',
              value: `<@${submitter.discordId}>`,
              inline: true
            }] : []),
            { name: 'JSON Payload', value: `\`\`\`json\n${jsonStr}\n\`\`\`` }
          ],
          ...(logo && { thumbnail: { url: logo } }),
          footer: { text: `Airline Registry · ${new Date().toISOString()}` }
        }]
      })
    });
    if (!webhookRes.ok) {
      const errText = await webhookRes.text();
      return res.status(502).json({ error: `Discord error: ${webhookRes.status} ${errText}` });
    }

    appendAirlineSubmission({
      payload: { [icao]: entry },
      submitter: submitter ? {
        discordId: submitter.discordId,
        username: submitter.username || null,
        displayName: submitter.displayName || null,
      } : null,
    });

    res.json({ ok: true });
  } catch (err) {
    console.error('Airline API error:', err);
    res.status(500).json({ error: err.message || 'server error' });
  }
});

// ============ Photo Admin Routes ============
app.get('/admin/users/search', requireAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (!q) return res.status(400).json({ error: 'search query required' });

    const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const users = await User.find({
      $or: [
        { discordId: q },
        { geofsUserId: q },
        { username: new RegExp(escaped, 'i') },
        { displayName: new RegExp(escaped, 'i') }
      ]
    })
      .select('discordId username displayName geofsUserId linkedAt createdAt geofsUpdatedBy lastLoginIp loginIps uploadBanned uploadBanReason uploadBanIps uploadBannedAt uploadBannedBy')
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    res.json(users);
  } catch (err) {
    console.error('Admin user search error:', err);
    res.status(500).json({ error: 'server error' });
  }
});

app.get('/admin/users/upload-bans', requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 100, 300);
    const users = await User.find({ uploadBanned: true })
      .select('discordId username displayName geofsUserId lastLoginIp loginIps uploadBanned uploadBanReason uploadBanIps uploadBannedAt uploadBannedBy')
      .sort({ uploadBannedAt: -1, createdAt: -1 })
      .limit(limit)
      .lean();

    res.json(users);
  } catch (err) {
    console.error('Admin upload ban list error:', err);
    res.status(500).json({ error: 'server error' });
  }
});

app.get('/admin/audit', requireAdmin, async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const filter = {};
    if (req.query.targetType) filter.targetType = String(req.query.targetType);
    if (req.query.targetId) filter.targetId = String(req.query.targetId);
    if (req.query.action) filter.action = String(req.query.action);

    const entries = await AdminAudit.find(filter)
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    res.json(entries);
  } catch (err) {
    console.error('Admin audit error:', err);
    res.status(500).json({ error: 'server error' });
  }
});

app.patch('/admin/users/:discordId/geofs', requireAdmin, async (req, res) => {
  try {
    const geofsUserId = String(req.body.geofsUserId || '').trim();
    if (!geofsUserId) return res.status(400).json({ error: 'geofsUserId required' });
    if (!/^\d+$/.test(geofsUserId)) return res.status(400).json({ error: 'GeoFS ID must be numbers' });

    const taken = await User.findOne({
      geofsUserId,
      discordId: { $ne: req.params.discordId }
    }).select('discordId username displayName geofsUserId').lean();
    if (taken) {
      return res.status(409).json({
        error: 'GeoFS ID is already linked to another user',
        user: taken
      });
    }

    const before = await User.findOne({ discordId: req.params.discordId })
      .select('discordId username displayName geofsUserId linkedAt createdAt geofsUpdatedBy lastLoginIp loginIps uploadBanned uploadBanReason uploadBanIps uploadBannedAt uploadBannedBy')
      .lean();
    if (!before) return res.status(404).json({ error: 'user not found' });

    const admin = getAdminActor(req);
    const user = await User.findOneAndUpdate(
      { discordId: req.params.discordId },
      {
        geofsUserId,
        linkedAt: new Date(),
        geofsUpdatedBy: {
          ...admin,
          previousGeofsUserId: before.geofsUserId || null,
          at: new Date()
        }
      },
      { new: true }
    ).select('discordId username displayName geofsUserId linkedAt createdAt geofsUpdatedBy lastLoginIp loginIps uploadBanned uploadBanReason uploadBanIps uploadBannedAt uploadBannedBy').lean();

    await logAdminAction(req, {
      action: 'user.geofs.update',
      targetType: 'user',
      targetId: req.params.discordId,
      before: { geofsUserId: before.geofsUserId || null },
      after: { geofsUserId: user.geofsUserId || null }
    });
    res.json({ ok: true, user });
  } catch (err) {
    console.error('Admin GeoFS update error:', err);
    res.status(500).json({ error: 'server error' });
  }
});

app.patch('/admin/users/:discordId/upload-ban', requireAdmin, async (req, res) => {
  try {
    const banned = req.body.banned !== false;
    const reason = String(req.body.reason || '').trim().slice(0, 500);
    const before = await User.findOne({ discordId: req.params.discordId })
      .select('discordId username displayName lastLoginIp loginIps uploadBanned uploadBanReason uploadBanIps uploadBannedAt uploadBannedBy')
      .lean();
    if (!before) return res.status(404).json({ error: 'user not found' });

    const admin = getAdminActor(req);
    const banIps = banned
      ? uniqueStrings([before.lastLoginIp, ...(before.loginIps || [])])
      : [];

    const update = banned
      ? {
        $set: {
          uploadBanned: true,
          uploadBanReason: reason || 'Upload privileges suspended by admin',
          uploadBanIps: banIps,
          uploadBannedAt: new Date(),
          uploadBannedBy: admin
        }
      }
      : {
        $set: { uploadBanned: false, uploadBanIps: [] },
        $unset: { uploadBanReason: '', uploadBannedAt: '', uploadBannedBy: '' }
      };

    const user = await User.findOneAndUpdate(
      { discordId: req.params.discordId },
      update,
      { new: true }
    )
      .select('discordId username displayName geofsUserId linkedAt createdAt geofsUpdatedBy lastLoginIp loginIps uploadBanned uploadBanReason uploadBanIps uploadBannedAt uploadBannedBy')
      .lean();

    await logAdminAction(req, {
      action: banned ? 'user.upload-ban' : 'user.upload-unban',
      targetType: 'user',
      targetId: req.params.discordId,
      before: {
        uploadBanned: Boolean(before.uploadBanned),
        uploadBanReason: before.uploadBanReason || null,
        uploadBanIps: before.uploadBanIps || []
      },
      after: {
        uploadBanned: Boolean(user.uploadBanned),
        uploadBanReason: user.uploadBanReason || null,
        uploadBanIps: user.uploadBanIps || []
      }
    });

    res.json({ ok: true, user, bannedIpCount: banIps.length });
  } catch (err) {
    console.error('Admin upload-ban error:', err);
    res.status(500).json({ error: 'server error' });
  }
});
// ============ Admin: 直接為未登入過的玩家建立 link ============
app.post('/admin/users/create-link', requireAdmin, async (req, res) => {
  try {
    const discordId = String(req.body.discordId || '').trim();
    const geofsUserId = String(req.body.geofsUserId || '').trim();

    if (!discordId) return res.status(400).json({ error: 'discordId required' });
    if (!geofsUserId) return res.status(400).json({ error: 'geofsUserId required' });
    if (!/^\d+$/.test(discordId)) return res.status(400).json({ error: 'discordId must be numbers' });
    if (!/^\d+$/.test(geofsUserId)) return res.status(400).json({ error: 'geofsUserId must be numbers' });

    // 檢查 GeoFS ID 是否被別人占用
    const takenByGeofs = await User.findOne({
      geofsUserId,
      discordId: { $ne: discordId }
    }).select('discordId username displayName geofsUserId').lean();
    if (takenByGeofs) {
      return res.status(409).json({
        error: 'GeoFS ID is already linked to another user',
        user: takenByGeofs
      });
    }

    const admin = getAdminActor(req);
    const before = await User.findOne({ discordId })
      .select('discordId username displayName geofsUserId linkedAt').lean();

    // upsert：若玩家之後正常登入，OAuth 不會覆蓋 geofsUserId（$set 不含它）
    const user = await User.findOneAndUpdate(
      { discordId },
      {
        $set: {
          geofsUserId,
          linkedAt: new Date(),
          geofsUpdatedBy: {
            ...admin,
            previousGeofsUserId: before?.geofsUserId || null,
            at: new Date()
          }
        },
        $setOnInsert: {
          username: discordId,         // 暫用 discordId 當 placeholder
          displayName: `User ${discordId}`,
          photos: [],
          apiKey: generateApiKey(),
          createdAt: new Date()
        }
      },
      { upsert: true, new: true }
    ).select('discordId username displayName geofsUserId linkedAt createdAt geofsUpdatedBy').lean();

    await logAdminAction(req, {
      action: before ? 'user.geofs.admin-update' : 'user.geofs.admin-create',
      targetType: 'user',
      targetId: discordId,
      before: { geofsUserId: before?.geofsUserId || null },
      after: { geofsUserId }
    });

    res.json({ ok: true, created: !before, user });
  } catch (err) {
    console.error('Admin create-link error:', err);
    res.status(500).json({ error: err.message || 'server error' });
  }
});
app.get('/admin/photos/pending', requireAdmin, async (req, res) => {
  try { res.json(await Photo.find({ status: 'pending' }).sort({ createdAt: -1 })); }
  catch { res.status(500).json({ error: 'server error' }); }
});
app.post('/admin/photos/:id/approve', requireAdmin, async (req, res) => {
  try {
    const photo = await Photo.findById(req.params.id);
    if (!photo) return res.status(404).json({ error: 'not found' });
    const before = photo.toObject();
    photo.status = 'approved'; await photo.save();
    await logAdminAction(req, {
      action: 'photo.approve',
      targetType: 'photo',
      targetId: String(photo._id),
      before: { status: before.status },
      after: { status: photo.status }
    });
    if (photo.discordId) {
      await PhotoNotification.create({
        discordId: photo.discordId, photoId: String(photo._id),
        type: 'approved', caption: photo.caption || '', thumbUrl: photo.thumb || ''
      });
    }
    res.json({ message: 'approved' });
  } catch { res.status(500).json({ error: 'server error' }); }
});
app.post('/admin/photos/:id/reject', requireAdmin, async (req, res) => {
  try {
    const photo = await Photo.findById(req.params.id);
    if (!photo) return res.status(404).json({ error: 'not found' });
    const before = photo.toObject();
    const reason = (req.body.reason || '').trim();
    photo.status = 'rejected';
    if (reason) photo.rejectReason = reason;
    await photo.save();
    await logAdminAction(req, {
      action: 'photo.reject',
      targetType: 'photo',
      targetId: String(photo._id),
      before: { status: before.status, rejectReason: before.rejectReason || null },
      after: { status: photo.status, rejectReason: photo.rejectReason || null }
    });
    if (photo.discordId) {
      await PhotoNotification.create({
        discordId: photo.discordId, photoId: String(photo._id),
        type: 'rejected', caption: photo.caption || '', thumbUrl: photo.thumb || '',
        rejectReason: reason || null
      });
    }
    res.json({ message: 'rejected' });
  } catch { res.status(500).json({ error: 'server error' }); }
});
app.delete('/admin/photos/:id', requireAdmin, async (req, res) => {
  try {
    const photo = await Photo.findByIdAndDelete(req.params.id).lean();
    if (photo) {
      await logAdminAction(req, {
        action: 'photo.delete',
        targetType: 'photo',
        targetId: req.params.id,
        before: photo
      });
    }
    res.json({ message: 'deleted' });
  }
  catch { res.status(500).json({ error: 'server error' }); }
});

// ============ Photo Public Routes ============
app.get('/api/photos', async (req, res) => {
  try { res.json(await Photo.find({ status: 'approved' }).sort({ createdAt: -1 })); }
  catch { res.status(500).json({ error: 'server error' }); }
});
app.get('/api/photos/user/:userId', async (req, res) => {
  try {
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(Math.max(requestedLimit, 1), 100)
      : 60;
    res.json(await Photo.find({ userId: req.params.userId, status: 'approved' }).sort({ createdAt: -1 }).limit(limit));
  } catch { res.status(500).json({ error: 'server error' }); }
});

// ============ Live Track Routes ============
app.post('/api/report/position', async (req, res) => {
  try {
    if (!allowPosition(req.body, req.headers, req.socket.remoteAddress, resolveAircraftId)) return res.status(403).json({ ok: false, error: 'rejected' });
    const payload = await handlePlayerPositionUpdate(req.body || {}, {
      source: 'HTTP',
      includeTrackPoint: true
    });
    if (!payload) return res.status(400).json({ ok: false, error: 'aircraft id required' });

    let bindReminder = false;
    if (req.body.userId) {
      try {
        const user = await User.findOne({ geofsUserId: String(req.body.userId) }).lean();
        if (!user || !user.discordId) {
          bindReminder = true;
        }
      } catch (err) { }
    }

    res.json({ ok: true, aircraftId: payload.id, serverTime: Date.now(), bindReminder });
  } catch (err) {
    console.error('[HTTP] position report error', err);
    res.status(500).json({ ok: false, error: 'server error' });
  }
});

app.post('/api/report/landing', async (req, res) => {
  try {
    if (!allowControl(req.body?.aircraftId || req.body?.id, req.headers, req.socket.remoteAddress)) return res.status(403).json({ ok: false, error: 'rejected' });
    const ok = await handleLandingReport(req.body || {}, {
      source: 'HTTP',
      aircraftId: req.body?.aircraftId || req.body?.id || null
    });
    if (!ok) return res.status(400).json({ ok: false, error: 'invalid or unconfirmed landing report' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[HTTP] landing report error', err);
    res.status(500).json({ ok: false, error: 'server error' });
  }
});

app.post('/api/report/pause', async (req, res) => {
  try {
    if (!allowControl(req.body?.aircraftId || req.body?.id || req.body?.callsign, req.headers, req.socket.remoteAddress)) return res.status(403).json({ ok: false, error: 'rejected' });
    const ok = handlePlayerPause(req.body || {}, { source: 'HTTP' });
    if (!ok) return res.status(400).json({ ok: false, error: 'aircraftId required' });
    res.json({ ok: true });
  } catch (err) {
    console.error('[HTTP] pause report error', err);
    res.status(500).json({ ok: false, error: 'server error' });
  }
});

app.post('/api/report/disconnect', async (req, res) => {
  try {
    if (!allowControl(req.body?.aircraftId || req.body?.id, req.headers, req.socket.remoteAddress)) return res.status(403).json({ ok: false, error: 'rejected' });
    const aircraftId = String(req.body?.aircraftId || req.body?.id || '').trim();
    if (!aircraftId) return res.status(400).json({ ok: false, error: 'aircraftId required' });
    scheduleFlightFinalization(aircraftId, 'completed');
    res.json({ ok: true });
  } catch (err) {
    console.error('[HTTP] disconnect report error', err);
    res.status(500).json({ ok: false, error: 'server error' });
  }
});

app.delete('/clear/:aircraftId', async (req, res) => {
  try {
    await FlightPoint.deleteMany({ aircraftId: req.params.aircraftId });
    broadcastToATC({ type: 'aircraft_track_clear', payload: { aircraftId: req.params.aircraftId } });
    res.sendStatus(200);
  } catch { res.status(500).json({ error: 'server error' }); }
});

app.get('/api/tracks/all', async (req, res) => {
  try {
    const now = Date.now();
    const parsedStart = Number.parseInt(req.query.start, 10);
    const startTime = Number.isFinite(parsedStart)
      ? Math.max(now - RETENTION_MS, parsedStart)
      : (now - DEFAULT_REPLAY_WINDOW_MS);
    const bucketMs = getReplayBucketMs(startTime, now);
    const aircraftIds = await FlightPoint.distinct('aircraftId', { ts: { $gte: startTime, $lte: now } });
    const grouped = {};
    const batchSize = 8;
    for (let i = 0; i < aircraftIds.length; i += batchSize) {
      const batch = aircraftIds.slice(i, i + batchSize);
      const results = await Promise.all(batch.map(async aircraftId => {
        try {
          const [track, meta] = await Promise.all([
            loadReplayTrackForAircraft(aircraftId, startTime, now, bucketMs),
            loadReplayMetaForAircraft(aircraftId, startTime, now)
          ]);
          return track ? [aircraftId, { track, meta }] : null;
        } catch (err) {
          console.error(`Failed to fetch replay track for ${aircraftId}`, err);
          return null;
        }
      }));
      results.forEach(entry => {
        if (!entry) return;
        grouped[entry[0]] = entry[1];
      });
    }
    res.json(grouped);
  } catch (err) {
    console.error('Failed to fetch replay tracks', err);
    res.status(500).json({ error: 'Failed to fetch all tracks' });
  }
});

app.get('/api/tracks/:aircraftId', async (req, res) => {
  try {
    const { aircraftId } = req.params;
    const startTime = parseInt(req.query.start) || (Date.now() - 6 * 60 * 60 * 1000);
    const docs = await FlightPoint.find({ aircraftId, ts: { $gte: startTime } })
      .sort({ ts: 1 }).limit(20000).lean();
    const tracks = docs.map(d => ({ lat: d.lat, lon: d.lon, alt: d.alt || 0, speed: d.speed || 0, ts: d.ts }));
    res.json({ tracks });
  } catch { res.status(500).json({ error: 'Failed to fetch tracks' }); }
});

// ============ Upload ============
const UPLOAD_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR);

const storage = multer.diskStorage({
  destination: UPLOAD_DIR,
  filename: (req, file, cb) => {
    const ext = mime.extension(file.mimetype) || 'jpg';
    cb(null, Date.now() + '-' + Math.random().toString(36).slice(2, 9) + '.' + ext);
  }
});
const upload = multer({ storage, limits: { fileSize: 30 * 1024 * 1024 } });

app.post('/api/upload', requirePhotoUploadAccess, upload.single('photo'), async (req, res) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'no file' });
    if (!IMGBB_API_KEY) return res.status(500).json({ error: 'ImgBB API key not configured' });

    const formData = new FormData();
    formData.append('image', fs.readFileSync(file.path).toString('base64'));
    const imgbbResponse = await fetch(`https://api.imgbb.com/1/upload?key=${IMGBB_API_KEY}`, { method: 'POST', body: formData });
    const imgbbData = await imgbbResponse.json();
    if (!imgbbData.success) throw new Error('ImgBB upload failed: ' + (imgbbData.error?.message || 'unknown'));
    fs.unlinkSync(file.path);

    const photographer = req.uploadUser.username || req.uploadUser.displayName || 'anon';
    const { caption = '', tags = '', lat, lon, userId } = req.body;
    const photo = await Photo.create({
      file: imgbbData.data.url, thumb: imgbbData.data.url,
      photographer, caption,
      tags: tags.split(',').map(s => s.trim()).filter(Boolean),
      lat: lat ? Number(lat) : null, lon: lon ? Number(lon) : null,
      userId: userId || null, discordId: req.uploadUser.discordId, status: 'pending'
    });
    res.json({ ok: true, photo });
  } catch (err) {
    console.error('Upload error:', err);
    res.status(500).json({ error: err.message || 'server error' });
  }
});

// ============ Static Routes ============
app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'atc.html')));
app.get('/admin.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/upload.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'upload.html')));
app.get('/gallery.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'gallery.html')));
app.get('/photomap.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'photomap.html')));
app.get('/airline.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'airline.html')));
app.get('/airlines.json', (req, res) => res.sendFile(path.join(__dirname, 'airlines.json')));
app.get('/history.html', (req, res) => res.sendFile(path.join(__dirname, 'public', 'history.html')));
app.get('/atc', (req, res) => res.sendFile(path.join(__dirname, 'public', 'atc', 'index.html')));
app.get('/health', (req, res) => res.send('ok'));

// ============ 定期清理 ============

// 清理逾時飛機（30 秒）
setInterval(async () => {
  const now = Date.now();
  const removed = [];
  for (const [id, v] of aircrafts.entries()) {
    if (now - v.lastSeen > 30_000) {
      if (pendingFlightFinalizations.has(id)) continue;
      removed.push(id);
      clearAdaptiveAircraftUpdate(id);
      try {
        scheduleFlightFinalization(id, 'completed', NETWORK_OUTAGE_FINALIZE_GRACE_MS);
      } catch (err) {
        console.error('cleanup error', err);
      }
    }
  }
  if (removed.length) {
    broadcastToATC({ type: 'aircraft_remove', payload: removed });
    removed.forEach(aircraftId =>
      broadcastToATC({ type: 'aircraft_track_clear', payload: { aircraftId } })
    );
  }
}, 5000);

// 清理過期 FlightPoint（每 6 小時）
setInterval(async () => {
  try {
    await FlightPoint.deleteMany({ ts: { $lt: Date.now() - RETENTION_MS } });
  } catch (err) {
    console.error('Prune error', err);
  }
}, 6 * 60 * 60 * 1000);

// 清理與壓縮 FlightSession（每 6 小時）
setInterval(() => {
  maintainFlightSessions();
}, 6 * 60 * 60 * 1000);

// ============ 啟動 ============
server.listen(PORT, '0.0.0.0', () => {
  console.log(`✅ Server listening on port ${PORT}`);
  console.log(`✅ WebSocket:      wss://geofs-flightradar.duckdns.org/ws`);
  console.log(`✅ Socket.IO:      https://geofs-flightradar.duckdns.org/socket.io/`);
  console.log(`✅ Discord OAuth:  /auth/discord`);
  console.log(`✅ Flight History: /api/flights/history`);
});