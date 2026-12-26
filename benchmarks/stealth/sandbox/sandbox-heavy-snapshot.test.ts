import assert from 'node:assert/strict';
import { verifyManifest } from './sandbox-heavy-snapshot.js';

const padded = 'exit=0 ok=33 total=      33 actual=      33 expected=      33';
const compact = 'exit=0 ok=33 total=33 actual=33 expected=33';
for (const stdout of [padded, compact]) {
  assert.deepEqual(verifyManifest({ exitCode: 0, stdout }), { allMatched: true, fileCount: 33, filesVerified: 33 });
  assert.equal(verifyManifest({ exitCode: 1, stdout }).allMatched, false);
}
for (const stdout of [
  padded.replace('ok=33', 'ok=32'),
  padded.replace('exit=0', 'exit=1'),
  padded.replace('actual=      33', 'actual=      32'),
  padded.replace('expected=      33', 'expected=      34'),
  padded.replace('expected=      33', ''),
  'exit=0 ok=0 total=0 actual=0 expected=0',
]) assert.equal(verifyManifest({ exitCode: 0, stdout }).allMatched, false);
console.log('sandbox-heavy-snapshot: ok');
