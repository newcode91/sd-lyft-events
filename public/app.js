const CACHE_KEY = 'sd_lyft_events_cache_v2';
const PREF_HOTSPOTS_KEY = 'sd_lyft_show_hotspots_v2';
const PREF_THEME_KEY = 'sd_lyft_theme_v1';
const PREF_DISTANCE_KEY = 'sd_lyft_show_distance_v1';
const BOOKMARKS_KEY = 'sd_lyft_bookmarks_v1';
const UNBOOKMARKED_KEY = 'sd_lyft_unbookmarked_v1';
const TIMEZONE = 'America/Los_Angeles';
const MAJOR_THRESHOLD = 3000;
const DAILY_VERIFY_HOUR = 6; // 6:00 AM Pacific Time
const ROAD_DISTANCE_FACTOR = 1.25;
const LOCATION_REFRESH_MS = 120_000; // 2 min while app is open & visible
const LOCATION_MAX_AGE_MS = 60_000;  // Reuse cached OS fix up to 60s old
const LOCATION_TIMEOUT_MS = 10_000;
const LOCATION_MIN_MOVE_MI = 0.15;   // Skip re-render if driver hasn't moved

const state = {
  snapshot: null,
  showHotspots: true,
  savedOnly: false,
  bookmarks: {}, // { [eventId]: 'YYYY-MM-DD' } for non-alcohol events bookmarked by user
  unbookmarked: {}, // { [eventId]: 'YYYY-MM-DD' } for default-bookmarked alcohol events removed by user
  servedFromCache: false,
  theme: 'dark',
  distanceEnabled: false,
  userLocation: null, // { lat, lng, updatedAt }
  locationStatus: 'off', // 'off' | 'loading' | 'ready' | 'denied' | 'unavailable' | 'error'
};

const els = {
  root: document.getElementById('events-root'),
  cacheBadge: document.getElementById('cache-badge'),
  locationBadge: document.getElementById('location-badge'),
  verifiedText: document.getElementById('verified-text'),
  demoBanner: document.getElementById('demo-banner'),
  toggleHotspots: document.getElementById('toggle-hotspots'),
  hotspotCount: document.getElementById('hotspot-count'),
  btnSavedFilter: document.getElementById('btn-saved-filter'),
  savedCount: document.getElementById('saved-count'),
  btnLocation: document.getElementById('btn-location'),
  btnSync: document.getElementById('btn-sync'),
  btnTheme: document.getElementById('btn-theme'),
  themeIcon: document.getElementById('theme-icon'),
};

/**
 * Returns San Diego (America/Los_Angeles) date & time components using Temporal.ZonedDateTime
 * when natively supported (Chrome 144+), falling back cleanly to Intl.DateTimeFormat for offline safety.
 */
function getPacificNowParts(now = new Date()) {
  if (typeof globalThis.Temporal !== 'undefined' && Temporal.Now?.zonedDateTimeISO) {
    const zdt = Temporal.Now.zonedDateTimeISO(TIMEZONE);
    return {
      dateStr: zdt.toPlainDate().toString(),
      hour: zdt.hour,
      minute: zdt.minute,
      epochMs: zdt.epochMilliseconds,
    };
  }

  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute: Number(map.minute),
    epochMs: now.getTime(),
  };
}

/**
 * Converts a San Diego local date ("YYYY-MM-DD") and time ("HH:MM") into epoch milliseconds,
 * using Temporal.ZonedDateTime with compatible DST disambiguation when available.
 */
function pacificLocalToEpochMs(dateStr, hhmm) {
  const safeTime = hhmm && /^\d{2}:\d{2}/.test(hhmm) ? hhmm.slice(0, 5) : '00:00';
  if (typeof globalThis.Temporal !== 'undefined' && Temporal.ZonedDateTime?.from) {
    const zdt = Temporal.ZonedDateTime.from(`${dateStr}T${safeTime}[${TIMEZONE}]`, {
      disambiguation: 'compatible',
    });
    return zdt.epochMilliseconds;
  }

  // Fallback for browsers without Temporal: resolve offset for America/Los_Angeles at that date
  const [y, m, d] = dateStr.split('-').map(Number);
  const [h, min] = safeTime.split(':').map(Number);
  const utcGuess = Date.UTC(y, m - 1, d, h, min, 0);
  const offsetParts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    timeZoneName: 'shortOffset',
  }).formatToParts(new Date(utcGuess));
  const tzName = offsetParts.find((p) => p.type === 'timeZoneName')?.value || 'GMT-8';
  const offsetMatch = tzName.match(/GMT([+-]\d+)(?::(\d+))?/);
  const offsetHours = offsetMatch ? Number(offsetMatch[1]) : -8;
  return utcGuess - offsetHours * 3600 * 1000;
}

function addDaysStr(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0)).toISOString().slice(0, 10);
}

/**
 * Computes the timestamp of the most recent 6:00 AM Pacific Time verification checkpoint.
 */
function getLast6AmPacificEpochMs(now = new Date()) {
  const pt = getPacificNowParts(now);
  const targetDate = pt.hour >= DAILY_VERIFY_HOUR ? pt.dateStr : addDaysStr(pt.dateStr, -1);
  return pacificLocalToEpochMs(targetDate, '06:00');
}

/**
 * Determines whether the locally cached snapshot is still fresh (already verified after
 * the most recent 6:00 AM PT checkpoint), so refreshing the page never re-fetches unnecessarily.
 */
function isCacheFresh(cached) {
  if (!cached || !cached.generatedAt || !Array.isArray(cached.events)) return false;
  const generatedMs = Date.parse(cached.generatedAt);
  if (Number.isNaN(generatedMs)) return false;
  const last6AmMs = getLast6AmPacificEpochMs();
  return generatedMs >= last6AmMs;
}

function readLocalCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeLocalCache(snapshot) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(snapshot));
  } catch (err) {
    console.warn('Could not save events to localStorage:', err);
  }
}

async function fetchSnapshotFromServer() {
  const res = await fetch(`./data/events.json?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function formatTime12h(hhmm) {
  if (!hhmm || !/^\d{2}:\d{2}/.test(hhmm)) return 'TBA';
  const [h, m] = hhmm.split(':').map(Number);
  const period = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

function formatDayHeading(dateStr, todayStr) {
  const tomorrowStr = addDaysStr(todayStr, 1);
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const formatted = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  }).format(dt);

  if (dateStr === todayStr) return { label: 'Today', meta: formatted, isToday: true };
  if (dateStr === tomorrowStr) return { label: 'Tomorrow', meta: formatted, isToday: false };
  return { label: formatted, meta: '', isToday: false };
}

function formatVerifiedTime(isoStr) {
  if (!isoStr) return '';
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime())) return '';
  return new Intl.DateTimeFormat('en-US', {
    timeZone: TIMEZONE,
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(dt);
}

function formatAttendees(count, source) {
  if (!count) return 'Attendance TBA';
  const formatted = Number(count).toLocaleString('en-US');
  const prefix = source === 'published' ? '' : '~';
  return `${prefix}${formatted} attendees`;
}

function getEventTiming(ev, nowMs) {
  const startMs = pacificLocalToEpochMs(ev.date, ev.startTime);
  let endMs = pacificLocalToEpochMs(ev.date, ev.endTime);
  if (endMs <= startMs) {
    // Handles late-night events ending past midnight
    endMs += 24 * 3600 * 1000;
  }

  const isEnded = nowMs > endMs;
  const isLive = nowMs >= startMs && nowMs <= endMs;
  const minsUntilEnd = Math.round((endMs - nowMs) / 60000);
  const isLetOutSoon = !isEnded && minsUntilEnd >= 0 && minsUntilEnd <= 60;

  return { startMs, endMs, isEnded, isLive, isLetOutSoon, minsUntilEnd };
}

function readBookmarks() {
  try {
    const raw = localStorage.getItem(BOOKMARKS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeBookmarks(bookmarks) {
  try {
    localStorage.setItem(BOOKMARKS_KEY, JSON.stringify(bookmarks));
  } catch (err) {
    console.warn('Could not save bookmarks to localStorage:', err);
  }
}

function readUnbookmarked() {
  try {
    const raw = localStorage.getItem(UNBOOKMARKED_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeUnbookmarked(unbookmarked) {
  try {
    localStorage.setItem(UNBOOKMARKED_KEY, JSON.stringify(unbookmarked));
  } catch (err) {
    console.warn('Could not save unbookmarked overrides to localStorage:', err);
  }
}

function pruneOldBookmarks(todayStr) {
  let bookmarksChanged = false;
  for (const [id, dateStr] of Object.entries(state.bookmarks)) {
    if (typeof dateStr === 'string' && dateStr < todayStr) {
      delete state.bookmarks[id];
      bookmarksChanged = true;
    }
  }
  if (bookmarksChanged) writeBookmarks(state.bookmarks);

  let unbookmarkedChanged = false;
  for (const [id, dateStr] of Object.entries(state.unbookmarked)) {
    if (typeof dateStr === 'string' && dateStr < todayStr) {
      delete state.unbookmarked[id];
      unbookmarkedChanged = true;
    }
  }
  if (unbookmarkedChanged) writeUnbookmarked(state.unbookmarked);
}

function isBookmarked(ev) {
  if (!ev?.id) return false;
  if (ev.servesAlcohol) {
    return !state.unbookmarked[ev.id];
  }
  return Boolean(state.bookmarks[ev.id]);
}

function updateSavedFilterUI(activeCount = null) {
  if (!els.btnSavedFilter || !els.savedCount) return;
  const count =
    typeof activeCount === 'number' ? activeCount : Object.keys(state.bookmarks).length;
  els.btnSavedFilter.classList.toggle('is-active', state.savedOnly);
  els.btnSavedFilter.setAttribute('aria-pressed', String(state.savedOnly));
  const iconEl = els.btnSavedFilter.querySelector('.saved-filter-icon');
  if (iconEl) iconEl.textContent = state.savedOnly || count > 0 ? '★' : '☆';
  els.savedCount.hidden = count === 0;
  els.savedCount.textContent = String(count);
}

function isMajorEvent(ev) {
  return (ev.estimatedAttendees || 0) >= MAJOR_THRESHOLD || ev.tier === 'major';
}

/**
 * Computes approximate road distance in miles using local Haversine math
 * multiplied by a 1.25x urban road factor (zero external API calls).
 */
function calcApproxRoadMiles(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  const earthMiles = 3958.7613;
  const straightMiles = 2 * earthMiles * Math.asin(Math.sqrt(a));
  return straightMiles * ROAD_DISTANCE_FACTOR;
}

function formatApproxMiles(miles) {
  if (miles < 0.2) return '~0.2 mi';
  if (miles < 10) return `~${miles.toFixed(1)} mi`;
  return `~${Math.round(miles)} mi`;
}

function updateLocationUI() {
  if (!els.btnLocation || !els.locationBadge) return;

  els.btnLocation.classList.toggle('is-active', state.distanceEnabled);
  els.btnLocation.classList.toggle('is-locating', state.locationStatus === 'loading');
  els.btnLocation.setAttribute('aria-pressed', String(state.distanceEnabled));

  if (!state.distanceEnabled) {
    els.locationBadge.hidden = true;
    els.locationBadge.classList.remove('is-error');
    return;
  }

  els.locationBadge.hidden = false;
  els.locationBadge.classList.remove('is-error');

  if (state.locationStatus === 'loading' && !state.userLocation) {
    els.locationBadge.textContent = '📍 Locating…';
  } else if (state.locationStatus === 'denied') {
    els.locationBadge.textContent = '📍 Location blocked';
    els.locationBadge.classList.add('is-error');
  } else if (state.locationStatus === 'unavailable') {
    els.locationBadge.textContent = '📍 GPS unsupported';
    els.locationBadge.classList.add('is-error');
  } else if (state.locationStatus === 'error' && !state.userLocation) {
    els.locationBadge.textContent = '📍 Retry location';
    els.locationBadge.classList.add('is-error');
  } else if (state.userLocation) {
    const ageMins = Math.floor((Date.now() - state.userLocation.updatedAt) / 60_000);
    const ageText = ageMins < 1 ? 'now' : `${ageMins}m ago`;
    els.locationBadge.textContent = `📍 Dist • ${ageText} ↻`;
  }
}

let locationRequestInFlight = false;

function refreshUserLocation({ forceFresh = false } = {}) {
  if (!state.distanceEnabled || locationRequestInFlight) return;
  if (!('geolocation' in navigator)) {
    state.locationStatus = 'unavailable';
    updateLocationUI();
    return;
  }

  locationRequestInFlight = true;
  if (!state.userLocation) {
    state.locationStatus = 'loading';
    updateLocationUI();
  }

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      locationRequestInFlight = false;
      if (!state.distanceEnabled) return;

      const lat = pos.coords.latitude;
      const lng = pos.coords.longitude;
      const prev = state.userLocation;
      const movedEnough =
        !prev ||
        calcApproxRoadMiles(prev.lat, prev.lng, lat, lng) >= LOCATION_MIN_MOVE_MI;

      state.userLocation = { lat, lng, updatedAt: Date.now() };
      state.locationStatus = 'ready';
      updateLocationUI();
      if (movedEnough && state.snapshot) {
        render();
      }
    },
    (err) => {
      locationRequestInFlight = false;
      if (!state.distanceEnabled) return;
      state.locationStatus = err?.code === 1 ? 'denied' : 'error';
      updateLocationUI();
    },
    {
      enableHighAccuracy: false,
      maximumAge: forceFresh ? 0 : LOCATION_MAX_AGE_MS,
      timeout: LOCATION_TIMEOUT_MS,
    }
  );
}

function buildWazeUrl(ev) {
  if (typeof ev.lat === 'number' && typeof ev.lng === 'number') {
    return `https://waze.com/ul?ll=${ev.lat},${ev.lng}&navigate=yes`;
  }
  const query = encodeURIComponent(`${ev.venueName}, ${ev.venueAddress}`);
  return `https://waze.com/ul?q=${query}&navigate=yes`;
}

/**
 * Copies text to the clipboard with a legacy execCommand fallback for older mobile webviews.
 */
async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to execCommand fallback
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

function createEventCard(ev, timing, isFirstUpcoming) {
  const li = document.createElement('li');
  li.className = 'event-card';

  const isCancelled = ev.status === 'cancelled';
  const isUpdated = ev.status === 'updated';
  const isHotspot = !isMajorEvent(ev);
  const bookmarked = isBookmarked(ev);

  if (isHotspot) li.classList.add('is-hotspot');
  if (isCancelled) {
    li.classList.add('is-cancelled');
  } else if (timing.isLetOutSoon) {
    li.classList.add('is-letout');
  } else if (timing.isLive) {
    li.classList.add('is-live');
  }
  if (bookmarked) li.classList.add('is-bookmarked');

  const makeBadge = (text, cls) => {
    const span = document.createElement('span');
    span.className = `badge ${cls}`;
    span.textContent = text;
    return span;
  };

  // 1. Very top important badges line (Alcohol, Ending Soon)
  const topAlert = document.createElement('div');
  topAlert.className = 'card-top-alert';
  if (ev.servesAlcohol) {
    topAlert.appendChild(makeBadge('🍺 Alcohol', 'badge-alcohol'));
  }
  if (timing.isLetOutSoon) {
    topAlert.appendChild(makeBadge(`Ending in ${timing.minsUntilEnd} min`, 'badge-letout'));
  }
  if (topAlert.childElementCount > 0) {
    li.appendChild(topAlert);
  }

  // 2. Main Event Information (receives line-through when cancelled)
  const info = document.createElement('div');
  info.className = 'event-info';

  // Top line: Start–End Time, Attendees, and Distance
  const row = document.createElement('div');
  row.className = 'event-row';

  const timeSpan = document.createElement('span');
  timeSpan.className = 'event-time';
  const startLabel = formatTime12h(ev.startTime);
  const endLabel = formatTime12h(ev.endTime);
  timeSpan.textContent = `${startLabel} – ${ev.endTimeEstimated ? '~' : ''}${endLabel}`;
  row.appendChild(timeSpan);

  if (ev.endTimeEstimated) {
    const est = document.createElement('span');
    est.className = 'time-est';
    est.textContent = ev.isOngoing ? '(check hours)' : '(est. end)';
    row.appendChild(est);
  }

  const attSpan = document.createElement('span');
  attSpan.className = 'event-attendees';
  attSpan.textContent = formatAttendees(ev.estimatedAttendees, ev.attendanceSource);
  row.appendChild(attSpan);

  if (
    state.distanceEnabled &&
    state.userLocation &&
    typeof ev.lat === 'number' &&
    typeof ev.lng === 'number'
  ) {
    const approxMi = calcApproxRoadMiles(
      state.userLocation.lat,
      state.userLocation.lng,
      ev.lat,
      ev.lng
    );
    row.appendChild(makeBadge(`📍 ${formatApproxMiles(approxMi)}`, 'badge-distance'));
  }

  info.appendChild(row);

  // Event Name
  const title = document.createElement('h3');
  title.className = 'event-name';
  title.textContent = ev.name;
  info.appendChild(title);

  // Venue & Address
  const venueBlock = document.createElement('div');
  venueBlock.className = 'venue-block';

  const venueName = document.createElement('div');
  venueName.className = 'venue-name';
  venueName.textContent = `${ev.venueName}${ev.area ? ` • ${ev.area}` : ''}`;
  venueBlock.appendChild(venueName);

  const addrText = document.createElement('div');
  addrText.className = 'venue-address';
  addrText.textContent = ev.venueAddress;
  venueBlock.appendChild(addrText);

  info.appendChild(venueBlock);
  li.appendChild(info);

  // 3. Tags row (below Address)
  const badges = document.createElement('div');
  badges.className = 'card-badges';

  const addBadge = (text, cls) => {
    badges.appendChild(makeBadge(text, cls));
  };

  if (bookmarked) addBadge('★ Saved', 'badge-saved');

  if (!isCancelled) {
    if (isFirstUpcoming) addBadge('Next Up', 'badge-next');
    if (timing.isLive && !timing.isLetOutSoon) {
      addBadge('Live Now', 'badge-live');
    }
  }

  if (isHotspot) addBadge('Hotspot', 'badge-hotspot');
  if (ev.isOngoing) addBadge('Ongoing', 'badge-ongoing');
  if (ev.category) addBadge(ev.category, 'badge-category');

  if (badges.childElementCount > 0) {
    li.appendChild(badges);
  }

  // Driver Actions: Bookmark, Copy Address & Open in Waze
  const actions = document.createElement('div');
  actions.className = 'card-actions';

  const bookmarkBtn = document.createElement('button');
  bookmarkBtn.type = 'button';
  bookmarkBtn.className = `action-btn bookmark-btn${bookmarked ? ' is-bookmarked' : ''}`;
  bookmarkBtn.textContent = bookmarked ? '★' : '☆';
  bookmarkBtn.title = bookmarked ? 'Remove bookmark' : 'Bookmark this event';
  bookmarkBtn.setAttribute('aria-pressed', String(bookmarked));
  bookmarkBtn.setAttribute(
    'aria-label',
    bookmarked ? `Remove bookmark for ${ev.name}` : `Bookmark ${ev.name}`
  );
  bookmarkBtn.addEventListener('click', () => {
    const nowSaved = !isBookmarked(ev);
    if (ev.servesAlcohol) {
      if (nowSaved) {
        delete state.unbookmarked[ev.id];
      } else {
        state.unbookmarked[ev.id] = ev.date;
      }
      writeUnbookmarked(state.unbookmarked);
    } else {
      if (nowSaved) {
        state.bookmarks[ev.id] = ev.date;
      } else {
        delete state.bookmarks[ev.id];
      }
      writeBookmarks(state.bookmarks);
    }

    if (state.savedOnly) {
      render();
      return;
    }

    // Update card in-place so scroll position never jumps while driving
    li.classList.toggle('is-bookmarked', nowSaved);
    bookmarkBtn.classList.toggle('is-bookmarked', nowSaved);
    bookmarkBtn.textContent = nowSaved ? '★' : '☆';
    bookmarkBtn.title = nowSaved ? 'Remove bookmark' : 'Bookmark this event';
    bookmarkBtn.setAttribute('aria-pressed', String(nowSaved));
    bookmarkBtn.setAttribute(
      'aria-label',
      nowSaved ? `Remove bookmark for ${ev.name}` : `Bookmark ${ev.name}`
    );

    const existingBadge = badges.querySelector('.badge-saved');
    if (nowSaved && !existingBadge) {
      const span = document.createElement('span');
      span.className = 'badge badge-saved';
      span.textContent = '★ Saved';
      badges.prepend(span);
      if (!badges.isConnected) {
        actions.before(badges);
      }
    } else if (!nowSaved && existingBadge) {
      existingBadge.remove();
      if (badges.childElementCount === 0 && badges.isConnected) {
        badges.remove();
      }
    }

    const ptNow = getPacificNowParts();
    const maxD = addDaysStr(ptNow.dateStr, 6);
    const activeSaved = (state.snapshot?.events || []).filter(
      (e) => e.status !== 'cancelled' && e.date >= ptNow.dateStr && e.date <= maxD && isBookmarked(e)
    ).length;
    updateSavedFilterUI(activeSaved);
  });
  actions.appendChild(bookmarkBtn);

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'action-btn copy-btn';
  copyBtn.textContent = '📋 Address';
  copyBtn.setAttribute('aria-label', `Copy address for ${ev.venueName}`);
  let copyTimer = null;
  copyBtn.addEventListener('click', async () => {
    const ok = await copyTextToClipboard(ev.venueAddress);
    if (copyTimer) clearTimeout(copyTimer);
    copyBtn.classList.toggle('is-copied', ok);
    copyBtn.textContent = ok ? '✓ Copied' : 'Copy failed';
    copyTimer = setTimeout(() => {
      copyBtn.classList.remove('is-copied');
      copyBtn.textContent = '📋 Address';
      copyTimer = null;
    }, 1500);
  });
  actions.appendChild(copyBtn);

  const wazeLink = document.createElement('a');
  wazeLink.className = 'action-btn waze-btn';
  wazeLink.href = buildWazeUrl(ev);
  wazeLink.target = '_blank';
  wazeLink.rel = 'noopener noreferrer';
  wazeLink.setAttribute('aria-label', `Navigate to ${ev.venueName} in Waze`);
  wazeLink.textContent = '🚗 Waze';
  actions.appendChild(wazeLink);

  li.appendChild(actions);

  if (isCancelled && ev.cancelReason) {
    const note = document.createElement('div');
    note.className = 'cancel-note';
    note.textContent = ev.cancelReason;
    li.appendChild(note);
  }

  return li;
}

function render() {
  const snapshot = state.snapshot;
  if (!snapshot) return;

  const ptNow = getPacificNowParts();
  const todayStr = ptNow.dateStr;
  const maxDateStr = addDaysStr(todayStr, 6);
  const nowMs = ptNow.epochMs;

  els.demoBanner.hidden = !snapshot.isDemo;
  els.cacheBadge.textContent = state.servedFromCache
    ? 'Local cache (no refetch)'
    : 'Synced & cached locally';
  els.verifiedText.textContent = snapshot.generatedAt
    ? `Verified ${formatVerifiedTime(snapshot.generatedAt)} PT`
    : '';

  // Prune expired bookmarks before today
  pruneOldBookmarks(todayStr);

  // Filter to active (non-cancelled) 7-day window (today through today + 6)
  const inWindow = (snapshot.events || []).filter(
    (ev) => ev.status !== 'cancelled' && ev.date >= todayStr && ev.date <= maxDateStr
  );

  // Update header saved count badge
  const savedTotal = inWindow.filter((ev) => isBookmarked(ev)).length;
  updateSavedFilterUI(savedTotal);

  // Count smaller hotspot events for the checkbox pill
  const hotspotTotal = inWindow.filter((ev) => !isMajorEvent(ev)).length;
  els.hotspotCount.hidden = hotspotTotal === 0;
  els.hotspotCount.textContent = `+${hotspotTotal}`;

  // Apply Saved-only filter OR 3k+ vs hotspots toggle (always keep bookmarked events visible!)
  const visible = state.savedOnly
    ? inWindow.filter((ev) => isBookmarked(ev))
    : inWindow.filter((ev) => state.showHotspots || isMajorEvent(ev) || isBookmarked(ev));

  // Annotate with timing
  const enriched = visible.map((ev) => ({
    ev,
    timing: getEventTiming(ev, nowMs),
  }));

  els.root.innerHTML = '';

  if (enriched.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const heading = document.createElement('h2');
    const desc = document.createElement('p');
    if (state.savedOnly) {
      heading.textContent = 'No bookmarked events yet';
      desc.textContent = 'Tap ☆ on any event card to highlight and pin it here for quick access while driving.';
    } else if (!state.showHotspots && hotspotTotal > 0) {
      heading.textContent = 'No 3,000+ attendee events in the next 7 days';
      desc.textContent = `Check "Include smaller Lyft hotspots" above to see ${hotspotTotal} smaller venue event(s).`;
    } else {
      heading.textContent = 'No events found for the next 7 days';
      desc.textContent = 'The next automatic 6:00 AM PT check will refresh the 7-day schedule.';
    }
    empty.appendChild(heading);
    empty.appendChild(desc);
    els.root.appendChild(empty);
    return;
  }

  // Group by date ascending (Today is always first)
  const byDate = new Map();
  for (const item of enriched) {
    const list = byDate.get(item.ev.date) || [];
    list.push(item);
    byDate.set(item.ev.date, list);
  }

  let markedFirstUpcoming = false;

  for (const [dateStr, items] of byDate.entries()) {
    // Sort every day's live & future events by soonest end time first (keeping non-cancelled ending-soon at top),
    // tie-breaking by start time.
    items.sort((a, b) => {
      const aEndingSoon = a.ev.status !== 'cancelled' && a.timing.isLetOutSoon;
      const bEndingSoon = b.ev.status !== 'cancelled' && b.timing.isLetOutSoon;
      if (aEndingSoon !== bEndingSoon) return aEndingSoon ? -1 : 1;
      if (a.timing.endMs !== b.timing.endMs) {
        return a.timing.endMs - b.timing.endMs;
      }
      return a.timing.startMs - b.timing.startMs;
    });

    const section = document.createElement('section');
    section.className = 'day-section';

    const { label, meta, isToday } = formatDayHeading(dateStr, todayStr);
    const heading = document.createElement('div');
    heading.className = 'day-heading';

    const titleEl = document.createElement('h2');
    titleEl.className = `day-title${isToday ? ' is-today' : ''}`;
    titleEl.textContent = label;
    heading.appendChild(titleEl);

    const metaEl = document.createElement('span');
    metaEl.className = 'day-meta';
    metaEl.textContent = meta ? `${meta} • ${items.length} event${items.length === 1 ? '' : 's'}` : `${items.length} event${items.length === 1 ? '' : 's'}`;
    heading.appendChild(metaEl);

    section.appendChild(heading);

    // For Today, place "Earlier Today — Ended" at the top for quick access, followed by live & upcoming events
    const upcomingItems = isToday
      ? items.filter((it) => !it.timing.isEnded || it.ev.status === 'cancelled')
      : items;
    const endedItems = isToday
      ? items
          .filter((it) => it.timing.isEnded && it.ev.status !== 'cancelled')
          .sort((a, b) => {
            if (b.timing.endMs !== a.timing.endMs) {
              return b.timing.endMs - a.timing.endMs;
            }
            return b.timing.startMs - a.timing.startMs;
          })
      : [];

    if (endedItems.length > 0) {
      const details = document.createElement('details');
      details.className = 'earlier-details';
      const summary = document.createElement('summary');
      summary.textContent = `Earlier Today — Ended (${endedItems.length})`;
      details.appendChild(summary);

      const ul = document.createElement('ul');
      ul.className = 'event-list';
      for (const item of endedItems) {
        ul.appendChild(createEventCard(item.ev, item.timing, false));
      }
      details.appendChild(ul);
      section.appendChild(details);
    }

    if (upcomingItems.length > 0) {
      const ul = document.createElement('ul');
      ul.className = 'event-list';
      for (const item of upcomingItems) {
        const isFirst = !markedFirstUpcoming && item.ev.status !== 'cancelled' && !item.timing.isEnded;
        if (isFirst) markedFirstUpcoming = true;
        ul.appendChild(createEventCard(item.ev, item.timing, isFirst));
      }
      section.appendChild(ul);
    }

    els.root.appendChild(section);
  }
}

async function loadEvents({ forceNetwork = false } = {}) {
  const cached = readLocalCache();

  // Strictly serve from localStorage on refresh if already verified after 6:00 AM PT!
  if (!forceNetwork && cached && isCacheFresh(cached)) {
    state.snapshot = cached;
    state.servedFromCache = true;
    render();
    return;
  }

  // Render stale cache immediately while fetching the new 6:00 AM snapshot
  if (cached) {
    state.snapshot = cached;
    state.servedFromCache = true;
    render();
  }

  els.btnSync.classList.add('is-spinning');
  try {
    const fresh = await fetchSnapshotFromServer();
    writeLocalCache(fresh);
    state.snapshot = fresh;
    state.servedFromCache = false;
    render();
  } catch (err) {
    console.warn('Could not fetch snapshot, using local cache:', err);
    if (!state.snapshot) {
      els.root.innerHTML =
        '<div class="empty-state"><h2>Offline &amp; No Cached Events</h2><p>Connect once to download the daily San Diego schedule.</p></div>';
    }
  } finally {
    els.btnSync.classList.remove('is-spinning');
  }
}

function applyTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  els.themeIcon.textContent = state.theme === 'dark' ? '☀️' : '🌙';
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', state.theme === 'dark' ? '#0b1120' : '#f8fafc');
  }
}

function initUI() {
  // Default to Dark Mode regardless of OS setting; user can toggle anytime
  const savedTheme = localStorage.getItem(PREF_THEME_KEY) || 'dark';
  applyTheme(savedTheme);

  els.btnTheme.addEventListener('click', () => {
    const next = state.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem(PREF_THEME_KEY, next);
    applyTheme(next);
  });

  // Load saved event bookmarks and alcohol unbookmark overrides from localStorage
  state.bookmarks = readBookmarks();
  state.unbookmarked = readUnbookmarked();
  updateSavedFilterUI();

  els.btnSavedFilter.addEventListener('click', () => {
    state.savedOnly = !state.savedOnly;
    updateSavedFilterUI();
    if (state.snapshot) render();
  });

  // Default checked: include smaller Lyft hotspots unless the driver explicitly unchecks it
  state.showHotspots = localStorage.getItem(PREF_HOTSPOTS_KEY) !== 'false';
  els.toggleHotspots.checked = state.showHotspots;

  els.toggleHotspots.addEventListener('change', (e) => {
    state.showHotspots = e.target.checked;
    localStorage.setItem(PREF_HOTSPOTS_KEY, String(state.showHotspots));
    render();
  });

  els.btnSync.addEventListener('click', () => {
    loadEvents({ forceNetwork: true });
  });

  // Low-power approximate road distance toggle (off by default until tapped)
  state.distanceEnabled = localStorage.getItem(PREF_DISTANCE_KEY) === 'true';
  updateLocationUI();

  els.btnLocation.addEventListener('click', () => {
    state.distanceEnabled = !state.distanceEnabled;
    localStorage.setItem(PREF_DISTANCE_KEY, String(state.distanceEnabled));
    if (state.distanceEnabled) {
      updateLocationUI();
      if (state.userLocation && state.snapshot) render();
      refreshUserLocation({ forceFresh: false });
    } else {
      state.locationStatus = 'off';
      updateLocationUI();
      if (state.snapshot) render();
    }
  });

  els.locationBadge.addEventListener('click', () => {
    if (state.distanceEnabled) {
      refreshUserLocation({ forceFresh: true });
    }
  });

  // Refresh location once when returning to the PWA from Lyft/Waze (if > 20s stale)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.distanceEnabled) return;
    const stale =
      !state.userLocation || Date.now() - state.userLocation.updatedAt >= 20_000;
    if (stale) {
      refreshUserLocation({ forceFresh: false });
    }
  });

  if (state.distanceEnabled) {
    refreshUserLocation({ forceFresh: false });
  }

  // Register Service Worker for Android PWA "Add to Home Screen" & offline shell
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  loadEvents({ forceNetwork: false });

  // Refresh "Live Now" / "Let-Out Soon" countdown badges every minute locally (zero network calls)
  setInterval(() => {
    if (state.distanceEnabled) updateLocationUI();
    if (state.snapshot) render();
  }, 60_000);

  // Gentle 2-minute location refresh only while the PWA is open & visible
  setInterval(() => {
    if (!document.hidden && state.distanceEnabled) {
      refreshUserLocation({ forceFresh: false });
    }
  }, LOCATION_REFRESH_MS);
}

initUI();
