import assert from 'node:assert/strict';
import { reconcileEvents, resolveFairDatesForYear } from './fetch-events.mjs';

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

console.log('✅ All 6:00 AM verification & street-fair schedule assertions passed!');
