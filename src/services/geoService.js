const net = require('node:net');

// Compact representative country metadata (name, lat, lon, default IANA timezone).
// Used with trusted proxy geo headers (Cloudflare/Vercel) and optional non-blocking IP fallback on Heroku.
const COUNTRY_META = {
  US: ['United States', 39.8, -98.6, 'America/New_York'],
  GB: ['United Kingdom', 54.0, -2.0, 'Europe/London'],
  CA: ['Canada', 56.1, -106.3, 'America/Toronto'],
  DE: ['Germany', 51.2, 10.4, 'Europe/Berlin'],
  FR: ['France', 46.2, 2.2, 'Europe/Paris'],
  ES: ['Spain', 40.4, -3.7, 'Europe/Madrid'],
  IT: ['Italy', 41.9, 12.6, 'Europe/Rome'],
  NL: ['Netherlands', 52.1, 5.3, 'Europe/Amsterdam'],
  SE: ['Sweden', 60.1, 18.6, 'Europe/Stockholm'],
  NO: ['Norway', 60.5, 8.5, 'Europe/Oslo'],
  PL: ['Poland', 51.9, 19.1, 'Europe/Warsaw'],
  PT: ['Portugal', 39.4, -8.2, 'Europe/Lisbon'],
  IE: ['Ireland', 53.4, -8.2, 'Europe/Dublin'],
  CH: ['Switzerland', 46.8, 8.2, 'Europe/Zurich'],
  AU: ['Australia', -25.3, 133.8, 'Australia/Sydney'],
  NZ: ['New Zealand', -40.9, 174.9, 'Pacific/Auckland'],
  JP: ['Japan', 36.2, 138.3, 'Asia/Tokyo'],
  KR: ['South Korea', 35.9, 127.8, 'Asia/Seoul'],
  IN: ['India', 20.6, 79.0, 'Asia/Kolkata'],
  CN: ['China', 35.9, 104.2, 'Asia/Shanghai'],
  SG: ['Singapore', 1.35, 103.8, 'Asia/Singapore'],
  PH: ['Philippines', 12.9, 121.8, 'Asia/Manila'],
  ID: ['Indonesia', -0.8, 113.9, 'Asia/Jakarta'],
  VN: ['Vietnam', 14.1, 108.3, 'Asia/Ho_Chi_Minh'],
  TH: ['Thailand', 15.9, 100.9, 'Asia/Bangkok'],
  MY: ['Malaysia', 4.2, 101.9, 'Asia/Kuala_Lumpur'],
  PK: ['Pakistan', 30.4, 69.3, 'Asia/Karachi'],
  BD: ['Bangladesh', 23.7, 90.4, 'Asia/Dhaka'],
  TR: ['Turkey', 38.9, 35.2, 'Europe/Istanbul'],
  SA: ['Saudi Arabia', 23.9, 45.1, 'Asia/Riyadh'],
  AE: ['UAE', 23.4, 53.8, 'Asia/Dubai'],
  EG: ['Egypt', 26.8, 30.8, 'Africa/Cairo'],
  MA: ['Morocco', 31.8, -7.1, 'Africa/Casablanca'],
  NG: ['Nigeria', 9.1, 8.7, 'Africa/Lagos'],
  ZA: ['South Africa', -30.6, 22.9, 'Africa/Johannesburg'],
  KE: ['Kenya', -0.02, 37.9, 'Africa/Nairobi'],
  GH: ['Ghana', 7.9, -1.0, 'Africa/Accra'],
  BR: ['Brazil', -14.2, -51.9, 'America/Sao_Paulo'],
  MX: ['Mexico', 23.6, -102.5, 'America/Mexico_City'],
  AR: ['Argentina', -38.4, -63.6, 'America/Argentina/Buenos_Aires'],
  CO: ['Colombia', 4.6, -74.3, 'America/Bogota'],
  CL: ['Chile', -35.7, -71.5, 'America/Santiago'],
  PE: ['Peru', -9.2, -75.0, 'America/Lima'],
  RU: ['Russia', 61.5, 105.3, 'Europe/Moscow'],
  UA: ['Ukraine', 48.4, 31.2, 'Europe/Kyiv'],
  RO: ['Romania', 45.9, 25.0, 'Europe/Bucharest'],
  GR: ['Greece', 39.1, 21.8, 'Europe/Athens'],
  CZ: ['Czechia', 49.8, 15.5, 'Europe/Prague'],
  AT: ['Austria', 47.5, 14.5, 'Europe/Vienna'],
  BE: ['Belgium', 50.5, 4.5, 'Europe/Brussels'],
  DK: ['Denmark', 56.3, 9.5, 'Europe/Copenhagen'],
  FI: ['Finland', 61.9, 25.7, 'Europe/Helsinki'],
  TW: ['Taiwan', 23.7, 121.0, 'Asia/Taipei'],
  HK: ['Hong Kong', 22.3, 114.2, 'Asia/Hong_Kong'],
  IL: ['Israel', 31.0, 34.9, 'Asia/Jerusalem'],
};

const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const GEO_CACHE_MAX_ENTRIES = 20000;

/**
 * Convert an ISO-3166 alpha-2 country code into its Unicode flag emoji.
 *
 * @param {string} code
 * @returns {string}
 */
function countryCodeToFlag(code) {
  if (typeof code !== 'string' || !/^[A-Z]{2}$/.test(code)) {
    return '';
  }
  return String.fromCodePoint(
    0x1f1e6 + code.charCodeAt(0) - 65,
    0x1f1e6 + code.charCodeAt(1) - 65
  );
}

/**
 * Compute Haversine distance in kilometers rounded to the nearest 100 km for privacy.
 */
function approxDistanceKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const km = 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  if (km < 100) {
    return 100;
  }
  return Math.round(km / 100) * 100;
}

/**
 * Return true if an IP is loopback, link-local, or private (RFC 1918 / RFC 4193).
 *
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateOrLocalIp(ip) {
  if (!ip || typeof ip !== 'string') {
    return true;
  }
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10 || parts[0] === 127 || parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  const lower = ip.toLowerCase();
  if (
    lower === '::1' ||
    lower === '0000:0000:0000:0000:0000:0000:0000:0001' ||
    lower.startsWith('fc') ||
    lower.startsWith('fd') ||
    lower.startsWith('fe80')
  ) {
    return true;
  }
  return false;
}

/**
 * Build a normalized geo record from an ISO country code + optional coords/timezone.
 */
function buildGeoRecord(code, { countryName, lat, lon, timezone } = {}) {
  const upper = typeof code === 'string' ? code.trim().toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(upper) || upper === 'XX' || upper === 'T1') {
    return null;
  }
  const meta = COUNTRY_META[upper];
  return {
    countryCode: upper,
    countryName:
      typeof countryName === 'string' && countryName.trim()
        ? countryName.trim()
        : meta
          ? meta[0]
          : upper,
    flag: countryCodeToFlag(upper),
    lat: Number.isFinite(lat) ? lat : meta ? meta[1] : null,
    lon: Number.isFinite(lon) ? lon : meta ? meta[2] : null,
    timezone:
      typeof timezone === 'string' && timezone.trim().length > 0 && timezone.trim().length <= 64
        ? timezone.trim()
        : meta
          ? meta[3]
          : null,
  };
}

/**
 * Extract coarse, privacy-safe geo context from trusted reverse-proxy headers.
 * Only trusted when trustProxyHops > 0 so direct clients cannot forge headers.
 */
function extractClientGeo(handshake, trustProxyHops = 0) {
  if (!trustProxyHops || trustProxyHops <= 0 || !handshake || !handshake.headers) {
    return null;
  }

  const headers = handshake.headers;
  const rawCode =
    headers['cf-ipcountry'] ||
    headers['x-vercel-ip-country'] ||
    headers['x-geo-country'];

  if (typeof rawCode !== 'string') {
    return null;
  }

  const headerLat = Number(headers['cf-iplatitude'] ?? headers['x-vercel-ip-latitude']);
  const headerLon = Number(headers['cf-iplongitude'] ?? headers['x-vercel-ip-longitude']);
  const rawTz = headers['cf-timezone'] || headers['x-vercel-ip-timezone'];

  return buildGeoRecord(rawCode, {
    lat: Number.isFinite(headerLat) ? headerLat : undefined,
    lon: Number.isFinite(headerLon) ? headerLon : undefined,
    timezone: typeof rawTz === 'string' ? rawTz : undefined,
  });
}

/**
 * Bounded, 24h-cached non-blocking GeoIP fallback for hosts without proxy geo headers (e.g. Heroku).
 * Caches by ephemeral peerKey (never stores raw IP addresses).
 */
class GeoLookupService {
  /**
   * @param {{ enabled?: boolean, timeoutMs?: number, fetchImpl?: typeof fetch }} [options]
   */
  constructor({ enabled = true, timeoutMs = 1500, fetchImpl } = {}) {
    this.enabled = enabled;
    this.timeoutMs = timeoutMs;
    this.fetchImpl = fetchImpl || globalThis.fetch;
    /** @type {Map<string, { geo: object|null, expiresAt: number }>} */
    this.cache = new Map();
    /** @type {Map<string, Promise<object|null>>} */
    this.inflight = new Map();
  }

  /**
   * Return cached geo for peerKey synchronously if available.
   */
  getCached(peerKey, now = Date.now()) {
    const entry = this.cache.get(peerKey);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAt <= now) {
      this.cache.delete(peerKey);
      return undefined;
    }
    return entry.geo;
  }

  /**
   * Resolve coarse country-level geo for a public IP without blocking connections.
   *
   * @param {string} ip
   * @param {string} peerKey
   * @returns {Promise<object|null>}
   */
  async lookup(ip, peerKey) {
    if (!this.enabled || typeof this.fetchImpl !== 'function' || isPrivateOrLocalIp(ip)) {
      return null;
    }

    const cached = this.getCached(peerKey);
    if (cached !== undefined) {
      return cached;
    }

    const existing = this.inflight.get(peerKey);
    if (existing) {
      return existing;
    }

    const task = this._fetchFromProvider(ip)
      .then((geo) => {
        this._setCache(peerKey, geo);
        return geo;
      })
      .catch(() => null)
      .finally(() => {
        this.inflight.delete(peerKey);
      });

    this.inflight.set(peerKey, task);
    return task;
  }

  /**
   * @private
   */
  _setCache(peerKey, geo) {
    this.cache.set(peerKey, { geo, expiresAt: Date.now() + GEO_CACHE_TTL_MS });
    while (this.cache.size > GEO_CACHE_MAX_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /**
   * @private
   */
  async _fetchFromProvider(ip) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(
        `https://ipwho.is/${encodeURIComponent(ip)}?fields=success,country,country_code,latitude,longitude,timezone`,
        {
          method: 'GET',
          headers: { 'User-Agent': 'HeyStranger/1.0' },
          signal: controller.signal,
        }
      );
      if (!res.ok) {
        return null;
      }
      const data = await res.json();
      if (!data || data.success !== true || !data.country_code) {
        return null;
      }
      return buildGeoRecord(data.country_code, {
        countryName: data.country,
        lat: Number(data.latitude),
        lon: Number(data.longitude),
        timezone: data.timezone && typeof data.timezone.id === 'string' ? data.timezone.id : undefined,
      });
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Build public partner geo summary for match:found (never exposes exact lat/lon).
 */
function buildPartnerGeoSummary(viewerGeo, partnerGeo) {
  if (!partnerGeo) {
    return null;
  }

  let distance = null;
  if (
    viewerGeo &&
    typeof viewerGeo.lat === 'number' &&
    typeof viewerGeo.lon === 'number' &&
    typeof partnerGeo.lat === 'number' &&
    typeof partnerGeo.lon === 'number'
  ) {
    distance = approxDistanceKm(
      viewerGeo.lat,
      viewerGeo.lon,
      partnerGeo.lat,
      partnerGeo.lon
    );
  }

  return {
    countryCode: partnerGeo.countryCode,
    countryName: partnerGeo.countryName,
    flag: partnerGeo.flag,
    timezone: partnerGeo.timezone,
    approxDistanceKm: distance,
  };
}

module.exports = {
  COUNTRY_META,
  countryCodeToFlag,
  approxDistanceKm,
  isPrivateOrLocalIp,
  extractClientGeo,
  GeoLookupService,
  buildPartnerGeoSummary,
};
