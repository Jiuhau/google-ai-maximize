// Loaded before every test file by `npm test`.
// macOS keeps temporary files behind a link (/var leads to /private/var). The service refuses
// a data directory that is reached through a link, so the tests name the real place.
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';

if (process.platform !== 'win32') process.env.TMPDIR = realpathSync(tmpdir());
// The tests stand in for the pages of every pool, also where only some can be opened for real.
process.env.GAM_ALL_POOLS = '1';
