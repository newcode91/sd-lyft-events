import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const VENUES_PATH = path.join(ROOT_DIR, 'data', 'venues.json');
const STREET_FAIRS_PATH = path.join(ROOT_DIR, 'data', 'street-fairs.json');
const DATA_EVENTS_PATH = path.join(ROOT_DIR, 'data', 'events.json');
const PUBLIC_EVENTS_PATH = path.join(ROOT_DIR, 'public', 'data', 'events.json');

const TIMEZONE = 'America/Los_Angeles';
const WINDOW_DAYS = 7;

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

/**
 * Adds hours to an HH:MM string (24-hour), clamping/wrapping cleanly.
 */
function addHoursToTime(hhmm, hoursToAdd) {
  if (!hhmm || !/^\d{2}:\d{2}/.test(hhmm)) return null;
  const [h, m] = hhmm.split(':').map(Number);
  const totalMinutes = (h * 60 + m + Math.round(hoursToAdd * 60)) % (24 * 60);
  const nh = Math.floor(totalMinutes / 60);
  const nm = totalMinutes % 60;
  return `${String(nh).padStart(2, '0')}:${String(nm).padStart(2, '0')}`;
}

/**
 * Estimates event duration in hours when the source does not publish an end time.
 */
function estimateDurationHours(category = '') {
  const c = category.toLowerCase();
  if (c.includes('convention') || c.includes('conference') || c.includes('expo') || c.includes('fair')) return 8;
  if (c.includes('festival')) return 6;
  if (c.includes('baseball') || c.includes('mlb') || c.includes('football') || c.includes('sports')) return 3;
  if (c.includes('comedy') || c.includes('theatre') || c.includes('theater')) return 2.5;
  return 3;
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

function normalizeText(str = '') {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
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

        const matchedVenue = matchVenue(sgVenueName, venueConfig);
        if (!matchedVenue) continue;

        const checkLat = lat ?? matchedVenue.lat;
        const checkLng = lng ?? matchedVenue.lng;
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
          : matchedVenue.category;

        const endTime = addHoursToTime(startTime, estimateDurationHours(category));
        const endTimeEstimated = true;

        const statusRaw = String(ev?.status || 'normal').toLowerCase();
        const isCancelled = statusRaw === 'cancelled' || statusRaw === 'canceled';
        const isPostponed = statusRaw === 'postponed';

        const sgCapacity = Number(sgVenue.capacity) || 0;
        const estimatedAttendees = sgCapacity >= 500 ? sgCapacity : matchedVenue.capacity;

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
          venueId: matchedVenue.id,
          venueName: matchedVenue.name,
          venueAddress: matchedVenue.address || `${sgVenue.address || ''}, ${sgVenue.extended_address || ''}`.replace(/^,\s*/, ''),
          area: matchedVenue.area,
          lat: matchedVenue.lat,
          lng: matchedVenue.lng,
          estimatedAttendees,
          attendanceSource: 'venue-capacity',
          tier: estimatedAttendees >= 3000 ? 'major' : matchedVenue.tier,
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

        const matchedVenue = matchVenue(tmVenueName, venueConfig);
        if (!matchedVenue) {
          // Only include unmatched venues if they're in bounds AND explicitly large (skip small bars/clubs)
          continue;
        }

        const checkLat = lat ?? matchedVenue.lat;
        const checkLng = lng ?? matchedVenue.lng;
        if (!isWithinBounds(checkLat, checkLng, bounds)) continue;

        const localDate = ev?.dates?.start?.localDate;
        if (!localDate || localDate < todayStr || localDate > endStr) continue;

        const rawStartTime = ev?.dates?.start?.localTime; // HH:MM:SS
        const startTime = rawStartTime ? rawStartTime.slice(0, 5) : '19:00';
        const startTimeEstimated = !rawStartTime;

        const segment = ev?.classifications?.[0]?.segment?.name || '';
        const genre = ev?.classifications?.[0]?.genre?.name || '';
        const category = [segment, genre].filter(Boolean).join(' • ') || matchedVenue.category;

        const rawEndTime = ev?.dates?.end?.localTime;
        const endTime = rawEndTime
          ? rawEndTime.slice(0, 5)
          : addHoursToTime(startTime, estimateDurationHours(category));
        const endTimeEstimated = !rawEndTime;

        const statusCode = (ev?.dates?.status?.code || 'onsale').toLowerCase();
        const isCancelled = statusCode === 'cancelled' || statusCode === 'canceled';
        const isPostponed = statusCode === 'postponed';

        const addressParts = [
          tmVenue?.address?.line1,
          tmVenue?.city?.name,
          tmVenue?.state?.stateCode,
          tmVenue?.postalCode,
        ].filter(Boolean);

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
          venueId: matchedVenue.id,
          venueName: matchedVenue.name,
          venueAddress: matchedVenue.address || addressParts.join(', '),
          area: matchedVenue.area,
          lat: matchedVenue.lat,
          lng: matchedVenue.lng,
          estimatedAttendees: matchedVenue.capacity,
          attendanceSource: 'venue-capacity',
          tier: matchedVenue.tier,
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

/**
 * Extracts JSON-LD Event objects from any HTML page.
 */
function extractJsonLdEvents(html) {
  const results = [];
  const regex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  while ((match = regex.exec(html)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      const items = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.['@graph'])
          ? parsed['@graph']
          : [parsed];
      for (const item of items) {
        if (item && (item['@type'] === 'Event' || (Array.isArray(item['@type']) && item['@type'].includes('Event')))) {
          results.push(item);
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
 * Reconciles previous snapshot events with freshly fetched events during the 6:00 AM verification.
 * - Detects time changes -> marks status: "updated", keeps previousStartTime / previousEndTime
 * - Detects cancellations -> keeps event in list with status: "cancelled" (never deletes today's cancelled events!)
 * - Deduplicates overlapping events across sources
 */
export function reconcileEvents(previousEvents, freshEvents, healthySources, todayStr, endStr, nowIso) {
  const prevById = new Map();
  const prevByKey = new Map();

  for (const ev of previousEvents || []) {
    if (ev.date < todayStr || ev.date > endStr) continue;
    prevById.set(ev.id, ev);
    const key = `${ev.date}|${ev.venueId}|${normalizeText(ev.name)}`;
    prevByKey.set(key, ev);
  }

  const merged = new Map();
  const seenPrevIds = new Set();
  const summary = { added: 0, updated: 0, cancelled: 0, unchanged: 0 };

  for (const fresh of freshEvents) {
    if (fresh.date < todayStr || fresh.date > endStr) continue;
    const dedupKey = `${fresh.date}|${fresh.venueId}|${normalizeText(fresh.name)}`;
    if (merged.has(dedupKey)) continue;

    const prev = prevById.get(fresh.id) || prevByKey.get(dedupKey);
    if (prev) {
      seenPrevIds.add(prev.id);
      const timeChanged =
        prev.startTime !== fresh.startTime || prev.endTime !== fresh.endTime;

      if (fresh.status === 'cancelled') {
        summary.cancelled += 1;
        merged.set(dedupKey, {
          ...fresh,
          status: 'cancelled',
          cancelReason: fresh.cancelReason || 'Cancelled (verified at 6:00 AM check)',
          cancelledAt: prev.cancelledAt || nowIso,
          lastVerifiedAt: nowIso,
        });
      } else if (timeChanged) {
        summary.updated += 1;
        merged.set(dedupKey, {
          ...fresh,
          status: 'updated',
          previousStartTime: prev.startTime,
          previousEndTime: prev.endTime,
          updatedAt: nowIso,
          lastVerifiedAt: nowIso,
        });
      } else {
        summary.unchanged += 1;
        merged.set(dedupKey, {
          ...fresh,
          // Preserve earlier "updated" badge for today if time changed earlier today
          status: prev.status === 'updated' && prev.date === todayStr ? 'updated' : fresh.status,
          previousStartTime: prev.previousStartTime || null,
          previousEndTime: prev.previousEndTime || null,
          lastVerifiedAt: nowIso,
        });
      }
    } else {
      summary.added += 1;
      merged.set(dedupKey, {
        ...fresh,
        lastVerifiedAt: nowIso,
      });
    }
  }

  // Check previously scheduled events that disappeared from a healthy source
  for (const prev of previousEvents || []) {
    if (prev.date < todayStr || prev.date > endStr) continue;
    if (seenPrevIds.has(prev.id)) continue;

    const dedupKey = `${prev.date}|${prev.venueId}|${normalizeText(prev.name)}`;
    if (merged.has(dedupKey)) continue;

    // If the event's source succeeded today and the event is gone, mark it cancelled instead of deleting it!
    if (healthySources.has(prev.source)) {
      summary.cancelled += 1;
      merged.set(dedupKey, {
        ...prev,
        status: 'cancelled',
        cancelReason: prev.cancelReason || 'Removed from schedule at 6:00 AM verification',
        cancelledAt: prev.cancelledAt || nowIso,
        lastVerifiedAt: nowIso,
      });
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

  return { events: sorted, summary };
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
    const demoEvents = buildDemoEvents(venueConfig, todayStr, nowIso);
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
      fetchConventionCenterEvents(venueConfig, todayStr, endStr),
      fetchDelMarEvents(venueConfig, todayStr, endStr),
      fetchRecurringStreetFairs(todayStr, endStr),
    ]);

    const healthySources = new Set(
      results.filter((r) => r.ok && !r.skipped).map((r) => r.source)
    );
    const freshEvents = results.flatMap((r) => r.events);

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
