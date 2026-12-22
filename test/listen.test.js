import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { listenLoopback } from '../src/listen.js';

test('a port that fetch refuses is released and replaced', async () => {
  const ports = [6000, 10080, 49700];
  let port;
  let closed = 0;
  const server = Object.assign(new EventEmitter(), {
    listen() {
      port = ports.shift();
      process.nextTick(() => server.emit('listening'));
    },
    address: () => ({ port }),
    close(done) {
      closed += 1;
      done();
    },
  });
  await listenLoopback(server);
  assert.equal(server.address().port, 49700);
  assert.equal(closed, 2);
});
