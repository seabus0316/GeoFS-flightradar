// ingest-guard.js — 飛機資料來源限制
const list = (v) => new Set(String(v || '').split(',').map(s => s.trim()).filter(Boolean));

const ALLOWED_ORIGINS = list(process.env.INGEST_ALLOWED_ORIGINS || 'https://www.geo-fs.com,https://geo-fs.com');
const STRICT_ORIGIN = process.env.INGEST_STRICT_ORIGIN !== 'false';
const REQUIRE_USER_ID = process.env.INGEST_REQUIRE_USER_ID === 'true';
const BANNED_IPS = list(process.env.BANNED_IPS);
const BANNED_USER_IDS = list(process.env.BANNED_USER_IDS);
const MAX_AIRCRAFT_PER_IP = Number(process.env.MAX_AIRCRAFT_PER_IP) || 3;
const MAX_MSGS_PER_SEC = Number(process.env.MAX_MSGS_PER_SEC) || 15;
const MAX_TOTAL_AIRCRAFT = Number(process.env.MAX_TOTAL_AIRCRAFT) || 200;
const ACTIVE_MS = 30 * 1000;

const owners = new Map();  // aircraftId -> { ip, seen }
const rates = new Map();   // ip -> { start, count }
const lastLog = new Map(); // ip+reason -> ts

// nginx 需設定：proxy_set_header X-Real-IP $remote_addr;
function clientIp(headers, fallback) {
    const fwd = String(headers['x-forwarded-for'] || '').split(',').pop().trim();
    return String(headers['x-real-ip'] || fwd || fallback || 'unknown');
}

function reject(ip, reason, origin) {
    const key = ip + reason;
    if (Date.now() - (lastLog.get(key) || 0) > 60000) {
        lastLog.set(key, Date.now());
        console.warn(`[Ingest] rejected ip=${ip} origin=${origin || '-'} reason=${reason}`);
    }
    return false;
}

const inRange = (v, min, max) =>
    v !== null && v !== '' && Number.isFinite(+v) && +v >= min && +v <= max;

// 檢查並就地截斷欄位；resolveId 為 server.js 的 resolveAircraftId
function allowPosition(p, headers, address, resolveId) {
    const ip = clientIp(headers, address);
    const origin = headers.origin;
    const no = (reason) => reject(ip, reason, origin);

    if (BANNED_IPS.has(ip)) return no('banned-ip');
    if (STRICT_ORIGIN && !ALLOWED_ORIGINS.has(origin)) return no('origin');

    const now = Date.now();
    let rate = rates.get(ip);
    if (!rate || now - rate.start >= 1000) rates.set(ip, rate = { start: now, count: 0 });
    if (++rate.count > MAX_MSGS_PER_SEC) return no('rate');

    if (!p || typeof p !== 'object') return no('payload');
    if (!inRange(p.lat, -90, 90) || !inRange(p.lon, -180, 180)) return no('position');
    if (p.alt !== undefined && !inRange(p.alt, -2000, 400000)) return no('altitude');
    if (p.speed !== undefined && !inRange(p.speed, -100, 10000)) return no('speed');

    const userId = String(p.userId || '');
    if (userId && !/^\d{1,12}$/.test(userId)) return no('userId');
    if (REQUIRE_USER_ID && !userId) return no('no-userId');
    if (BANNED_USER_IDS.has(userId)) return no('banned-user');

    const limits = { id: 64, callsign: 16, type: 64, flightNo: 16, departure: 8, arrival: 8, takeoffTime: 32, squawk: 4, playerId: 64 };
    for (const [key, max] of Object.entries(limits)) {
        if (p[key]) p[key] = String(p[key]).slice(0, max);
    }
    p.flightPlan = Array.isArray(p.flightPlan) ? p.flightPlan.slice(0, 300) : [];

    const id = resolveId(p);
    if (!id) return no('no-id');

    const owner = owners.get(id);
    if (owner && owner.ip !== ip && now - owner.seen < ACTIVE_MS) return no('id-taken');

    let active = 0;
    for (const [otherId, o] of owners) {
        if (otherId !== id && o.ip === ip && now - o.seen < ACTIVE_MS) active++;
    }
    if (active >= MAX_AIRCRAFT_PER_IP) return no('too-many-aircraft');

    // 全站上限：只擋新飛機，已在線上的不受影響
    if (!owner || now - owner.seen >= ACTIVE_MS) {
        let total = 0;
        for (const o of owners.values()) if (now - o.seen < ACTIVE_MS) total++;
        if (total >= MAX_TOTAL_AIRCRAFT) return no('server-full');
    }

    owners.set(id, { ip, seen: now });
    return true;
}

// 暫停 / 斷線 / 著陸：不能操作別人的飛機
function allowControl(aircraftId, headers, address) {
    const ip = clientIp(headers, address);
    const origin = headers.origin;
    if (BANNED_IPS.has(ip)) return reject(ip, 'banned-ip', origin);
    if (STRICT_ORIGIN && !ALLOWED_ORIGINS.has(origin)) return reject(ip, 'origin', origin);
    const owner = owners.get(String(aircraftId || ''));
    if (owner && owner.ip !== ip && Date.now() - owner.seen < ACTIVE_MS) return reject(ip, 'not-owner', origin);
    return true;
}

setInterval(() => {
    const cutoff = Date.now() - 60000;
    for (const [k, v] of owners) if (v.seen < cutoff) owners.delete(k);
    for (const [k, v] of rates) if (v.start < cutoff) rates.delete(k);
    for (const [k, v] of lastLog) if (v < cutoff) lastLog.delete(k);
}, 60000).unref();

module.exports = { allowPosition, allowControl };