const assert = require('node:assert/strict');

const { letterFromTitle, colorForTitle, LETTER_AVATAR_PALETTE } = require('../shared/entry-visuals.js');
const { avatarLetter, avatarColor, AVATAR_PALETTE } = require('../../src/lib/ui/avatar.ts');

assert.deepEqual(LETTER_AVATAR_PALETTE, AVATAR_PALETTE);
for (const title of [
  'GitHub', 'github', 'amazon', '', '  ', 'Alpha', 'Beta', 'Example Service',
  'MyPass Vault Entry', 'Very Long Service Name For Testing', '$tudio',
  'São Tomé', '\u{10428}eseret', '\u{1f511} MyPass', '\u{0430}bout',
]) {
  assert.equal(letterFromTitle(title), avatarLetter(title), title);
  assert.equal(colorForTitle(title), avatarColor(title), title);
}
assert.equal(colorForTitle('GitHub'), colorForTitle('github'));
assert.notEqual(colorForTitle('Alpha'), colorForTitle('Beta'));
