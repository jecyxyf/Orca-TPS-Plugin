import test from 'node:test';
import assert from 'node:assert/strict';
import { createChannelCache } from '../src/channel-cache.mjs';
import { openLocalUsageDb } from '../src/local-usage-db.mjs';

test('one hundred project records persist across restarts with equal timestamps and unchanged reads keep their time', t => {
  const db = openLocalUsageDb(':memory:');
  t.after(() => db.close());
  let now = 1000;
  const cache = createChannelCache(db, { now: () => now });
  const request = (id, completedAt) => ({ id, completedAt, provider: 'codex', outputTokens: 250 });
  const history = Array.from({ length: 100 }, (_, i) => request('record-' + i, i));
  cache.set('project', history);
  now = 2000;
  const changed = cache.set('project', [...history, request('new', 99)]);
  assert.equal(changed.records.length, 100);
  assert.equal(changed.records.filter(record => record.completedAt === 99).length, 2);
  assert.equal(changed.records.at(-1).completedAt, 1);
  assert.equal(changed.updatedAt, 2000);
  assert.deepEqual(db.readPanel('current-data', 'project').value, changed);

  const restarted = createChannelCache(db, { now: () => 3000 });
  assert.deepEqual(restarted.get('project'), changed);
  assert.deepEqual(restarted.set('project', [...history, request('new', 99)]), changed);
  assert.equal(db.readPanel('current-data', 'project').at, 2000);
  assert.equal(restarted.get('different-project'), null);
  restarted.set('background', history, { display: false });
  assert.equal(db.readPanel('current-data', 'background'), null);
  assert.equal(restarted.get('background').records.length, 100);
});

test('unchanged panels skip publication, but switching, a failed write and background changes still publish', () => {
  let fail = false;
  const published = [];
  const cache = createChannelCache({
    publishPanel(panel, key, value) {
      if (fail) throw new Error('busy');
      published.push([key, value.records.length]);
    }
  });
  const rows = [{ id: 'one', completedAt: 1000, provider: 'codex' }];
  cache.set('a', rows);
  cache.set('a', rows);
  cache.set('b', [], { display: false });
  cache.set('b', []);
  cache.set('a', rows);
  cache.set('a', [], { display: false });
  fail = true;
  cache.set('a', []);
  fail = false;
  cache.set('a', []);
  cache.set('a', []);
  assert.deepEqual(published, [['a', 1], ['b', 0], ['a', 1], ['a', 0]]);
});

test('a panel update rejected after a clock rollback retries once the clock catches up', t => {
  const db = openLocalUsageDb(':memory:');
  t.after(() => db.close());
  let now = 200;
  const cache = createChannelCache(db, { now: () => now });
  cache.set('a', []);
  now = 100;
  cache.set('b', []);
  assert.equal(db.readPanel('current-data', 'b'), null);
  now = 201;
  cache.set('b', []);
  assert.equal(db.readPanel('current-data', 'b').at, 201);
});
