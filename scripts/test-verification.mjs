import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {
  adjustOngoingThemeParkTiming,
  areTitlesFuzzyMatch,
  canonicalizeVenue,
  clampBackToBackEstimatedEndTimes,
  detectServesAlcohol,
  enrichEventsMetadata,
  estimateEndTime,
  estimateEventAttendance,
  parseCityCruisesScheduleForDate,
  parseCruiseMapperHtml,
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
  estimateEndTime('18:00', 'Comedy', comedyStore, 'Geoffrey Asmus'),
  '20:30',
  'Comedy Store La Jolla (doors + 90m show) should estimate 2.5h (6:00 PM -> 8:30 PM)'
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

// Verify alcohol detection (high-signal nightlife/bar/comedy/21+ vs non-alcoholic exclusions)
assert.equal(
  detectServesAlcohol('Indie Night', 'Concerts', canonicalizeVenue('The Casbah', venueConfig)),
  true,
  'Curated nightlife/music club venue should be tagged servesAlcohol'
);
assert.equal(
  detectServesAlcohol('San Diego SantaCon 2026', 'Christmas', { name: 'Whiskey Girl' }),
  true,
  'SantaCon / Whiskey bar should be tagged servesAlcohol'
);
assert.equal(
  detectServesAlcohol('Flower Arranging 101 Workshop + Mocktails', 'Arts & Crafts', { name: 'Good News Bar' }),
  false,
  'Mocktail workshop must not be tagged servesAlcohol'
);
assert.equal(
  detectServesAlcohol('Annual Christmas at the Barn', 'Christmas', { name: 'Ramona Town Hall' }),
  false,
  'Word "Barn" must not false-positive on "bar"'
);

// Verify ongoing theme-park generic 10:00-17:00 safeguard (SeaWorld holiday/weekend -> ~20:30)
const seaWorldVenue = canonicalizeVenue('SeaWorld San Diego', venueConfig);
const seaWorldEv = adjustOngoingThemeParkTiming(
  {
    name: 'SeaWorld Christmas Celebration',
    date: '2026-12-12',
    startTime: '10:00',
    endTime: '17:00',
    endTimeEstimated: false,
    url: 'https://www.kpbs.org/events/ongoing/seaworld-christmas',
  },
  seaWorldVenue
);
assert.equal(seaWorldEv.endTime, '20:30', 'SeaWorld December ongoing listing should adjust to 20:30');
assert.equal(seaWorldEv.endTimeEstimated, true, 'Ongoing theme park end time must be marked estimated');
assert.equal(seaWorldEv.isOngoing, true, 'Ongoing theme park listing should be flagged isOngoing');

// Verify road-race attendance bump (e.g. San Diego Santa Run at uncataloged neighborhood venue)
assert.equal(
  estimateEventAttendance(250, '2026 San Diego Santa Run', 'Winter Holidays', false),
  3000,
  'Santa Run at uncataloged venue should bump to 3,000 attendees'
);

// Verify curated venue coordinates overwrite bad API fallback coordinates (e.g. LionTree Arena in La Jolla vs downtown)
const lionTreeEv = {
  id: 'sg-ucsd-1',
  name: 'Pacific Tigers at UC San Diego Tritons Womens Basketball',
  venueId: 'rimac-arena',
  venueName: 'LionTree Arena (RIMAC)',
  lat: 32.7157,
  lng: -117.161,
  date: '2026-12-14',
  startTime: '18:00',
  endTime: '20:00',
};
enrichEventsMetadata([lionTreeEv], venueConfig);
assert.equal(lionTreeEv.lat, 32.8855, 'Curated venue lat must override SeatGeek downtown fallback');
assert.equal(lionTreeEv.lng, -117.2397, 'Curated venue lng must override SeatGeek downtown fallback');

// Verify San Diego Bay Parade of Lights recurring dates (2nd & 3rd Sundays of December)
assert.deepEqual(
  resolveFairDatesForYear({ type: 'nth-weekday-of-month', month: 12, weekday: 0, nth: 2 }, 2026),
  ['2026-12-13']
);
assert.deepEqual(
  resolveFairDatesForYear({ type: 'nth-weekday-of-month', month: 12, weekday: 0, nth: 3 }, 2026),
  ['2026-12-20']
);

// Verify CruiseMapper San Diego cruise ship arrival parser
const sampleCruiseHtml = `
  <table>
    <tr><td>15 December, 2026 Tuesday</td><td>Disney Wonder</td><td>08:00</td><td>16:00</td></tr>
    <tr><td>19 December, 2026 Saturday</td><td>ms Koningsdam</td><td>07:00</td><td>17:00</td></tr>
  </table>
`;
const parsedCruises = parseCruiseMapperHtml(sampleCruiseHtml, '2026-12-14', '2026-12-20');
assert.equal(parsedCruises.length, 2);
assert.equal(parsedCruises[0].shipName, 'Disney Wonder');
assert.equal(parsedCruises[0].date, '2026-12-15');
assert.equal(parsedCruises[0].arrivalTime, '08:00');

// Verify City Cruises multi-day dinner cruise schedule parser
const sampleDinnerSchedule =
  '<p><strong>Sunday, Wednesday &amp; Thursday</strong></p><p>Board: 6:30pm<br>Cruise: 7:00pm - 9:30pm</p>' +
  '<p><strong>Friday</strong></p><p>Board: 6:30pm<br>Cruise: 7:00pm - 10:00pm</p>' +
  '<p><strong>Saturday, Dec 5, 12 &amp; 19</strong></p><p>Board: 7:30pm<br>Cruise: 8:00pm - 11:00pm</p>';
assert.deepEqual(parseCityCruisesScheduleForDate(sampleDinnerSchedule, '2026-12-17'), {
  startTime: '19:00',
  endTime: '21:30',
});
assert.deepEqual(parseCityCruisesScheduleForDate(sampleDinnerSchedule, '2026-12-18'), {
  startTime: '19:00',
  endTime: '22:00',
});
assert.deepEqual(parseCityCruisesScheduleForDate(sampleDinnerSchedule, '2026-12-19'), {
  startTime: '20:00',
  endTime: '23:00',
});

console.log('✅ All verification, coordinate, timing, alcohol, parade, and cruise assertions passed!');
