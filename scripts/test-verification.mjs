import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  areTitlesFuzzyMatch,
  canonicalizeVenue,
  clampBackToBackEstimatedEndTimes,
  estimateEndTime,
  reconcileEvents,
  resolveFairDatesForYear,
} from './fetch-events.mjs';

const today = '2026-11-23';
const end = '2026-11-29';
const nowIso = '2026-11-23T14:00:00.000Z';

const previousEvents = [
  {
    id: 'tm-1',
    source: 'ticketmaster',
    name: 'Padres vs Dodgers',
    date: today,
    startTime: '18:40',
    endTime: '21:40',
    venueId: 'petco-park',
    status: 'active',
  },
  {
    id: 'tm-2',
    source: 'ticketmaster',
    name: 'Rady Shell Symphony',
    date: today,
    startTime: '19:00',
    endTime: '22:00',
    venueId: 'rady-shell',
    status: 'active',
  },
  {
    id: 'tm-3',
    source: 'ticketmaster',
    name: 'Removed Event Today',
    date: today,
    startTime: '20:00',
    endTime: '23:00',
    venueId: 'pechanga-arena',
    status: 'active',
  },
  {
    id: 'tm-old',
    source: 'ticketmaster',
    name: 'Yesterday Event',
    date: '2026-11-22',
    startTime: '19:00',
    endTime: '22:00',
    venueId: 'petco-park',
    status: 'active',
  },
];

// Simulate 6:00 AM fresh fetch:
// - tm-1 unchanged
// - tm-2 start time moved from 19:00 -> 19:30
// - tm-3 disappeared from Ticketmaster (must be marked cancelled, NOT deleted)
// - tm-4 newly added for tomorrow
const freshEvents = [
  {
    id: 'tm-1',
    source: 'ticketmaster',
    name: 'Padres vs Dodgers',
    date: today,
    startTime: '18:40',
    endTime: '21:40',
    venueId: 'petco-park',
    status: 'active',
  },
  {
    id: 'tm-2',
    source: 'ticketmaster',
    name: 'Rady Shell Symphony',
    date: today,
    startTime: '19:30',
    endTime: '22:30',
    venueId: 'rady-shell',
    status: 'active',
  },
  {
    id: 'tm-4',
    source: 'ticketmaster',
    name: 'Frontwave Arena Basketball',
    date: '2026-11-24',
    startTime: '19:00',
    endTime: '22:00',
    venueId: 'frontwave-arena',
    status: 'active',
  },
];

const { events, summary } = reconcileEvents(
  previousEvents,
  freshEvents,
  new Set(['ticketmaster']),
  today,
  end,
  nowIso
);

assert.equal(events.length, 4, 'Should keep 4 events in 7-day window and drop yesterday');
assert.equal(summary.unchanged, 1);
assert.equal(summary.updated, 1);
assert.equal(summary.cancelled, 1);
assert.equal(summary.added, 1);

const updated = events.find((e) => e.id === 'tm-2');
assert.equal(updated.status, 'updated');
assert.equal(updated.previousStartTime, '19:00');
assert.equal(updated.startTime, '19:30');

const cancelled = events.find((e) => e.id === 'tm-3');
assert.ok(cancelled, 'Removed event must remain in list');
assert.equal(cancelled.status, 'cancelled');

// Verify Encinitas Holiday Street Fair resolves to Sunday before Thanksgiving
assert.deepEqual(
  resolveFairDatesForYear({ type: 'sunday-before-thanksgiving' }, 2026),
  ['2026-11-22'],
  'Encinitas Holiday Street Fair 2026 should be 2026-11-22'
);
assert.deepEqual(
  resolveFairDatesForYear({ type: 'sunday-before-thanksgiving' }, 2027),
  ['2027-11-21'],
  'Encinitas Holiday Street Fair 2027 should be 2027-11-21'
);

// Verify canonical venue mapping ("Casbah San Diego" & "The Casbah" -> same canonical venueId)
const venueConfig = JSON.parse(
  await fs.readFile(new URL('../data/venues.json', import.meta.url), 'utf8')
);
const v1 = canonicalizeVenue('Casbah San Diego', venueConfig);
const v2 = canonicalizeVenue('The Casbah', venueConfig);
assert.equal(v1.id, 'the-casbah');
assert.equal(v2.id, 'the-casbah');
assert.equal(v1.address, '2501 Kettner Blvd, San Diego, CA 92101');

// Verify unknown local venues are preserved with normalized slug instead of dropped
const unknownVenue = canonicalizeVenue('The Gallery Space San Diego', venueConfig, {
  address: '123 Art St, San Diego, CA 92101',
});
assert.equal(unknownVenue.id, 'gallery-space');
assert.equal(unknownVenue.tier, 'hotspot');

// Verify fuzzy title matching & cross-source deduplication (SeatGeek wins over SD Reader)
assert.equal(areTitlesFuzzyMatch('The Black Keys (21+)', 'The Black Keys Live'), true);
assert.equal(areTitlesFuzzyMatch('Welcome to Watershed', 'Printmaking Workshop'), false);

const dedupResult = reconcileEvents(
  [],
  [
    {
      id: 'sdr-99',
      source: 'sd-reader',
      name: 'Indie Band Live (21+)',
      date: today,
      startTime: '20:00',
      startTimeEstimated: true,
      endTime: '23:00',
      venueId: 'the-casbah',
      venueName: 'The Casbah',
      url: 'https://www.sandiegoreader.com/events/99',
      status: 'active',
    },
    {
      id: 'sg-99',
      source: 'seatgeek',
      name: 'Indie Band',
      date: today,
      startTime: '20:30',
      startTimeEstimated: false,
      endTime: '23:30',
      venueId: 'the-casbah',
      venueName: 'The Casbah',
      url: null,
      status: 'active',
    },
  ],
  new Set(['seatgeek', 'sd-reader']),
  today,
  end,
  nowIso
);

assert.equal(dedupResult.events.length, 1, 'Fuzzy duplicates on same date+venue must merge into 1');
assert.equal(dedupResult.events[0].source, 'seatgeek', 'Higher-priority source should win');
assert.equal(dedupResult.events[0].startTime, '20:30', 'Winner keeps exact start time');
assert.equal(
  dedupResult.events[0].url,
  'https://www.sandiegoreader.com/events/99',
  'Missing URL on winner should be backfilled from secondary source'
);

// Verify realistic end-time estimates & venue curfew clamping
const comedyStore = canonicalizeVenue('The Comedy Store - La Jolla', venueConfig);
assert.equal(comedyStore.id, 'comedy-store-la-jolla');
assert.equal(
  estimateEndTime('19:00', 'Comedy', comedyStore, 'Geoffrey Asmus'),
  '20:30',
  'Comedy club show should estimate 1.5h (7:00 PM -> 8:30 PM)'
);

const radyShell = canonicalizeVenue('The Rady Shell at Jacobs Park', venueConfig);
assert.equal(
  estimateEndTime('19:30', 'Orchestral', radyShell, 'San Diego Symphony - Sleepless in Seattle in Concert'),
  '21:45',
  'Rady Shell orchestral show should estimate 2.25h (7:30 PM -> 9:45 PM)'
);
assert.equal(
  estimateEndTime('20:30', 'Concert', radyShell, 'Late Evening Concert'),
  '22:00',
  'Rady Shell evening show should clamp to 10:00 PM outdoor noise curfew'
);
assert.equal(
  estimateEndTime('19:00', 'Ncaa Basketball', null, 'SDSU Basketball'),
  '21:00',
  'Basketball should estimate 2.0h'
);

// Verify back-to-back show room-turnover clamping
const backToBack = [
  { id: 'c1', date: today, venueId: 'comedy-store-la-jolla', startTime: '19:00', endTime: '21:00', endTimeEstimated: true, status: 'active' },
  { id: 'c2', date: today, venueId: 'comedy-store-la-jolla', startTime: '21:00', endTime: '22:30', endTimeEstimated: true, status: 'active' },
];
clampBackToBackEstimatedEndTimes(backToBack);
assert.equal(backToBack[0].endTime, '20:30', 'Earlier back-to-back show must end >=30m before next show starts');

// Verify cross-source exact endTime backfill
const endTimeBackfill = reconcileEvents(
  [],
  [
    {
      id: 'sg-500',
      source: 'seatgeek',
      name: 'Symphony Gala',
      date: today,
      startTime: '19:30',
      startTimeEstimated: false,
      endTime: '21:45',
      endTimeEstimated: true,
      venueId: 'rady-shell',
      status: 'active',
    },
    {
      id: 'kpbs-500',
      source: 'kpbs',
      name: 'Symphony Gala',
      date: today,
      startTime: '19:30',
      startTimeEstimated: false,
      endTime: '21:30',
      endTimeEstimated: false,
      venueId: 'rady-shell',
      status: 'active',
    },
  ],
  new Set(['seatgeek', 'kpbs']),
  today,
  end,
  nowIso
);
assert.equal(endTimeBackfill.events.length, 1);
assert.equal(endTimeBackfill.events[0].endTime, '21:30', 'Exact endTime from secondary source should replace estimated endTime');
assert.equal(endTimeBackfill.events[0].endTimeEstimated, false);

console.log('✅ All 6:00 AM verification, end-time accuracy, canonical venue & fuzzy deduplication assertions passed!');
