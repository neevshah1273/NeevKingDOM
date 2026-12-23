// public/qr.js: the QR encoder used for pairing links. Checks Reed-Solomon and the format and
// version bits against the published reference values, and the version and size picked for known strings.
const assert = require('assert');
const { ok, spec } = require('./helpers');
const { qrCode, qrPath, rsRemainder, formatBits, versionBits } = require('../public/qr.js');

spec('qr.spec', async () => {
  // The worked "HELLO WORLD" 1-M example: 16 data codewords give these 10 error correction codewords
  assert.deepStrictEqual(rsRemainder([32, 91, 11, 120, 209, 114, 220, 77, 67, 64, 236, 17, 236, 17, 236, 17], 10),
    [196, 35, 39, 119, 235, 215, 231, 226, 93, 23]);
  ok('Reed-Solomon matches the reference example');

  assert.strictEqual(formatBits(0).toString(2).padStart(15, '0'), '101010000010010'); // level M, mask 0
  assert.strictEqual(formatBits(5).toString(2).padStart(15, '0'), '100000011001110'); // level M, mask 5
  assert.strictEqual(versionBits(7).toString(2).padStart(18, '0'), '000111110010010100');
  assert.strictEqual(versionBits(40).toString(2).padStart(18, '0'), '101000110001101001');
  ok('format and version bits match the standard\'s tables');

  const sizes = [
    ['HELLO WORLD', 1, 21],
    ['x'.repeat(14), 1, 21], ['x'.repeat(15), 2, 25], // 14 bytes is the most version 1-M holds
    ['http://198.51.100.2:4747/pair#' + 'A'.repeat(43), 5, 37], // a LAN pairing link: 73 bytes
    ['http://100.64.1.2:4747/pair#' + 'B'.repeat(43), 5, 37],
    ['x'.repeat(122), 7, 45], ['x'.repeat(123), 8, 49], // version 7 and up carry version bits
  ];
  for (const [text, version, size] of sizes) {
    const c = qrCode(text);
    assert.strictEqual(c.version, version, text); assert.strictEqual(c.size, size, text);
    assert.strictEqual(c.modules.length, size); assert(c.modules.every(r => r.length === size && r.every(m => typeof m === 'boolean')));
  }
  assert.strictEqual(qrCode('é').version, 1); // UTF-8, two bytes
  assert.throws(() => qrCode('x'.repeat(3000)), /Too long/);
  ok('known strings get the expected version and size');

  const c = qrCode('HELLO WORLD'), m = c.modules, n = c.size;
  const finderAt = (x0, y0) => [...Array(7)].every((_, y) => [...Array(7)].every((_, x) => m[y0 + y][x0 + x] === (Math.max(Math.abs(x - 3), Math.abs(y - 3)) !== 2)));
  assert(finderAt(0, 0) && finderAt(n - 7, 0) && finderAt(0, n - 7));
  for (let i = 8; i < n - 8; i++) { assert.strictEqual(m[6][i], i % 2 === 0); assert.strictEqual(m[i][6], i % 2 === 0); }
  assert.strictEqual(m[n - 8][8], true); // the dark module
  // Format bits read back from around the top-left finder give level M and the chosen mask
  let f = 0;
  for (let i = 14; i >= 9; i--) f = (f << 1) | m[8][14 - i];
  f = (f << 1) | m[8][7]; f = (f << 1) | m[8][8]; f = (f << 1) | m[7][8];
  for (let i = 5; i >= 0; i--) f = (f << 1) | m[i][8];
  assert.strictEqual(f, formatBits(c.mask));
  assert(qrPath(c).startsWith('M4 4h1v1h-1z'));
  ok('finders, timing, dark module and format bits are where the standard puts them');
});
