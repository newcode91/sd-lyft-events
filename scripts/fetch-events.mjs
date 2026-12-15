import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const VENUES_PATH = path.join(ROOT_DIR, 'data', 'venues.json');
const STREET_FAIRS_PATH = path.join(ROOT_DIR, 'data', 'street-fairs.json');
const GEOCODE_CACHE_PATH = path.join(ROOT_DIR, 'data', 'geocode-cache.json');
const DATA_EVENTS_PATH = path.join(ROOT_DIR, 'data', 'events.json');
const PUBLIC_EVENTS_PATH = path.join(ROOT_DIR, 'public', 'data', 'events.json');

const TIMEZONE = 'America/Los_Angeles';
const WINDOW_DAYS = 7;
const MAX_GEOCODE_PER_RUN = 25;

/**
 * Formats a Date into YYYY-MM-DD in San Diego (America/Los_Angeles) time.
 */
export function getPacificDateStr(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}`;
}

/**
 * Adds N days to a YYYY-MM-DD string safely.
 */
export function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  return dt.toISOString().slice(0, 10);
}

function hhmmToMinutes(hhmm) {
  if (!hhmm || !/^\d{2}:\d{2}/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

function minutesToHhmm(totalMinutes) {
  const wrapped = ((Math.round(totalMinutes) % (24 * 60)) + 24 * 60) % (24 * 60);
  const nh = Math.floor(wrapped / 60);
  const nm = wrapped % 60;
  return `${String(nh).padStart(2, '0')}:${String(nm).padStart(2, '0')}`;
}

/**
 * Adds hours to an HH:MM string (24-hour), clamping/wrapping cleanly.
 */
function addHoursToTime(hhmm, hoursToAdd) {
  const mins = hhmmToMinutes(hhmm);
  if (mins == null) return null;
  return minutesToHhmm(mins + hoursToAdd * 60);
}

/**
 * Estimates realistic event duration in hours when the source does not publish an end time.
 * Tuned for San Diego venues & Lyft let-out timing (err slightly on time rather than 30-45m late).
 */
export function estimateDurationHours(category = '', venue = null, eventName = '') {
  const c = String(category || '').toLowerCase();
  const vName = String(venue?.name || '').toLowerCase();
  const vCat = String(venue?.category || '').toLowerCase();
  const eName = String(eventName || '').toLowerCase();

  // Explicit venue-level typical duration (e.g., Comedy clubs = 1.5h, Rady Shell = 2.25h)
  if (typeof venue?.defaultDurationHours === 'number' && venue.defaultDurationHours > 0) {
    return venue.defaultDurationHours;
  }

  // Comedy clubs vs theatre/arena comedy
  const isComedyClub =
    /\b(comedy store|comedy club|comedy co|improv|mic drop|laugh factory)\b/.test(vName) ||
    vCat === 'comedy';
  if (isComedyClub) return 1.5;
  if (c.includes('comedy') || /\bcomedy\b/.test(eName)) return 1.75;

  // Multi-hour daytime conventions, expos, fairs, festivals
  if (c.includes('convention') || c.includes('conference') || c.includes('expo') || c.includes('fair')) return 7;
  if (c.includes('festival')) return 5;

  // Sports (realistic modern runtimes)
  if (c.includes('football') || c.includes('nfl')) return 3.25;
  if (c.includes('baseball') || c.includes('mlb')) return 2.75;
  if (c.includes('hockey') || c.includes('nhl') || c.includes('ahl')) return 2.5;
  if (c.includes('basketball') || c.includes('nba') || c.includes('g league') || c.includes('soccer') || c.includes('mls')) {
    return 2.0;
  }
  if (c.includes('sports')) return 2.5;

  // Symphony, orchestral, classical, film, dance, ballet, cirque
  if (c.includes('orchestral') || c.includes('symphony') || /\bsymphony\b|\bin concert\b/.test(eName)) return 2.25;
  if (c.includes('classical') || c.includes('film') || c.includes('dance') || c.includes('ballet') || c.includes('nutcracker') || c.includes('cirque')) {
    return 2.0;
  }

  // Theatre & musicals
  if (c.includes('theatre') || c.includes('theater') || c.includes('broadway') || c.includes('musical')) {
    return 2.25;
  }

  // Concerts: large arenas/stadiums vs mid-size clubs/theatres
  if (c.includes('concert') || c.includes('music')) {
    if (venue?.tier === 'major' && (venue?.capacity || 0) >= 5000) return 2.5;
    return 2.25;
  }

  // Community, nightlife, local happenings
  if (c.includes('lecture') || c.includes('class') || c.includes('community') || c.includes('local event')) {
    return 2.0;
  }

  return 2.25;
}

/**
 * Computes an estimated end time, applying venue outdoor noise curfew clamping when configured
 * (e.g., Rady Shell & Humphreys 10:00 PM curfew for evening shows).
 */
export function estimateEndTime(startTime, category = '', venue = null, eventName = '') {
  const startMins = hhmmToMinutes(startTime);
  if (startMins == null) return null;
  const durationHours = estimateDurationHours(category, venue, eventName);
  let endMins = startMins + Math.round(durationHours * 60);

  if (venue?.curfewTime) {
    const curfewMins = hhmmToMinutes(venue.curfewTime);
    // Only clamp evening shows starting at least 60 min before curfew (e.g., 5:00 PM–9:00 PM)
    if (curfewMins != null && startMins >= 16 * 60 && startMins <= curfewMins - 60 && endMins > curfewMins) {
      endMins = curfewMins;
    }
  }

  return minutesToHhmm(endMins);
}

/**
 * Detects whether an event is alcohol-centric / nightlife / 21+ / bar / brewery / comedy-club,
 * giving Lyft drivers a high-signal indicator for riders likely needing a safe ride home.
 */
export function detectServesAlcohol(eventName = '', category = '', venue = null, description = '') {
  const nameText = String(eventName || '');
  const catText = String(category || '');
  const venueText = String(venue?.name || '');
  const descText = String(description || '');
  const combined = `${nameText} ${catText} ${venueText} ${descText}`;

  const explicitAlcohol =
    /\b21\s*\+(?!\w)|\b(bar crawl|pub crawl|santacon|speakeasy|nightclub|brewery|brew house|brewhouse|taproom|tasting room|winery|wineries|wine trail|wine tasting|beer fest|beer festival|beer garden|distillery|cocktail|cocktails|martini|martinis|margarita|margaritas|tequila|whiskey|bourbon|mezcal|mimosa|mimosas|bottomless|happy hour|booze|sip\s*&?\s*savor|sip\s+and\s+paint|paint\s+and\s+sip|bar\s+garden|holiday\s+bar|tavern)\b/i;

  // Exclude explicitly non-alcoholic / kids / family-only listings unless explicit 21+/alcohol keywords appear
  const nonAlcoholicTitle =
    /\b(mocktail|mocktails|non-alcoholic|alcohol[- ]free|sober|storytime|kids?|children'?s|toddler|youth|family fun|baby shark)\b/i;
  if (nonAlcoholicTitle.test(nameText) && !explicitAlcohol.test(nameText)) {
    return false;
  }

  if (venue?.servesAlcohol === true) return true;
  if (explicitAlcohol.test(combined)) return true;

  // Nightlife / Food & Drinks / Comedy categories (unless kids/family excluded above)
  if (/\b(nightlife|food\s*\/\s*drinks|drinks|comedy)\b/i.test(catText)) {
    return true;
  }

  // Venue names that indicate a bar/pub/brewery/winery/club (excluding coffee/juice/sushi/book/golf clubs)
  const excludedVenues =
    /\b(coffee bar|juice bar|sushi bar|oyster bar|salad bar|raw bar|book club|yacht club|golf club|country club|boys\s*&\s*girls club|athletic club|rotary club|garden club|swim club)\b/i;
  const alcoholVenueRx =
    /\b(bar|pub|tavern|lounge|nightclub|brewery|brewing|winery|cantina|saloon|alehouse|taproom|speakeasy|comedy club|comedy store|improv|whiskey|biergarten)\b/i;
  if (alcoholVenueRx.test(venueText) && !excludedVenues.test(venueText)) {
    return true;
  }

  return false;
}

/**
 * Adjusts generic 10:00-17:00 placeholder windows on ongoing theme-park listings (e.g. KPBS /events/ongoing/)
 * so drivers aren't misled by a 5:00 PM "exact" end time when parks like SeaWorld stay open until 8:00 PM+.
 */
export function adjustOngoingThemeParkTiming(ev, venue = null) {
  const isOngoingUrl = typeof ev.url === 'string' && /\/events\/ongoing\//i.test(ev.url);
  const isThemePark = Boolean(venue?.isThemePark);
  if (!isOngoingUrl && !isThemePark) return ev;

  const startMins = hhmmToMinutes(ev.startTime);
  const endMins = hhmmToMinutes(ev.endTime);
  const isGenericDaytimeWindow =
    startMins != null &&
    endMins != null &&
    startMins <= 11 * 60 &&
    (endMins === 17 * 60 || (isThemePark && Boolean(ev.endTimeEstimated) && endMins < 18 * 60));

  if (isOngoingUrl) {
    ev.isOngoing = true;
  }

  if (isThemePark && isGenericDaytimeWindow) {
    ev.isOngoing = true;
    ev.endTimeEstimated = true;
    if (venue?.eveningCloseTime && ev.date) {
      const [y, m, d] = ev.date.split('-').map(Number);
      const dow = new Date(Date.UTC(y, m - 1, d, 12, 0, 0)).getUTCDay(); // 0=Sun, 5=Fri, 6=Sat
      const isWeekend = dow === 0 || dow === 5 || dow === 6;
      const isPeakSeason = m === 12 || (m >= 6 && m <= 8);
      if (isWeekend || isPeakSeason) {
        ev.endTime = venue.eveningCloseTime;
      }
    }
  } else if (isOngoingUrl && isGenericDaytimeWindow) {
    ev.endTimeEstimated = true;
  }

  return ev;
}

/**
 * Bumps attendance estimates for large outdoor road races, parades, and street fairs
 * listed at uncataloged neighborhood venues (e.g. "Pacific Beach - CA" for Santa Run).
 */
export function estimateEventAttendance(baseAttendees, eventName = '', category = '', isCuratedVenue = false) {
  let count = Number(baseAttendees) || 250;
  if (isCuratedVenue || count >= 3000) return count;
  const text = `${eventName} ${category}`;
  if (/\b(marathon|half marathon)\b/i.test(text)) {
    count = Math.max(count, 5000);
  } else if (/\b(santa run|5k|10k|fun run|color run|turkey trot|street fair|parade)\b/i.test(text)) {
    count = Math.max(count, 3000);
  }
  return count;
}

/**
 * Enriches all events with servesAlcohol flags, ongoing/theme-park timing safeguards,
 * and road-race attendance bumps, and removes any temporary internal fields.
 */
export function enrichEventsMetadata(events, venueConfig) {
  const byId = new Map((venueConfig?.venues || []).map((v) => [v.id, v]));
  for (const ev of events || []) {
    const venue = byId.get(ev.venueId) || matchVenue(ev.venueName, venueConfig) || { name: ev.venueName };
    const isCurated = Boolean(byId.has(ev.venueId) || matchVenue(ev.venueName, venueConfig));

    // Attendance bump for major road races / parades at uncataloged neighborhood venues
    const bumped = estimateEventAttendance(ev.estimatedAttendees, ev.name, ev.category, isCurated);
    if (bumped !== ev.estimatedAttendees) {
      ev.estimatedAttendees = bumped;
      if (bumped >= 3000) ev.tier = 'major';
    }

    // Always enforce verified coordinates for curated venues (prevents SeatGeek city-center fallback coords)
    if (isCurated && typeof venue.lat === 'number' && typeof venue.lng === 'number') {
      ev.lat = venue.lat;
      ev.lng = venue.lng;
    }

    // Ongoing theme-park placeholder end-time safeguard
    adjustOngoingThemeParkTiming(ev, venue);

    // Alcohol detection (preserve explicit true from richer source descriptions)
    const detected = detectServesAlcohol(ev.name, ev.category, venue, ev._description || '');
    ev.servesAlcohol = Boolean(ev.servesAlcohol || detected);

    if ('_description' in ev) {
      delete ev._description;
    }
  }
  return events;
}

/**
 * Clamps estimated end times when the same venue hosts back-to-back shows on the same date
 * (e.g., 7:00 PM and 9:30 PM comedy club sets -> 7:00 PM show ends by 9:00 PM for room turnover).
 */
export function clampBackToBackEstimatedEndTimes(events) {
  const byDateVenue = new Map();
  for (const ev of events || []) {
    if (!ev.date || !ev.venueId || ev.status === 'cancelled') continue;
    const key = `${ev.date}|${ev.venueId}`;
    if (!byDateVenue.has(key)) byDateVenue.set(key, []);
    byDateVenue.get(key).push(ev);
  }

  for (const group of byDateVenue.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => (hhmmToMinutes(a.startTime) ?? 0) - (hhmmToMinutes(b.startTime) ?? 0));
    for (let i = 0; i < group.length - 1; i++) {
      const curr = group[i];
      const next = group[i + 1];
      if (!curr.endTimeEstimated) continue;

      const currStart = hhmmToMinutes(curr.startTime);
      let currEnd = hhmmToMinutes(curr.endTime);
      const nextStart = hhmmToMinutes(next.startTime);
      if (currStart == null || currEnd == null || nextStart == null) continue;
      if (currEnd <= currStart) currEnd += 24 * 60;

      const gapMins = nextStart - currStart;
      // Back-to-back showings at the same venue (75m to 210m apart) need >= 30m turnover
      if (gapMins >= 75 && gapMins <= 210) {
        const maxAllowedEnd = nextStart - 30;
        if (currEnd > maxAllowedEnd && maxAllowedEnd >= currStart + 60) {
          curr.endTime = minutesToHhmm(maxAllowedEnd);
        }
      }
    }
  }
}

/**
 * Filters out Ticketmaster add-ons (parking, VIP upgrades, club passes) that aren't real events.
 */
function isNonEventListing(name = '') {
  const n = name.toLowerCase();
  return (
    /\bparking\b/.test(n) ||
    /\bparkwhiz\b/.test(n) ||
    /\bvip\s*(package|upgrade|club|lounge|experience)\b/.test(n) ||
    /\bupgrade\s*only\b/.test(n) ||
    /\bnot\s*a\s*concert\s*ticket\b/.test(n) ||
    /\bfast\s*lane\b/.test(n) ||
    /\bshuttle\s*pass\b/.test(n) ||
    /\bpremier\s*club\b/.test(n)
  );
}

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const SOURCE_PRIORITY = {
  seatgeek: 10,
  ticketmaster: 9,
  'sd-convention-center': 8,
  'del-mar-fairgrounds': 8,
  'music-box': 8,
  'sd-cruise-ships': 8,
  'sd-dinner-cruises': 8,
  luma: 7,
  'google-events': 6,
  'wp-tribe': 6,
  kpbs: 5,
  'sd-reader': 4,
  'sd-street-fairs': 4,
};

const TITLE_STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'at',
  'in',
  'on',
  'of',
  'and',
  'with',
  'feat',
  'featuring',
  'presents',
  'live',
  'san',
  'diego',
  '21',
  '18',
  'all',
  'ages',
]);

function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;|&apos;/g, "'")
    .replace(/&#8217;|&#x2019;/g, "'")
    .replace(/&#8211;|&#x2013;/g, '-')
    .replace(/&#8212;|&#x2014;/g, '-')
    .replace(/&nbsp;/g, ' ')
    .trim();
}

function parse12HourTime(timeStr = '') {
  const m = String(timeStr).trim().match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] || 0);
  const mer = m[3].toLowerCase();
  if (mer === 'pm' && h < 12) h += 12;
  if (mer === 'am' && h === 12) h = 0;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function utcToPacificDateTime(raw = '') {
  if (!raw) return null;
  let iso = String(raw).trim();
  // Convert compact ICS UTC format "20261210T033000Z" -> "2026-12-10T03:30:00Z"
  const compact = iso.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (compact) {
    iso = `${compact[1]}-${compact[2]}-${compact[3]}T${compact[4]}:${compact[5]}:${compact[6]}${compact[7] || ''}`;
  }
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return null;

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(dt);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return {
    date: `${map.year}-${map.month}-${map.day}`,
    time: `${hour}:${map.minute}`,
  };
}

function isOutOfZoneText(text = '') {
  const t = String(text).toLowerCase();
  if (!t) return false;
  return /\b(tijuana|mexicali|ensenada|rosarito|temecula|murrieta|fallbrook|julian|borrego|san clemente|dana point|laguna|irvine|anaheim|los angeles|palm springs|online|virtual|zoom|webinar)\b/.test(
    t
  );
}

function normalizeText(str = '') {
  return decodeHtmlEntities(str).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * Matches a venue name against our curated San Diego venues.json directory.
 */
export function matchVenue(venueName, venueConfig) {
  const norm = normalizeText(venueName);
  if (!norm) return null;
  for (const v of venueConfig.venues) {
    if (normalizeText(v.name) === norm) return v;
    for (const alias of v.aliases || []) {
      const normAlias = normalizeText(alias);
      if (norm.includes(normAlias) || normAlias.includes(norm)) {
        return v;
      }
    }
  }
  return null;
}

/**
 * Resolves any venue name into a canonical venue object.
 * Uses venues.json for canonical ID, address, lat/lng, capacity, and tier when matched,
 * and falls back to a clean normalized slug so smaller/local venues are not dropped.
 */
export function canonicalizeVenue(venueName, venueConfig, fallback = {}) {
  const matched = matchVenue(venueName, venueConfig);
  if (matched) {
    return {
      ...matched,
      isCurated: true,
    };
  }
  const cleanName = decodeHtmlEntities(venueName || fallback.name || 'San Diego Venue').trim();
  const stripped = normalizeText(cleanName)
    .replace(/^the\s+/, '')
    .replace(/\s+san diego$/, '')
    .trim();
  const slug = (stripped || 'san-diego-venue').replace(/\s+/g, '-').slice(0, 64);
  return {
    id: slug,
    name: cleanName,
    address: fallback.address || `${cleanName}, San Diego, CA`,
    city: fallback.city || 'San Diego',
    area: fallback.area || fallback.city || 'San Diego',
    lat: typeof fallback.lat === 'number' && !Number.isNaN(fallback.lat) ? fallback.lat : null,
    lng: typeof fallback.lng === 'number' && !Number.isNaN(fallback.lng) ? fallback.lng : null,
    capacity: fallback.capacity || 250,
    tier: fallback.tier || 'hotspot',
    category: fallback.category || 'Local Event',
    isCurated: false,
  };
}

/**
 * Fuzzy title comparison for deduplicating the same event across multiple sources
 * (e.g. "Artist X (21+)" vs "Artist X live at The Casbah").
 */
export function areTitlesFuzzyMatch(titleA = '', titleB = '') {
  const normA = normalizeText(titleA);
  const normB = normalizeText(titleB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;
  if (normA.length >= 6 && normB.length >= 6 && (normA.includes(normB) || normB.includes(normA))) {
    return true;
  }

  const tokensA = new Set(normA.split(' ').filter((w) => w.length > 1 && !TITLE_STOP_WORDS.has(w)));
  const tokensB = new Set(normB.split(' ').filter((w) => w.length > 1 && !TITLE_STOP_WORDS.has(w)));
  if (tokensA.size === 0 || tokensB.size === 0) return false;

  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection += 1;
  }

  const union = tokensA.size + tokensB.size - intersection;
  const jaccard = intersection / union;
  if (jaccard >= 0.65) return true;

  const smaller = Math.min(tokensA.size, tokensB.size);
  if (smaller >= 2 && intersection / smaller >= 0.8) return true;

  return false;
}

function isWithinBounds(lat, lng, bounds) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || Number.isNaN(lat) || Number.isNaN(lng)) {
    return false;
  }
  return (
    lat >= bounds.minLat &&
    lat <= bounds.maxLat &&
    lng >= bounds.minLng &&
    lng <= bounds.maxLng
  );
}

/**
 * Fetch events from SeatGeek Platform API (free, works with personal Gmail/Outlook).
 * Sign up at https://seatgeek.com/account/develop to get SEATGEEK_CLIENT_ID.
 */
async function fetchSeatGeekEvents(venueConfig, todayStr, endStr) {
  const clientId = process.env.SEATGEEK_CLIENT_ID;
  if (!clientId) {
    console.log('[SeatGeek] Skipping — SEATGEEK_CLIENT_ID is not set.');
    return { source: 'seatgeek', ok: false, skipped: true, events: [] };
  }

  const { center, bounds } = venueConfig.region;
  const collected = [];
  let page = 1;
  let totalPages = 1;

  try {
    while (page <= totalPages && page <= 5) {
      const url = new URL('https://api.seatgeek.com/2/events');
      url.searchParams.set('client_id', clientId);
      if (process.env.SEATGEEK_CLIENT_SECRET) {
        url.searchParams.set('client_secret', process.env.SEATGEEK_CLIENT_SECRET);
      }
      url.searchParams.set('lat', String(center.lat));
      url.searchParams.set('lon', String(center.lng));
      url.searchParams.set('range', `${center.radiusMiles}mi`);
      url.searchParams.set('datetime_local.gte', `${todayStr}T00:00:00`);
      url.searchParams.set('datetime_local.lte', `${endStr}T23:59:59`);
      url.searchParams.set('per_page', '100');
      url.searchParams.set('sort', 'datetime_local.asc');
      url.searchParams.set('page', String(page));

      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
      });

      if (!res.ok) {
        throw new Error(`SeatGeek HTTP ${res.status}: ${await res.text()}`);
      }

      const json = await res.json();
      const rawEvents = json?.events || [];
      const total = json?.meta?.total || rawEvents.length;
      totalPages = Math.min(Math.ceil(total / 100) || 1, 5);

      for (const ev of rawEvents) {
        const title = ev?.title || ev?.short_title || '';
        if (!title || isNonEventListing(title)) continue;

        const sgVenue = ev?.venue || {};
        const sgVenueName = sgVenue.name || '';
        const lat = sgVenue?.location?.lat != null ? Number(sgVenue.location.lat) : null;
        const lng = sgVenue?.location?.lon != null ? Number(sgVenue.location.lon) : null;

        const sgAddress = [sgVenue.address, sgVenue.extended_address].filter(Boolean).join(', ');
        const venue = canonicalizeVenue(sgVenueName, venueConfig, {
          address: sgAddress || sgVenueName,
          city: sgVenue.city || 'San Diego',
          area: sgVenue.city || 'San Diego',
          lat,
          lng,
          capacity: Number(sgVenue.capacity) || 300,
          tier: 'hotspot',
        });

        const checkLat = venue.isCurated && venue.lat != null ? venue.lat : (lat ?? venue.lat);
        const checkLng = venue.isCurated && venue.lng != null ? venue.lng : (lng ?? venue.lng);
        if (!isWithinBounds(checkLat, checkLng, bounds)) continue;

        const dtLocal = ev?.datetime_local; // e.g. "2026-12-05T19:30:00"
        if (!dtLocal) continue;
        const localDate = dtLocal.slice(0, 10);
        if (localDate < todayStr || localDate > endStr) continue;

        const startTime = ev.time_tbd ? '19:00' : dtLocal.slice(11, 16);
        const startTimeEstimated = Boolean(ev.time_tbd);

        const typeLabel = (ev?.type || '').replace(/_/g, ' ');
        const category = typeLabel
          ? typeLabel.replace(/\b\w/g, (c) => c.toUpperCase())
          : venue.category;

        const endTime = estimateEndTime(startTime, category, venue, title);
        const endTimeEstimated = true;

        const statusRaw = String(ev?.status || 'normal').toLowerCase();
        const isCancelled = statusRaw === 'cancelled' || statusRaw === 'canceled';
        const isPostponed = statusRaw === 'postponed';

        const sgCapacity = Number(sgVenue.capacity) || 0;
        const estimatedAttendees = sgCapacity >= 500 ? sgCapacity : venue.capacity;

        collected.push({
          id: `sg-${ev.id}`,
          source: 'seatgeek',
          name: title.trim(),
          category,
          date: localDate,
          startTime,
          startTimeEstimated,
          endTime,
          endTimeEstimated,
          venueId: venue.id,
          venueName: venue.name,
          venueAddress: venue.address || sgAddress,
          area: venue.area,
          lat: checkLat,
          lng: checkLng,
          estimatedAttendees,
          attendanceSource: venue.isCurated || sgCapacity >= 500 ? 'venue-capacity' : 'estimated',
          tier: estimatedAttendees >= 3000 ? 'major' : venue.tier,
          status: isCancelled ? 'cancelled' : isPostponed ? 'postponed' : 'active',
          cancelReason: isCancelled ? 'Cancelled by organizer (SeatGeek)' : null,
          url: ev.url || null,
        });
      }

      page += 1;
    }

    console.log(`[SeatGeek] Found ${collected.length} matching San Diego events.`);
    return { source: 'seatgeek', ok: true, skipped: false, events: collected };
  } catch (err) {
    console.warn(`[SeatGeek] Fetch error: ${err.message}`);
    return { source: 'seatgeek', ok: false, skipped: false, error: err.message, events: [] };
  }
}

/**
 * Fetch events from Ticketmaster Discovery API (optional).
 */
async function fetchTicketmasterEvents(venueConfig, todayStr, endStr) {
  const apiKey = process.env.TICKETMASTER_API_KEY;
  if (!apiKey) {
    console.log('[Ticketmaster] Skipping — TICKETMASTER_API_KEY is not set.');
    return { source: 'ticketmaster', ok: false, skipped: true, events: [] };
  }

  const { center, bounds } = venueConfig.region;
  const startIso = `${todayStr}T00:00:00Z`;
  // Add +1 day buffer in UTC so late Pacific evening events on day 7 are included
  const endIso = `${addDays(endStr, 1)}T12:00:00Z`;

  const collected = [];
  let page = 0;
  let totalPages = 1;

  try {
    while (page < totalPages && page < 5) {
      const url = new URL('https://app.ticketmaster.com/discovery/v2/events.json');
      url.searchParams.set('apikey', apiKey);
      url.searchParams.set('latlong', `${center.lat},${center.lng}`);
      url.searchParams.set('radius', String(center.radiusMiles));
      url.searchParams.set('unit', 'miles');
      url.searchParams.set('startDateTime', startIso);
      url.searchParams.set('endDateTime', endIso);
      url.searchParams.set('size', '200');
      url.searchParams.set('sort', 'date,asc');
      url.searchParams.set('page', String(page));

      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
      });

      if (!res.ok) {
        throw new Error(`Ticketmaster HTTP ${res.status}: ${await res.text()}`);
      }

      const json = await res.json();
      const rawEvents = json?._embedded?.events || [];
      totalPages = Math.min(json?.page?.totalPages || 1, 5);

      for (const ev of rawEvents) {
        if (!ev?.name || isNonEventListing(ev.name)) continue;

        const tmVenue = ev?._embedded?.venues?.[0];
        const tmVenueName = tmVenue?.name || '';
        const lat = tmVenue?.location?.latitude ? Number(tmVenue.location.latitude) : null;
        const lng = tmVenue?.location?.longitude ? Number(tmVenue.location.longitude) : null;

        const addressParts = [
          tmVenue?.address?.line1,
          tmVenue?.city?.name,
          tmVenue?.state?.stateCode,
          tmVenue?.postalCode,
        ].filter(Boolean);

        const venue = canonicalizeVenue(tmVenueName, venueConfig, {
          address: addressParts.join(', ') || tmVenueName,
          city: tmVenue?.city?.name || 'San Diego',
          area: tmVenue?.city?.name || 'San Diego',
          lat,
          lng,
          capacity: 300,
          tier: 'hotspot',
        });

        const checkLat = venue.isCurated && venue.lat != null ? venue.lat : (lat ?? venue.lat);
        const checkLng = venue.isCurated && venue.lng != null ? venue.lng : (lng ?? venue.lng);
        if (!isWithinBounds(checkLat, checkLng, bounds)) continue;

        const localDate = ev?.dates?.start?.localDate;
        if (!localDate || localDate < todayStr || localDate > endStr) continue;

        const rawStartTime = ev?.dates?.start?.localTime; // HH:MM:SS
        const startTime = rawStartTime ? rawStartTime.slice(0, 5) : '19:00';
        const startTimeEstimated = !rawStartTime;

        const segment = ev?.classifications?.[0]?.segment?.name || '';
        const genre = ev?.classifications?.[0]?.genre?.name || '';
        const category = [segment, genre].filter(Boolean).join(' • ') || venue.category;

        const rawEndTime = ev?.dates?.end?.localTime;
        const endTime = rawEndTime
          ? rawEndTime.slice(0, 5)
          : estimateEndTime(startTime, category, venue, ev.name);
        const endTimeEstimated = !rawEndTime;

        const statusCode = (ev?.dates?.status?.code || 'onsale').toLowerCase();
        const isCancelled = statusCode === 'cancelled' || statusCode === 'canceled';
        const isPostponed = statusCode === 'postponed';

        collected.push({
          id: `tm-${ev.id}`,
          source: 'ticketmaster',
          name: ev.name.trim(),
          category,
          date: localDate,
          startTime,
          startTimeEstimated,
          endTime,
          endTimeEstimated,
          venueId: venue.id,
          venueName: venue.name,
          venueAddress: venue.address || addressParts.join(', '),
          area: venue.area,
          lat: checkLat,
          lng: checkLng,
          estimatedAttendees: venue.capacity,
          attendanceSource: venue.isCurated ? 'venue-capacity' : 'estimated',
          tier: venue.tier,
          status: isCancelled ? 'cancelled' : isPostponed ? 'postponed' : 'active',
          cancelReason: isCancelled ? 'Cancelled by organizer (Ticketmaster)' : null,
          url: ev.url || null,
        });
      }

      page += 1;
    }

    console.log(`[Ticketmaster] Found ${collected.length} matching San Diego events.`);
    return { source: 'ticketmaster', ok: true, skipped: false, events: collected };
  } catch (err) {
    console.warn(`[Ticketmaster] Fetch error: ${err.message}`);
    return { source: 'ticketmaster', ok: false, skipped: false, error: err.message, events: [] };
  }
}

function isSchemaEventType(typeVal) {
  if (!typeVal) return false;
  const types = Array.isArray(typeVal) ? typeVal : [typeVal];
  return types.some((t) => typeof t === 'string' && /Event$|Festival$/i.test(t));
}

/**
 * Extracts JSON-LD Event objects (including subtypes like MusicEvent and ItemList wrappers) from HTML.
 */
function extractJsonLdEvents(html) {
  const results = [];
  const regex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const roots = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.['@graph'])
          ? parsed['@graph']
          : [parsed];
      for (const root of roots) {
        if (!root) continue;
        if (root['@type'] === 'ItemList' && Array.isArray(root.itemListElement)) {
          for (const el of root.itemListElement) {
            const candidate = el?.item || el;
            if (isSchemaEventType(candidate?.['@type'])) {
              results.push(candidate);
            }
          }
        } else if (isSchemaEventType(root['@type'])) {
          results.push(root);
        }
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }
  return results;
}

/**
 * Scrapes San Diego Convention Center public calendar (visitsandiego.com/calendar).
 */
async function fetchConventionCenterEvents(venueConfig, todayStr, endStr) {
  const sdcc = venueConfig.venues.find((v) => v.id === 'sd-convention-center');
  try {
    const res = await fetch('https://www.visitsandiego.com/calendar', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; SDLyftEventsBot/1.0; personal-use)',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const ldEvents = extractJsonLdEvents(html);
    const events = [];

    for (const item of ldEvents) {
      const name = item.name?.trim();
      const startRaw = item.startDate;
      if (!name || !startRaw) continue;

      const localDate = String(startRaw).slice(0, 10);
      if (localDate < todayStr || localDate > endStr) continue;

      const timeMatch = String(startRaw).match(/T(\d{2}:\d{2})/);
      const endMatch = item.endDate ? String(item.endDate).match(/T(\d{2}:\d{2})/) : null;
      const startTime = timeMatch ? timeMatch[1] : '08:00';
      const endTime = endMatch ? endMatch[1] : '17:00';

      const desc = `${item.description || ''}`;
      const attMatch = desc.match(/([\d,]{4,7})\s*(attendees|guests|people|visitors)/i);
      const parsedAttendance = attMatch ? Number(attMatch[1].replace(/,/g, '')) : null;
      const estimatedAttendees = parsedAttendance || sdcc.capacity;

      const slug = normalizeText(name).replace(/\s+/g, '-').slice(0, 48);
      events.push({
        id: `sdcc-${localDate}-${slug}`,
        source: 'sd-convention-center',
        name,
        category: 'Professional & Convention',
        date: localDate,
        startTime,
        startTimeEstimated: !timeMatch,
        endTime,
        endTimeEstimated: !endMatch,
        venueId: sdcc.id,
        venueName: sdcc.name,
        venueAddress: sdcc.address,
        area: sdcc.area,
        lat: sdcc.lat,
        lng: sdcc.lng,
        estimatedAttendees,
        attendanceSource: parsedAttendance ? 'published' : 'venue-estimate',
        tier: estimatedAttendees >= 3000 ? 'major' : 'hotspot',
        status: String(item.eventStatus || '').toLowerCase().includes('cancelled') ? 'cancelled' : 'active',
        cancelReason: String(item.eventStatus || '').toLowerCase().includes('cancelled')
          ? 'Cancelled on SD Convention Center calendar'
          : null,
        url: item.url || 'https://www.visitsandiego.com/calendar',
      });
    }

    console.log(`[SD Convention Center] Found ${events.length} events.`);
    return { source: 'sd-convention-center', ok: true, skipped: false, events };
  } catch (err) {
    console.warn(`[SD Convention Center] Scrape warning: ${err.message}`);
    return { source: 'sd-convention-center', ok: false, skipped: false, error: err.message, events: [] };
  }
}

/**
 * Scrapes Del Mar Fairgrounds public events page (delmarfairgrounds.com/events/).
 */
async function fetchDelMarEvents(venueConfig, todayStr, endStr) {
  const dmf = venueConfig.venues.find((v) => v.id === 'del-mar-fairgrounds');
  try {
    const res = await fetch('https://www.delmarfairgrounds.com/events/', {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; SDLyftEventsBot/1.0; personal-use)',
        Accept: 'text/html,application/xhtml+xml',
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const ldEvents = extractJsonLdEvents(html);
    const events = [];

    for (const item of ldEvents) {
      const name = item.name?.trim();
      const startRaw = item.startDate;
      if (!name || !startRaw) continue;

      const localDate = String(startRaw).slice(0, 10);
      if (localDate < todayStr || localDate > endStr) continue;

      const timeMatch = String(startRaw).match(/T(\d{2}:\d{2})/);
      const endMatch = item.endDate ? String(item.endDate).match(/T(\d{2}:\d{2})/) : null;
      const startTime = timeMatch ? timeMatch[1] : '10:00';
      const endTime = endMatch ? endMatch[1] : '18:00';

      const slug = normalizeText(name).replace(/\s+/g, '-').slice(0, 48);
      events.push({
        id: `dmf-${localDate}-${slug}`,
        source: 'del-mar-fairgrounds',
        name,
        category: 'Fair / Expo / Racing',
        date: localDate,
        startTime,
        startTimeEstimated: !timeMatch,
        endTime,
        endTimeEstimated: !endMatch,
        venueId: dmf.id,
        venueName: dmf.name,
        venueAddress: dmf.address,
        area: dmf.area,
        lat: dmf.lat,
        lng: dmf.lng,
        estimatedAttendees: dmf.capacity,
        attendanceSource: 'venue-estimate',
        tier: 'major',
        status: String(item.eventStatus || '').toLowerCase().includes('cancelled') ? 'cancelled' : 'active',
        cancelReason: String(item.eventStatus || '').toLowerCase().includes('cancelled')
          ? 'Cancelled on Del Mar Fairgrounds calendar'
          : null,
        url: item.url || 'https://www.delmarfairgrounds.com/events/',
      });
    }

    console.log(`[Del Mar Fairgrounds] Found ${events.length} events.`);
    return { source: 'del-mar-fairgrounds', ok: true, skipped: false, events };
  } catch (err) {
    console.warn(`[Del Mar Fairgrounds] Scrape warning: ${err.message}`);
    return { source: 'del-mar-fairgrounds', ok: false, skipped: false, error: err.message, events: [] };
  }
}

/**
 * Computes date(s) (YYYY-MM-DD) for a recurring annual street fair rule in a given year.
 */
export function resolveFairDatesForYear(schedule, year) {
  const fmt = (y, m, d) =>
    `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;

  if (schedule.type === 'sunday-before-thanksgiving') {
    // Thanksgiving = 4th Thursday of November
    const nov1Day = new Date(Date.UTC(year, 10, 1)).getUTCDay();
    const firstThu = 1 + ((4 - nov1Day + 7) % 7);
    const fourthThu = firstThu + 21;
    return [fmt(year, 11, fourthThu - 4)];
  }

  if (schedule.type === 'nth-weekday-of-month') {
    const firstDay = new Date(Date.UTC(year, schedule.month - 1, 1)).getUTCDay();
    const firstMatch = 1 + ((schedule.weekday - firstDay + 7) % 7);
    return [fmt(year, schedule.month, firstMatch + (schedule.nth - 1) * 7)];
  }

  if (schedule.type === 'last-weekday-of-month') {
    const lastDate = new Date(Date.UTC(year, schedule.month, 0));
    const diff = (lastDate.getUTCDay() - schedule.weekday + 7) % 7;
    return [fmt(year, schedule.month, lastDate.getUTCDate() - diff)];
  }

  if (schedule.type === 'nth-weekend-of-month') {
    const firstDay = new Date(Date.UTC(year, schedule.month - 1, 1)).getUTCDay();
    const firstSat = 1 + ((6 - firstDay + 7) % 7);
    const sat = firstSat + (schedule.nth - 1) * 7;
    return [fmt(year, schedule.month, sat), fmt(year, schedule.month, sat + 1)];
  }

  if (schedule.type === 'last-weekend-of-month') {
    const lastDate = new Date(Date.UTC(year, schedule.month, 0));
    const daysInMonth = lastDate.getUTCDate();
    const lastSun = daysInMonth - lastDate.getUTCDay();
    return [fmt(year, schedule.month, lastSun - 1), fmt(year, schedule.month, lastSun)];
  }

  if (schedule.type === 'first-fri-sat-of-month') {
    const firstDay = new Date(Date.UTC(year, schedule.month - 1, 1)).getUTCDay();
    const firstFri = 1 + ((5 - firstDay + 7) % 7);
    return [fmt(year, schedule.month, firstFri), fmt(year, schedule.month, firstFri + 1)];
  }

  return [];
}

/**
 * Loads recurring major San Diego street fairs (Encinitas Street Fair, Carlsbad Village Faire, etc.)
 * that fall inside the active 7-day window.
 */
async function fetchRecurringStreetFairs(todayStr, endStr) {
  try {
    const config = JSON.parse(await fs.readFile(STREET_FAIRS_PATH, 'utf8'));
    const years = new Set([Number(todayStr.slice(0, 4)), Number(endStr.slice(0, 4))]);
    const events = [];

    for (const fair of config.fairs || []) {
      for (const year of years) {
        const dates = resolveFairDatesForYear(fair.schedule, year);
        for (const dateStr of dates) {
          if (dateStr < todayStr || dateStr > endStr) continue;
          events.push({
            id: `fair-${fair.id}-${dateStr}`,
            source: 'sd-street-fairs',
            name: fair.name,
            category: fair.category,
            date: dateStr,
            startTime: fair.startTime,
            startTimeEstimated: false,
            endTime: fair.endTime,
            endTimeEstimated: false,
            venueId: fair.venueId,
            venueName: fair.venueName,
            venueAddress: fair.venueAddress,
            area: fair.area,
            lat: fair.lat,
            lng: fair.lng,
            estimatedAttendees: fair.estimatedAttendees,
            attendanceSource: 'historical-estimate',
            tier: 'major',
            status: 'active',
            cancelReason: null,
            url: null,
          });
        }
      }
    }

    console.log(`[SD Street Fairs] Matched ${events.length} annual street fairs in window.`);
    return { source: 'sd-street-fairs', ok: true, skipped: false, events };
  } catch (err) {
    console.warn(`[SD Street Fairs] Warning: ${err.message}`);
    return { source: 'sd-street-fairs', ok: false, skipped: false, error: err.message, events: [] };
  }
}

/**
 * Fetches San Diego events from Luma (lu.ma/san-diego) via Schema.org JSON-LD ItemList.
 */
async function fetchLumaEvents(venueConfig, todayStr, endStr) {
  const { bounds } = venueConfig.region;
  const collected = [];
  try {
    const res = await fetch('https://lu.ma/san-diego', {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const ldEvents = extractJsonLdEvents(html);

    for (const ev of ldEvents) {
      const name = decodeHtmlEntities(ev.name || '');
      if (!name || isNonEventListing(name)) continue;

      const startPt = utcToPacificDateTime(ev.startDate);
      if (!startPt || startPt.date < todayStr || startPt.date > endStr) continue;
      const endPt = utcToPacificDateTime(ev.endDate);

      const loc = ev.location || {};
      const addrObj = typeof loc.address === 'object' ? loc.address : {};
      const addressStr = [
        addrObj.streetAddress,
        addrObj.addressLocality,
        addrObj.addressRegion,
        addrObj.postalCode,
      ]
        .filter(Boolean)
        .join(', ');
      const rawVenueName = loc.name || addrObj.streetAddress || 'San Diego';
      if (isOutOfZoneText(`${rawVenueName} ${addressStr}`)) continue;

      const lat = loc.geo?.latitude != null ? Number(loc.geo.latitude) : loc.latitude != null ? Number(loc.latitude) : null;
      const lng = loc.geo?.longitude != null ? Number(loc.geo.longitude) : loc.longitude != null ? Number(loc.longitude) : null;

      const venue = canonicalizeVenue(rawVenueName, venueConfig, {
        address: addressStr || `${rawVenueName}, San Diego, CA`,
        city: addrObj.addressLocality || 'San Diego',
        area: addrObj.addressLocality || 'San Diego',
        lat,
        lng,
        capacity: 150,
        tier: 'hotspot',
        category: 'Community & Culture',
      });

      const checkLat = venue.isCurated && venue.lat != null ? venue.lat : (lat ?? venue.lat);
      const checkLng = venue.isCurated && venue.lng != null ? venue.lng : (lng ?? venue.lng);
      if (checkLat != null && checkLng != null && !isWithinBounds(checkLat, checkLng, bounds)) continue;

      const endTime = endPt ? endPt.time : estimateEndTime(startPt.time, 'Community & Culture', venue, name);
      collected.push({
        id: `luma-${normalizeText(ev['@id'] || ev.url || `${startPt.date}-${name}`).slice(0, 48)}`,
        source: 'luma',
        name,
        category: 'Community & Culture',
        date: startPt.date,
        startTime: startPt.time,
        startTimeEstimated: false,
        endTime,
        endTimeEstimated: !endPt,
        venueId: venue.id,
        venueName: venue.name,
        venueAddress: venue.address,
        area: venue.area,
        lat: checkLat,
        lng: checkLng,
        estimatedAttendees: venue.capacity,
        attendanceSource: venue.isCurated ? 'venue-capacity' : 'estimated',
        tier: venue.tier,
        status: 'active',
        cancelReason: null,
        url: ev.url || 'https://lu.ma/san-diego',
      });
    }

    console.log(`[Luma] Found ${collected.length} San Diego events in window.`);
    return { source: 'luma', ok: true, skipped: false, events: collected };
  } catch (err) {
    console.warn(`[Luma] Warning: ${err.message}`);
    return { source: 'luma', ok: false, skipped: false, error: err.message, events: [] };
  }
}

/**
 * Fetches San Diego events from San Diego Reader (sandiegoreader.com/events/).
 * Covers indie music venues (Casbah, Soda Bar, etc.), galleries, comedy, and neighborhood happenings.
 */
async function fetchSanDiegoReaderEvents(venueConfig, todayStr, endStr) {
  const collected = [];
  try {
    const res = await fetch('https://www.sandiegoreader.com/events/', {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();

    const itemRegex = /<article[^>]*class="sdr-this-week-source__item"([^>]*)>/gi;
    let m;
    while ((m = itemRegex.exec(html)) !== null) {
      const attrs = m[1];
      const getAttr = (k) => {
        const am = attrs.match(new RegExp(`data-${k}="([^"]*)"`, 'i'));
        return am ? decodeHtmlEntities(am[1]) : '';
      };

      const id = getAttr('event-id');
      const title = getAttr('title');
      const date = getAttr('date');
      const timeRaw = getAttr('time');
      const place = getAttr('place');
      const category = getAttr('category') || 'Local Event';
      const relUrl = getAttr('url');

      if (!title || !date || date < todayStr || date > endStr) continue;
      if (isNonEventListing(title) || isOutOfZoneText(`${place} ${title}`)) continue;

      const parsedTime = parse12HourTime(timeRaw);
      const startTime = parsedTime || '19:00';
      const startTimeEstimated = !parsedTime;

      const venue = canonicalizeVenue(place || 'San Diego', venueConfig, {
        address: place ? `${place}, San Diego, CA` : 'San Diego, CA',
        area: 'San Diego',
        capacity: 250,
        tier: 'hotspot',
        category,
      });
      const endTime = estimateEndTime(startTime, category, venue, title);

      collected.push({
        id: `sdr-${id || normalizeText(`${date}-${place}-${title}`).slice(0, 48)}`,
        source: 'sd-reader',
        name: title,
        category,
        date,
        startTime,
        startTimeEstimated,
        endTime,
        endTimeEstimated: true,
        venueId: venue.id,
        venueName: venue.name,
        venueAddress: venue.address,
        area: venue.area,
        lat: venue.lat,
        lng: venue.lng,
        estimatedAttendees: venue.capacity,
        attendanceSource: venue.isCurated ? 'venue-capacity' : 'estimated',
        tier: venue.tier,
        status: 'active',
        cancelReason: null,
        url: relUrl ? new URL(relUrl, 'https://www.sandiegoreader.com').href : 'https://www.sandiegoreader.com/events/',
      });
    }

    console.log(`[SD Reader] Found ${collected.length} San Diego events in window.`);
    return { source: 'sd-reader', ok: true, skipped: false, events: collected };
  } catch (err) {
    console.warn(`[SD Reader] Warning: ${err.message}`);
    return { source: 'sd-reader', ok: false, skipped: false, error: err.message, events: [] };
  }
}

/**
 * Fetches San Diego arts, gallery, exhibition, and cultural events from KPBS (kpbs.org/events/all).
 * Uses embedded ICS calendar link metadata for exact UTC start/end times and street addresses.
 */
async function fetchKpbsEvents(venueConfig, todayStr, endStr) {
  const collected = [];
  try {
    const res = await fetch('https://www.kpbs.org/events/all', {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();

    const promoRegex = /<ps-promo[^>]*class="EventPromo[^"]*"[^>]*>([\s\S]*?)<\/ps-promo>/gi;
    let m;
    while ((m = promoRegex.exec(html)) !== null) {
      const block = m[1];
      const icsMatch = block.match(/<ps-ics-file-link([^>]*)>/i);
      if (!icsMatch) continue;
      const attrs = icsMatch[1];
      const getData = (k) => {
        const am = attrs.match(new RegExp(`data-${k}="([^"]*)"`, 'i'));
        if (!am) return '';
        try {
          return decodeHtmlEntities(decodeURIComponent(am[1]));
        } catch {
          return decodeHtmlEntities(am[1]);
        }
      };

      const title = getData('title');
      const startPt = utcToPacificDateTime(getData('start-time'));
      const endPt = utcToPacificDateTime(getData('end-time'));
      const locationAddr = getData('location');
      const description = getData('description');
      const uid = getData('uid');

      if (!title || !startPt || startPt.date < todayStr || startPt.date > endStr) continue;
      if (isNonEventListing(title) || isOutOfZoneText(`${locationAddr} ${title}`)) continue;

      const venueMatch = block.match(/class="EventPromo[^"]*-venue[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
      const rawVenueName = venueMatch
        ? decodeHtmlEntities(venueMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
        : locationAddr || 'San Diego';

      const urlMatch = block.match(/<h3[^>]*class="EventPromo[^"]*-title"[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"/i);
      const catMatch = block.match(/class="EventPromo[^"]*-categories-item"[^>]*><a[^>]*>([^<]+)<\/a>/i);
      const category = catMatch ? decodeHtmlEntities(catMatch[1]) : 'Arts & Culture';

      const venue = canonicalizeVenue(rawVenueName, venueConfig, {
        address: locationAddr || `${rawVenueName}, San Diego, CA`,
        area: 'San Diego',
        capacity: 250,
        tier: 'hotspot',
        category,
      });

      const endTime = endPt ? endPt.time : estimateEndTime(startPt.time, category, venue, title);
      collected.push({
        id: `kpbs-${uid || normalizeText(`${startPt.date}-${title}`).slice(0, 48)}`,
        source: 'kpbs',
        name: title,
        category,
        date: startPt.date,
        startTime: startPt.time,
        startTimeEstimated: false,
        endTime,
        endTimeEstimated: !endPt,
        venueId: venue.id,
        venueName: venue.name,
        venueAddress: venue.isCurated ? venue.address : locationAddr || venue.address,
        area: venue.area,
        lat: venue.lat,
        lng: venue.lng,
        estimatedAttendees: venue.capacity,
        attendanceSource: venue.isCurated ? 'venue-capacity' : 'estimated',
        tier: venue.tier,
        status: 'active',
        cancelReason: null,
        url: urlMatch ? urlMatch[1] : 'https://www.kpbs.org/events',
        _description: description,
      });
    }

    console.log(`[KPBS] Found ${collected.length} San Diego arts/culture events in window.`);
    return { source: 'kpbs', ok: true, skipped: false, events: collected };
  } catch (err) {
    console.warn(`[KPBS] Warning: ${err.message}`);
    return { source: 'kpbs', ok: false, skipped: false, error: err.message, events: [] };
  }
}

/**
 * Fetches Music Box San Diego upcoming shows directly via Schema.org JSON-LD.
 */
async function fetchMusicBoxEvents(venueConfig, todayStr, endStr) {
  const venue = matchVenue('Music Box', venueConfig);
  if (!venue) return { source: 'music-box', ok: true, skipped: false, events: [] };
  const collected = [];
  try {
    const res = await fetch('https://www.musicboxsd.com/', {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const ldEvents = extractJsonLdEvents(html);

    for (const ev of ldEvents) {
      const name = decodeHtmlEntities(ev.name || '');
      if (!name || isNonEventListing(name)) continue;
      const startPt = utcToPacificDateTime(ev.startDate);
      if (!startPt || startPt.date < todayStr || startPt.date > endStr) continue;

      const endTime = estimateEndTime(startPt.time, 'Concerts & Nightlife', venue, name);
      collected.push({
        id: `mb-${normalizeText(`${startPt.date}-${name}`).slice(0, 48)}`,
        source: 'music-box',
        name,
        category: 'Concerts & Nightlife',
        date: startPt.date,
        startTime: startPt.time,
        startTimeEstimated: false,
        endTime,
        endTimeEstimated: true,
        venueId: venue.id,
        venueName: venue.name,
        venueAddress: venue.address,
        area: venue.area,
        lat: venue.lat,
        lng: venue.lng,
        estimatedAttendees: venue.capacity,
        attendanceSource: 'venue-capacity',
        tier: venue.tier,
        status: 'active',
        cancelReason: null,
        url: ev.url || 'https://www.musicboxsd.com/',
      });
    }

    console.log(`[Music Box] Found ${collected.length} shows in window.`);
    return { source: 'music-box', ok: true, skipped: false, events: collected };
  } catch (err) {
    console.warn(`[Music Box] Warning: ${err.message}`);
    return { source: 'music-box', ok: false, skipped: false, error: err.message, events: [] };
  }
}

/**
 * Parses SerpAPI Google Events date strings like "Dec 6", "Sun, Dec 6, 7:00 PM" into YYYY-MM-DD + HH:MM.
 */
function parseGoogleEventDateTime(dateObj, todayStr) {
  const year = Number(todayStr.slice(0, 4));
  const startDateRaw = String(dateObj?.start_date || '').trim();
  const whenRaw = String(dateObj?.when || '').trim();
  if (!startDateRaw) return null;

  const parsed = new Date(`${startDateRaw} ${year}`);
  if (Number.isNaN(parsed.getTime())) return null;

  // Handle Dec -> Jan year rollover cleanly
  const todayMonth = Number(todayStr.slice(5, 7));
  if (todayMonth === 12 && parsed.getMonth() === 0) {
    parsed.setFullYear(year + 1);
  }
  const dateStr = `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(
    parsed.getDate()
  ).padStart(2, '0')}`;

  const times = [...whenRaw.matchAll(/(\d{1,2}(?::\d{2})?\s*(?:am|pm))/gi)].map((m) => parse12HourTime(m[1]));
  const startTime = times[0] || '19:00';
  const endTime = times[1] || null;
  return { date: dateStr, startTime, startTimeEstimated: !times[0], endTime };
}

/**
 * Fetches San Diego events from SerpAPI Google Events API (optional — activates when SERPAPI_KEY is set).
 * Aggregates Eventbrite, KPBS, Facebook, Luma, galleries, and local venues in one JSON feed.
 */
async function fetchSerpApiGoogleEvents(venueConfig, todayStr, endStr) {
  const apiKey = process.env.SERPAPI_KEY;
  if (!apiKey) {
    console.log('[Google Events / SerpAPI] Skipping — SERPAPI_KEY is not set.');
    return { source: 'google-events', ok: false, skipped: true, events: [] };
  }

  const collected = [];
  const chipsList = ['date:today', 'date:week'];
  try {
    for (const chip of chipsList) {
      const url = new URL('https://serpapi.com/search.json');
      url.searchParams.set('engine', 'google_events');
      url.searchParams.set('q', 'Events in San Diego');
      url.searchParams.set('htichips', chip);
      url.searchParams.set('hl', 'en');
      url.searchParams.set('gl', 'us');
      url.searchParams.set('api_key', apiKey);

      const res = await fetch(url, { headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error(`SerpAPI HTTP ${res.status}: ${await res.text()}`);
      const json = await res.json();
      const rawEvents = json?.events_results || [];

      for (const ev of rawEvents) {
        const title = decodeHtmlEntities(ev.title || '');
        if (!title || isNonEventListing(title)) continue;

        const dt = parseGoogleEventDateTime(ev.date, todayStr);
        if (!dt || dt.date < todayStr || dt.date > endStr) continue;

        const rawVenueName = ev.venue?.name || ev.address?.[0] || 'San Diego';
        const addressStr = Array.isArray(ev.address) ? ev.address.join(', ') : '';
        if (isOutOfZoneText(`${rawVenueName} ${addressStr}`)) continue;

        const venue = canonicalizeVenue(rawVenueName, venueConfig, {
          address: addressStr || `${rawVenueName}, San Diego, CA`,
          area: 'San Diego',
          capacity: 250,
          tier: 'hotspot',
          category: 'Local Event',
        });

        const endTime = dt.endTime || estimateEndTime(dt.startTime, venue.category || 'Local Event', venue, title);
        collected.push({
          id: `ge-${normalizeText(`${dt.date}-${venue.id}-${title}`).slice(0, 48)}`,
          source: 'google-events',
          name: title,
          category: venue.category || 'Local Event',
          date: dt.date,
          startTime: dt.startTime,
          startTimeEstimated: dt.startTimeEstimated,
          endTime,
          endTimeEstimated: !dt.endTime,
          venueId: venue.id,
          venueName: venue.name,
          venueAddress: venue.isCurated ? venue.address : addressStr || venue.address,
          area: venue.area,
          lat: venue.lat,
          lng: venue.lng,
          estimatedAttendees: venue.capacity,
          attendanceSource: venue.isCurated ? 'venue-capacity' : 'estimated',
          tier: venue.tier,
          status: 'active',
          cancelReason: null,
          url: ev.link || ev.ticket_info?.[0]?.link || null,
        });
      }
    }

    console.log(`[Google Events / SerpAPI] Found ${collected.length} San Diego events in window.`);
    return { source: 'google-events', ok: true, skipped: false, events: collected };
  } catch (err) {
    console.warn(`[Google Events / SerpAPI] Warning: ${err.message}`);
    return { source: 'google-events', ok: false, skipped: false, error: err.message, events: [] };
  }
}

/**
 * Reusable WordPress The Events Calendar REST API fetcher (/wp-json/tribe/events/v1/events).
 * Configure domains in data/venues.json under "wpTribeSites": [{ "name": "...", "origin": "https://..." }].
 */
async function fetchWpTribeEvents(venueConfig, todayStr, endStr) {
  const sites = venueConfig.wpTribeSites || [];
  if (sites.length === 0) {
    return { source: 'wp-tribe', ok: false, skipped: true, events: [] };
  }

  const collected = [];
  let anyOk = false;
  for (const site of sites) {
    try {
      const url = new URL('/wp-json/tribe/events/v1/events', site.origin);
      url.searchParams.set('start_date', `${todayStr} 00:00:00`);
      url.searchParams.set('end_date', `${endStr} 23:59:59`);
      url.searchParams.set('per_page', '50');
      const res = await fetch(url, { headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json' } });
      if (!res.ok) continue;
      const json = await res.json();
      anyOk = true;

      for (const ev of json?.events || []) {
        const title = decodeHtmlEntities(ev.title || '');
        if (!title || isNonEventListing(title)) continue;
        const startRaw = String(ev.start_date || '');
        const date = startRaw.slice(0, 10);
        if (!date || date < todayStr || date > endStr) continue;
        const startTime = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(startRaw) ? startRaw.slice(11, 16) : '19:00';
        const rawVenueName = ev.venue?.venue || site.name || 'San Diego';
        const addr = [ev.venue?.address, ev.venue?.city, ev.venue?.state, ev.venue?.zip].filter(Boolean).join(', ');
        const venue = canonicalizeVenue(rawVenueName, venueConfig, {
          address: addr || `${rawVenueName}, San Diego, CA`,
          area: ev.venue?.city || 'San Diego',
          capacity: 250,
          tier: 'hotspot',
        });
        const wpCategory = ev.categories?.[0]?.name || venue.category;
        const endRaw = String(ev.end_date || '');
        const endTime = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(endRaw)
          ? endRaw.slice(11, 16)
          : estimateEndTime(startTime, wpCategory, venue, title);

        collected.push({
          id: `wp-${ev.id || normalizeText(`${date}-${title}`).slice(0, 40)}`,
          source: 'wp-tribe',
          name: title,
          category: wpCategory,
          date,
          startTime,
          startTimeEstimated: Boolean(ev.all_day),
          endTime,
          endTimeEstimated: !endRaw,
          venueId: venue.id,
          venueName: venue.name,
          venueAddress: venue.isCurated ? venue.address : addr || venue.address,
          area: venue.area,
          lat: venue.lat,
          lng: venue.lng,
          estimatedAttendees: venue.capacity,
          attendanceSource: venue.isCurated ? 'venue-capacity' : 'estimated',
          tier: venue.tier,
          status: 'active',
          cancelReason: null,
          url: ev.url || site.origin,
        });
      }
    } catch {
      // Skip unreachable WP site
    }
  }

  console.log(`[WP Tribe] Found ${collected.length} events across ${sites.length} site(s).`);
  return { source: 'wp-tribe', ok: anyOk, skipped: false, events: collected };
}

/**
 * Estimates cruise ship passenger capacity by vessel name for Lyft pickup sizing.
 */
function estimateCruiseShipPassengers(shipName = '') {
  const n = String(shipName || '').toLowerCase();
  if (/oasis|symphony|wonder of the seas|harmony|allure|icon/.test(n)) return 5500;
  if (/princess|quantum|ovation|navigator|voyager/.test(n)) return 3100;
  if (/celebrity|solstice|eclipse|millennium/.test(n)) return 2850;
  if (/koningsdam|rotterdam|nieuw statendam/.test(n)) return 2650;
  if (/disney/.test(n)) return 2400;
  if (/serenade|radiance|brilliance|jewel/.test(n)) return 2400;
  if (/norwegian|ncl/.test(n)) return 2350;
  if (/zaandam|volendam|zuiderdam|eurodam|nieuw amsterdam/.test(n)) return 1450;
  if (/crystal|silver|seabourn|azamara|regent|viking|oceania/.test(n)) return 850;
  return 2200;
}

const MONTH_NAME_MAP = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

/**
 * Parses CruiseMapper San Diego port schedule HTML rows into cruise arrival objects.
 */
export function parseCruiseMapperHtml(html, todayStr, endStr) {
  const arrivals = [];
  const rowRegex = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let m;
  while ((m = rowRegex.exec(html)) !== null) {
    const cells = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) =>
      decodeHtmlEntities(c[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
    );
    if (cells.length < 3) continue;

    const dateMatch = cells[0].match(/(\d{1,2})\s+([A-Za-z]+),?\s*(\d{4})/);
    if (!dateMatch) continue;
    const day = Number(dateMatch[1]);
    const month = MONTH_NAME_MAP[dateMatch[2].toLowerCase()];
    const year = Number(dateMatch[3]);
    if (!month || !day || !year) continue;

    const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (dateStr < todayStr || dateStr > endStr) continue;

    const shipName = cells[1].trim();
    if (!shipName) continue;

    const arrMatch = cells[2].match(/(\d{1,2}:\d{2})/);
    const arrivalTime = arrMatch ? arrMatch[1].padStart(5, '0') : '07:30';
    const arrivalEstimated = !arrMatch;

    arrivals.push({
      date: dateStr,
      shipName,
      arrivalTime,
      arrivalEstimated,
    });
  }
  return arrivals;
}

/**
 * Fetches upcoming San Diego cruise ship arrivals (disembarkation pickup rushes)
 * from CruiseMapper's San Diego port schedule (B Street Cruise Ship Terminal).
 */
async function fetchSanDiegoCruiseShips(venueConfig, todayStr, endStr) {
  const terminal = venueConfig.venues.find((v) => v.id === 'b-street-cruise-terminal');
  if (!terminal) return { source: 'sd-cruise-ships', ok: false, skipped: true, events: [] };

  const months = new Set([todayStr.slice(0, 7), endStr.slice(0, 7)]);
  const collected = [];
  const seenKeys = new Set();
  let anyOk = false;

  try {
    for (const ym of months) {
      const url = `https://www.cruisemapper.com/ports/san-diego-cruise-port-89?month=${ym}`;
      const res = await fetch(url, {
        headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' },
      });
      if (!res.ok) continue;
      anyOk = true;
      const html = await res.text();
      const rows = parseCruiseMapperHtml(html, todayStr, endStr);

      for (const row of rows) {
        const key = `${row.date}|${normalizeText(row.shipName)}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const endTime = addHoursToTime(row.arrivalTime, 2.5) || '10:00';
        const passengers = estimateCruiseShipPassengers(row.shipName);
        const slug = normalizeText(row.shipName).replace(/\s+/g, '-').slice(0, 40);

        collected.push({
          id: `cruise-ship-${row.date}-${slug}`,
          source: 'sd-cruise-ships',
          name: `${row.shipName} (Cruise Arrival)`,
          category: 'Cruise Ship Arrival',
          date: row.date,
          startTime: row.arrivalTime,
          startTimeEstimated: row.arrivalEstimated,
          endTime,
          endTimeEstimated: true,
          venueId: terminal.id,
          venueName: terminal.name,
          venueAddress: terminal.address,
          area: terminal.area,
          lat: terminal.lat,
          lng: terminal.lng,
          estimatedAttendees: passengers,
          attendanceSource: 'ship-capacity',
          tier: passengers >= 3000 ? 'major' : 'hotspot',
          status: 'active',
          cancelReason: null,
          url: 'https://www.cruisemapper.com/ports/san-diego-cruise-port-89',
        });
      }
    }

    console.log(`[SD Cruise Ships] Found ${collected.length} cruise ship arrival(s) in window.`);
    return { source: 'sd-cruise-ships', ok: anyOk, skipped: false, events: collected };
  } catch (err) {
    console.warn(`[SD Cruise Ships] Warning: ${err.message}`);
    return { source: 'sd-cruise-ships', ok: false, skipped: false, error: err.message, events: [] };
  }
}

const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

/**
 * Parses a City Cruises HTML schedule snippet for a specific YYYY-MM-DD date,
 * returning { startTime, endTime } in 24h HH:MM format.
 */
export function parseCityCruisesScheduleForDate(scheduleHtml = '', dateStr = '') {
  const clean = decodeHtmlEntities(
    String(scheduleHtml || '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t]+/g, ' ')
    .trim();

  if (!clean) return null;

  const cruiseRx =
    /cruis(?:e|ing)?\s*:\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm))\s*[-–—]\s*(\d{1,2}(?::\d{2})?\s*(?:am|pm))/gi;
  const matches = [];
  let m;
  let lastEnd = 0;
  while ((m = cruiseRx.exec(clean)) !== null) {
    const prefix = clean.slice(lastEnd, m.index).toLowerCase();
    lastEnd = m.index + m[0].length;
    const startTime = parse12HourTime(m[1]);
    const endTime = parse12HourTime(m[2]);
    if (startTime && endTime) {
      matches.push({ prefix, startTime, endTime });
    }
  }

  if (matches.length === 0) return null;
  if (matches.length === 1 || !dateStr) {
    return { startTime: matches[0].startTime, endTime: matches[0].endTime };
  }

  const [y, mo, d] = dateStr.split('-').map(Number);
  const dow = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0)).getUTCDay();
  const dayName = WEEKDAY_NAMES[dow];

  for (const item of matches) {
    if (item.prefix.includes(dayName)) {
      return { startTime: item.startTime, endTime: item.endTime };
    }
  }
  return { startTime: matches[0].startTime, endTime: matches[0].endTime };
}

/**
 * Fetches Downtown San Diego dinner & cocktail cruises (return times for Lyft pickups):
 * 1. Live City Cruises San Diego schedules from cityexperiences.com (Pier 1, 1800 N Harbor Dr)
 * 2. Recurring Flagship Cruises & Events weekend Harbor Dinner Cruises (990 N Harbor Dr)
 */
async function fetchSanDiegoDinnerCruises(venueConfig, todayStr, endStr) {
  const cityCruisesVenue = venueConfig.venues.find((v) => v.id === 'city-cruises-pier-1');
  const flagshipVenue = venueConfig.venues.find((v) => v.id === 'flagship-cruises');
  const collected = [];
  const seenKeys = new Set();
  let ok = false;

  // 1. Live City Cruises San Diego (Hornblower Pier 1)
  if (cityCruisesVenue) {
    try {
      const res = await fetch(
        'https://www.cityexperiences.com/san-diego/city-cruises/premier-dinner-cruise/',
        {
          headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,*/*' },
        }
      );
      if (res.ok) {
        ok = true;
        const html = await res.text();
        const mobifyMatch = html.match(/<script[^>]*id="mobify-data"[^>]*>([\s\S]*?)<\/script>/i);
        if (mobifyMatch) {
          const data = JSON.parse(mobifyMatch[1]);
          const seenProducts = new Set();
          const walk = (obj) => {
            if (!obj || typeof obj !== 'object') return;
            if (Array.isArray(obj)) {
              obj.forEach(walk);
              return;
            }
            const rp = obj.representedProduct || obj;
            const rawName = obj.productName || rp.name || '';
            if (rawName && Array.isArray(rp.c_availableDates) && rp.c_availableDates.length > 0) {
              const name = decodeHtmlEntities(rawName).trim();
              const themes = Array.isArray(rp.c_categoryTheme) ? rp.c_categoryTheme.join(' ') : '';
              const isEveningDining =
                /\b(dinner|cocktail|celebration)\b/i.test(`${name} ${themes}`) &&
                !/\b(brunch|lunch)\b/i.test(name);

              if (isEveningDining && !seenProducts.has(name)) {
                seenProducts.add(name);
                const schedHtml = rp.c_schedule || rp.schedule || '';
                for (const rawDate of rp.c_availableDates) {
                  if (!/^\d{8}$/.test(rawDate)) continue;
                  const dateStr = `${rawDate.slice(0, 4)}-${rawDate.slice(4, 6)}-${rawDate.slice(6, 8)}`;
                  if (dateStr < todayStr || dateStr > endStr) continue;

                  const parsed = parseCityCruisesScheduleForDate(schedHtml, dateStr);
                  const [y, mo, d] = dateStr.split('-').map(Number);
                  const dow = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0)).getUTCDay();
                  const fallbackEnd = dow === 5 || dow === 6 ? '22:00' : '21:30';
                  const startTime = parsed?.startTime || '19:00';
                  const endTime = parsed?.endTime || fallbackEnd;

                  const dedupKey = `${dateStr}|city-cruises|${normalizeText(name)}`;
                  if (seenKeys.has(dedupKey)) continue;
                  seenKeys.add(dedupKey);

                  const slug = normalizeText(name).replace(/\s+/g, '-').slice(0, 40);
                  collected.push({
                    id: `dinner-cruise-cc-${dateStr}-${slug}`,
                    source: 'sd-dinner-cruises',
                    name: `City Cruises: ${name}`,
                    category: 'Dinner Cruise',
                    date: dateStr,
                    startTime,
                    startTimeEstimated: !parsed,
                    endTime,
                    endTimeEstimated: !parsed,
                    venueId: cityCruisesVenue.id,
                    venueName: cityCruisesVenue.name,
                    venueAddress: cityCruisesVenue.address,
                    area: cityCruisesVenue.area,
                    lat: cityCruisesVenue.lat,
                    lng: cityCruisesVenue.lng,
                    estimatedAttendees: cityCruisesVenue.capacity,
                    attendanceSource: 'venue-capacity',
                    tier: 'hotspot',
                    servesAlcohol: true,
                    status: 'active',
                    cancelReason: null,
                    url: 'https://www.cityexperiences.com/san-diego/city-cruises/premier-dinner-cruise/',
                  });
                }
              }
            }
            for (const v of Object.values(obj)) walk(v);
          };
          walk(data);
        }
      }
    } catch (err) {
      console.warn(`[SD Dinner Cruises] City Cruises warning: ${err.message}`);
    }
  }

  // 2. Flagship Cruises & Events — recurring Fri/Sat/Sun Harbor Dinner Cruise (990 N Harbor Dr)
  if (flagshipVenue) {
    ok = true;
    for (let offset = 0; offset < WINDOW_DAYS; offset++) {
      const dateStr = addDays(todayStr, offset);
      if (dateStr > endStr) break;
      const [y, mo, d] = dateStr.split('-').map(Number);
      const dow = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0)).getUTCDay(); // 0=Sun, 5=Fri, 6=Sat
      if (dow !== 0 && dow !== 5 && dow !== 6) continue;

      const isSunday = dow === 0;
      const name = isSunday
        ? 'Flagship Sunday Prime Rib Dinner Cruise'
        : 'Flagship San Diego Harbor Dinner Cruise';
      const startTime = isSunday ? '18:30' : '19:30';
      const endTime = isSunday ? '21:00' : '22:00';

      collected.push({
        id: `dinner-cruise-flagship-${dateStr}`,
        source: 'sd-dinner-cruises',
        name,
        category: 'Dinner Cruise',
        date: dateStr,
        startTime,
        startTimeEstimated: true,
        endTime,
        endTimeEstimated: true,
        venueId: flagshipVenue.id,
        venueName: flagshipVenue.name,
        venueAddress: flagshipVenue.address,
        area: flagshipVenue.area,
        lat: flagshipVenue.lat,
        lng: flagshipVenue.lng,
        estimatedAttendees: flagshipVenue.capacity,
        attendanceSource: 'venue-capacity',
        tier: 'hotspot',
        servesAlcohol: true,
        status: 'active',
        cancelReason: null,
        url: 'https://www.flagshipsd.com/cruises/san-diego-dinner-cruise',
      });
    }
  }

  console.log(`[SD Dinner Cruises] Found ${collected.length} dinner/cocktail cruise(s) in window.`);
  return { source: 'sd-dinner-cruises', ok, skipped: false, events: collected };
}

/**
 * Reconciles previous snapshot events with freshly fetched events during the 6:00 AM verification.
 * - Detects time changes -> marks status: "updated", keeps previousStartTime / previousEndTime
 * - Detects cancellations -> keeps event in list with status: "cancelled" (never deletes today's cancelled events!)
 * - Deduplicates overlapping events across sources by (date + canonical venueId + fuzzy title),
 *   prioritizing higher-fidelity sources and backfilling missing address/coordinates/URL.
 */
export function reconcileEvents(previousEvents, freshEvents, healthySources, todayStr, endStr, nowIso) {
  const prevById = new Map();
  const prevByKey = new Map();
  const prevByDateVenue = new Map();

  for (const ev of previousEvents || []) {
    if (ev.date < todayStr || ev.date > endStr) continue;
    prevById.set(ev.id, ev);
    const key = `${ev.date}|${ev.venueId}|${normalizeText(ev.name)}`;
    prevByKey.set(key, ev);
    const dvKey = `${ev.date}|${ev.venueId}`;
    if (!prevByDateVenue.has(dvKey)) prevByDateVenue.set(dvKey, []);
    prevByDateVenue.get(dvKey).push(ev);
  }

  // Sort fresh events by source priority so richer sources (SeatGeek/TM/Luma) win duplicates
  const prioritizedFresh = [...(freshEvents || [])].sort(
    (a, b) => (SOURCE_PRIORITY[b.source] || 0) - (SOURCE_PRIORITY[a.source] || 0)
  );

  const merged = new Map();
  const mergedByDateVenue = new Map();
  const seenPrevIds = new Set();
  const summary = { added: 0, updated: 0, cancelled: 0, unchanged: 0 };

  const findFuzzyMatch = (bucketMap, ev) => {
    const bucket = bucketMap.get(`${ev.date}|${ev.venueId}`);
    if (!bucket) return null;
    for (const candidate of bucket) {
      // Never fuzzy-merge two distinct scheduled vessels/cruises from the same schedule source
      if (
        (ev.source === 'sd-cruise-ships' || ev.source === 'sd-dinner-cruises') &&
        candidate.source === ev.source &&
        candidate.id !== ev.id
      ) {
        continue;
      }
      if (areTitlesFuzzyMatch(candidate.name, ev.name)) {
        return candidate;
      }
    }
    return null;
  };

  for (const fresh of prioritizedFresh) {
    if (fresh.date < todayStr || fresh.date > endStr) continue;
    const dedupKey = `${fresh.date}|${fresh.venueId}|${normalizeText(fresh.name)}`;

    // Check exact OR fuzzy duplicate among already-merged fresh events
    const existingDup = merged.get(dedupKey) || findFuzzyMatch(mergedByDateVenue, fresh);
    if (existingDup) {
      // Backfill any missing metadata from the secondary source onto the winning entry
      if (!existingDup.url && fresh.url) existingDup.url = fresh.url;
      if (!existingDup.lat && fresh.lat != null) {
        existingDup.lat = fresh.lat;
        existingDup.lng = fresh.lng;
      }
      if (existingDup.startTimeEstimated && !fresh.startTimeEstimated) {
        existingDup.startTime = fresh.startTime;
        existingDup.startTimeEstimated = false;
      }
      if (existingDup.endTimeEstimated && !fresh.endTimeEstimated && fresh.endTime) {
        existingDup.endTime = fresh.endTime;
        existingDup.endTimeEstimated = false;
      }
      if (!existingDup.servesAlcohol && fresh.servesAlcohol) {
        existingDup.servesAlcohol = true;
      }
      if (!existingDup._description && fresh._description) {
        existingDup._description = fresh._description;
      }
      continue;
    }

    const prev =
      prevById.get(fresh.id) ||
      prevByKey.get(dedupKey) ||
      findFuzzyMatch(prevByDateVenue, fresh);

    let finalEntry;
    if (prev) {
      seenPrevIds.add(prev.id);
      const timeChanged =
        prev.startTime !== fresh.startTime || prev.endTime !== fresh.endTime;

      if (fresh.status === 'cancelled') {
        summary.cancelled += 1;
        finalEntry = {
          ...fresh,
          status: 'cancelled',
          cancelReason: fresh.cancelReason || 'Cancelled (verified at 6:00 AM check)',
          cancelledAt: prev.cancelledAt || nowIso,
          lastVerifiedAt: nowIso,
        };
      } else if (timeChanged) {
        summary.updated += 1;
        finalEntry = {
          ...fresh,
          status: 'updated',
          previousStartTime: prev.startTime,
          previousEndTime: prev.endTime,
          updatedAt: nowIso,
          lastVerifiedAt: nowIso,
        };
      } else {
        summary.unchanged += 1;
        finalEntry = {
          ...fresh,
          // Preserve earlier "updated" badge for today if time changed earlier today
          status: prev.status === 'updated' && prev.date === todayStr ? 'updated' : fresh.status,
          previousStartTime: prev.previousStartTime || null,
          previousEndTime: prev.previousEndTime || null,
          lastVerifiedAt: nowIso,
        };
      }
    } else {
      summary.added += 1;
      finalEntry = {
        ...fresh,
        lastVerifiedAt: nowIso,
      };
    }

    merged.set(dedupKey, finalEntry);
    const dvKey = `${finalEntry.date}|${finalEntry.venueId}`;
    if (!mergedByDateVenue.has(dvKey)) mergedByDateVenue.set(dvKey, []);
    mergedByDateVenue.get(dvKey).push(finalEntry);
  }

  // Check previously scheduled events that disappeared from a healthy source
  for (const prev of previousEvents || []) {
    if (prev.date < todayStr || prev.date > endStr) continue;
    if (seenPrevIds.has(prev.id)) continue;

    const dedupKey = `${prev.date}|${prev.venueId}|${normalizeText(prev.name)}`;
    if (merged.has(dedupKey) || findFuzzyMatch(mergedByDateVenue, prev)) continue;

    // If the event's source succeeded today and the event is gone, mark it cancelled instead of deleting it!
    if (healthySources.has(prev.source)) {
      summary.cancelled += 1;
      const cancelledEntry = {
        ...prev,
        status: 'cancelled',
        cancelReason: prev.cancelReason || 'Removed from schedule at 6:00 AM verification',
        cancelledAt: prev.cancelledAt || nowIso,
        lastVerifiedAt: nowIso,
      };
      merged.set(dedupKey, cancelledEntry);
    } else {
      // Source was temporarily unreachable or skipped — retain previous cached event safely
      summary.unchanged += 1;
      merged.set(dedupKey, {
        ...prev,
        lastVerifiedAt: prev.lastVerifiedAt || nowIso,
      });
    }
  }

  const sorted = Array.from(merged.values()).sort((a, b) => {
    const dtA = `${a.date}T${a.startTime || '23:59'}`;
    const dtB = `${b.date}T${b.startTime || '23:59'}`;
    return dtA.localeCompare(dtB);
  });

  clampBackToBackEstimatedEndTimes(sorted);

  return { events: sorted, summary };
}

/**
 * Geocodes remaining events missing lat/lng (e.g., uncataloged KPBS / Google Events hotspots)
 * using OpenStreetMap Nominatim with a persistent local cache (data/geocode-cache.json).
 */
export async function geocodeMissingCoordinates(events, venueConfig) {
  const { bounds } = venueConfig.region;
  let cache = {};
  try {
    cache = JSON.parse(await fs.readFile(GEOCODE_CACHE_PATH, 'utf8'));
  } catch {
    cache = {};
  }

  let cacheDirty = false;
  let lookupsThisRun = 0;
  let filled = 0;

  // Build unique query list for events missing coordinates
  const missingEvents = (events || []).filter(
    (ev) => typeof ev.lat !== 'number' || typeof ev.lng !== 'number'
  );
  if (missingEvents.length === 0) return;

  for (const ev of missingEvents) {
    // First re-check curated venues in case address or venueName now matches
    const matched = matchVenue(ev.venueName, venueConfig);
    if (matched && typeof matched.lat === 'number' && typeof matched.lng === 'number') {
      ev.venueId = matched.id;
      ev.venueName = matched.name;
      ev.venueAddress = matched.address;
      ev.area = matched.area;
      ev.lat = matched.lat;
      ev.lng = matched.lng;
      filled += 1;
      continue;
    }

    const rawAddr = String(ev.venueAddress || '').replace(/\s+/g, ' ').trim();
    const rawName = String(ev.venueName || '').replace(/\s+/g, ' ').trim();
    const queryText = rawAddr && /\d/.test(rawAddr) ? rawAddr : `${rawName}, San Diego, CA`;
    const cacheKey = normalizeText(queryText);
    if (!cacheKey) continue;

    if (Object.prototype.hasOwnProperty.call(cache, cacheKey)) {
      const hit = cache[cacheKey];
      if (hit && typeof hit.lat === 'number' && typeof hit.lng === 'number') {
        ev.lat = hit.lat;
        ev.lng = hit.lng;
        filled += 1;
      }
      continue;
    }

    if (lookupsThisRun >= MAX_GEOCODE_PER_RUN) continue;

    // Respect Nominatim 1 req/sec policy
    if (lookupsThisRun > 0) {
      await new Promise((r) => setTimeout(r, 1100));
    }
    lookupsThisRun += 1;

    try {
      const url = new URL('https://nominatim.openstreetmap.org/search');
      url.searchParams.set('q', queryText);
      url.searchParams.set('format', 'json');
      url.searchParams.set('limit', '1');
      url.searchParams.set('countrycodes', 'us');
      url.searchParams.set('viewbox', '-117.55,33.35,-116.50,32.50');

      const res = await fetch(url, {
        headers: {
          'User-Agent': 'SDLyftEventRadar/1.0 (personal San Diego event schedule)',
          Accept: 'application/json',
        },
      });
      if (!res.ok) {
        console.warn(`[Geocode] HTTP ${res.status} for "${queryText}"`);
        continue;
      }
      const data = await res.json();
      const top = Array.isArray(data) ? data[0] : null;
      const lat = top?.lat != null ? Number(top.lat) : null;
      const lng = top?.lon != null ? Number(top.lon) : null;

      if (lat != null && lng != null && !Number.isNaN(lat) && !Number.isNaN(lng)) {
        // Keep San Diego County coordinates (slightly wider than core Lyft zone so valid edge events still show distance)
        const inSdCounty = lat >= 32.50 && lat <= 33.45 && lng >= -117.60 && lng <= -116.35;
        if (inSdCounty) {
          const rounded = { lat: Number(lat.toFixed(4)), lng: Number(lng.toFixed(4)) };
          cache[cacheKey] = rounded;
          ev.lat = rounded.lat;
          ev.lng = rounded.lng;
          filled += 1;
        } else {
          cache[cacheKey] = null;
        }
      } else {
        cache[cacheKey] = null;
      }
      cacheDirty = true;
    } catch (err) {
      console.warn(`[Geocode] Error for "${queryText}": ${err.message}`);
    }
  }

  if (cacheDirty) {
    await fs.writeFile(GEOCODE_CACHE_PATH, JSON.stringify(cache, null, 2) + '\n', 'utf8');
  }
  if (filled > 0 || lookupsThisRun > 0) {
    console.log(`[Geocode] Filled coordinates for ${filled} event(s) (${lookupsThisRun} new Nominatim lookup(s)).`);
  }
  return bounds;
}

/**
 * Generates realistic demo events across the next 7 days (including major >3k venues,
 * smaller Lyft hotspots, a cancelled event, and a time-changed event) so the UI can
 * be previewed and verified immediately before adding a Ticketmaster API key.
 */
function buildDemoEvents(venueConfig, todayStr, nowIso) {
  const byId = Object.fromEntries(venueConfig.venues.map((v) => [v.id, v]));
  const make = (id, dayOffset, startTime, endTime, venueId, name, category, overrides = {}) => {
    const v = byId[venueId];
    return {
      id,
      source: 'demo',
      name,
      category,
      date: addDays(todayStr, dayOffset),
      startTime,
      startTimeEstimated: false,
      endTime,
      endTimeEstimated: overrides.endTimeEstimated ?? false,
      venueId: v.id,
      venueName: v.name,
      venueAddress: v.address,
      area: v.area,
      lat: v.lat,
      lng: v.lng,
      estimatedAttendees: overrides.estimatedAttendees ?? v.capacity,
      attendanceSource: overrides.attendanceSource ?? 'venue-capacity',
      tier: v.tier,
      status: overrides.status ?? 'active',
      cancelReason: overrides.cancelReason ?? null,
      previousStartTime: overrides.previousStartTime ?? null,
      previousEndTime: overrides.previousEndTime ?? null,
      lastVerifiedAt: nowIso,
      url: null,
    };
  };

  return [
    // Today — Major (> 3k)
    make('demo-1', 0, '09:00', '17:30', 'sd-convention-center', 'Pacific Coast Biotech & AI Summit', 'Professional & Convention', {
      estimatedAttendees: 18500,
      attendanceSource: 'published',
    }),
    make('demo-2', 0, '18:40', '21:45', 'petco-park', 'San Diego Padres vs. Los Angeles Dodgers', 'Sports • Baseball', {
      estimatedAttendees: 42445,
      endTimeEstimated: true,
    }),
    make('demo-3', 0, '19:30', '22:30', 'rady-shell', 'San Diego Symphony: Film Scores Live', 'Concerts & Entertainment', {
      estimatedAttendees: 9500,
      status: 'updated',
      previousStartTime: '19:00',
      previousEndTime: '22:00',
      endTimeEstimated: true,
    }),
    make('demo-4', 0, '20:00', '22:30', 'pechanga-arena', 'San Diego Gulls Hockey — Cancelled Demo', 'Sports • Hockey', {
      estimatedAttendees: 11200,
      status: 'cancelled',
      cancelReason: 'Cancelled by organizer (6:00 AM verification)',
    }),
    // Today — Smaller Lyft Hotspots (< 3k)
    make('demo-5', 0, '20:00', '23:00', 'house-of-blues', 'Indie Rock Showcase Night', 'Concerts & Nightlife', {
      endTimeEstimated: true,
    }),
    make('demo-6', 0, '19:30', '22:15', 'observatory-north-park', 'Khruangbin — North Park Live', 'Concerts', {
      endTimeEstimated: true,
    }),
    make('demo-7', 0, '19:00', '21:30', 'humphreys', 'Evening Jazz by the Bay', 'Concerts & Comedy', {
      endTimeEstimated: true,
    }),
    // Tomorrow (Day +1)
    make('demo-8', 1, '10:00', '18:00', 'del-mar-fairgrounds', 'Del Mar Fall Home & Auto Expo', 'Fair / Expo / Racing', {
      estimatedAttendees: 16000,
    }),
    make('demo-9', 1, '19:00', '22:00', 'frontwave-arena', 'San Diego Clippers Basketball', 'Sports • Basketball', {
      estimatedAttendees: 7500,
      endTimeEstimated: true,
    }),
    make('demo-10', 1, '20:00', '23:00', 'the-sound-del-mar', 'Del Mar Coastal Sessions', 'Concerts', {
      endTimeEstimated: true,
    }),
    // Day +2
    make('demo-11', 2, '17:00', '20:30', 'snapdragon-stadium', 'San Diego FC vs. LAFC', 'Sports • Soccer', {
      estimatedAttendees: 32500,
      endTimeEstimated: true,
    }),
    make('demo-12', 2, '19:30', '22:00', 'civic-theatre', 'Broadway San Diego: Hamilton', 'Theater & Comedy', {
      estimatedAttendees: 3000,
    }),
    // Day +3
    make('demo-13', 3, '19:00', '22:00', 'viejas-arena', 'SDSU Aztecs Men\'s Basketball', 'Sports • Basketball', {
      estimatedAttendees: 12414,
      endTimeEstimated: true,
    }),
    make('demo-14', 3, '20:30', '23:30', 'belly-up', 'Solana Beach Reggae Night', 'Concerts', {
      endTimeEstimated: true,
    }),
    // Day +4
    make('demo-15', 4, '18:00', '22:00', 'cal-coast-open-air', 'Stand-Up Comedy Arena Tour', 'Concerts & Comedy', {
      estimatedAttendees: 4600,
      endTimeEstimated: true,
    }),
    // Day +5
    make('demo-16', 5, '12:00', '22:00', 'waterfront-park', 'San Diego Bayfront Music Festival', 'Festivals & Entertainment', {
      estimatedAttendees: 15000,
    }),
    // Day +6
    make('demo-17', 6, '13:10', '16:15', 'petco-park', 'San Diego Padres Sunday Matinee', 'Sports • Baseball', {
      estimatedAttendees: 40000,
      endTimeEstimated: true,
    }),
  ];
}

async function main() {
  const isDemo = process.argv.includes('--demo');
  const venueConfig = JSON.parse(await fs.readFile(VENUES_PATH, 'utf8'));

  const now = new Date();
  const nowIso = now.toISOString();
  const todayStr = getPacificDateStr(now);
  const endStr = addDays(todayStr, WINDOW_DAYS - 1);

  let previousSnapshot = { events: [] };
  try {
    previousSnapshot = JSON.parse(await fs.readFile(DATA_EVENTS_PATH, 'utf8'));
  } catch {
    // First run
  }

  let output;

  if (isDemo) {
    const demoEvents = enrichEventsMetadata(buildDemoEvents(venueConfig, todayStr, nowIso), venueConfig);
    output = {
      schemaVersion: 1,
      isDemo: true,
      generatedAt: nowIso,
      verifiedDate: todayStr,
      windowStart: todayStr,
      windowEnd: endStr,
      timezone: TIMEZONE,
      region: venueConfig.region.name,
      verificationSummary: {
        added: demoEvents.length,
        updated: 1,
        cancelled: 1,
        unchanged: 0,
      },
      sources: [
        { source: 'demo', ok: true, count: demoEvents.length },
      ],
      events: demoEvents,
    };
    console.log(`[Demo] Generated ${demoEvents.length} sample San Diego events (${todayStr} -> ${endStr}).`);
  } else {
    console.log(`[Fetch] Running San Diego 7-day event check (${todayStr} -> ${endStr})...`);
    const results = await Promise.all([
      fetchSeatGeekEvents(venueConfig, todayStr, endStr),
      fetchTicketmasterEvents(venueConfig, todayStr, endStr),
      fetchSerpApiGoogleEvents(venueConfig, todayStr, endStr),
      fetchLumaEvents(venueConfig, todayStr, endStr),
      fetchSanDiegoReaderEvents(venueConfig, todayStr, endStr),
      fetchKpbsEvents(venueConfig, todayStr, endStr),
      fetchMusicBoxEvents(venueConfig, todayStr, endStr),
      fetchConventionCenterEvents(venueConfig, todayStr, endStr),
      fetchDelMarEvents(venueConfig, todayStr, endStr),
      fetchWpTribeEvents(venueConfig, todayStr, endStr),
      fetchRecurringStreetFairs(todayStr, endStr),
      fetchSanDiegoCruiseShips(venueConfig, todayStr, endStr),
      fetchSanDiegoDinnerCruises(venueConfig, todayStr, endStr),
    ]);

    const healthySources = new Set(
      results.filter((r) => r.ok && !r.skipped).map((r) => r.source)
    );
    const freshEvents = results.flatMap((r) => r.events);
    enrichEventsMetadata(freshEvents, venueConfig);

    // If previous snapshot was demo data, do not carry demo events into live data
    const prevEvents = previousSnapshot.isDemo ? [] : previousSnapshot.events || [];
    const { events, summary } = reconcileEvents(
      prevEvents,
      freshEvents,
      healthySources,
      todayStr,
      endStr,
      nowIso
    );

    await geocodeMissingCoordinates(events, venueConfig);
    enrichEventsMetadata(events, venueConfig);

    output = {
      schemaVersion: 1,
      isDemo: false,
      generatedAt: nowIso,
      verifiedDate: todayStr,
      windowStart: todayStr,
      windowEnd: endStr,
      timezone: TIMEZONE,
      region: venueConfig.region.name,
      verificationSummary: summary,
      sources: results.map((r) => ({
        source: r.source,
        ok: r.ok,
        skipped: Boolean(r.skipped),
        count: r.events.length,
        error: r.error || null,
      })),
      events,
    };

    console.log(
      `[Verify] Complete: ${events.length} total events ` +
        `(+${summary.added} new, ${summary.updated} updated, ${summary.cancelled} cancelled, ${summary.unchanged} unchanged).`
    );
  }

  await fs.mkdir(path.dirname(DATA_EVENTS_PATH), { recursive: true });
  await fs.mkdir(path.dirname(PUBLIC_EVENTS_PATH), { recursive: true });
  const serialized = JSON.stringify(output, null, 2) + '\n';
  await fs.writeFile(DATA_EVENTS_PATH, serialized, 'utf8');
  await fs.writeFile(PUBLIC_EVENTS_PATH, serialized, 'utf8');
  console.log(`[Write] Saved snapshot to data/events.json and public/data/events.json`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[Fatal]', err);
    process.exit(1);
  });
}
