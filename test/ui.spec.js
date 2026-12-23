// public/ui.js: the pure helpers behind quoting message text into the message box and the sidebar width.
const assert = require('assert');
const { ok, spec } = require('./helpers');
const { quoteBlock, appendToDraft, NAV_MIN, NAV_MAX, NAV_DEFAULT, maxWidth, clampWidth, stepWidth } = require('../public/ui.js');

spec('ui.spec', async () => {
  assert.strictEqual(quoteBlock('one\ntwo\nthree', 'Why?'), '> one\n> two\n> three\n\nWhy?');
  assert.strictEqual(quoteBlock('single', 'ok'), '> single\n\nok');
  ok('quoteBlock prefixes every line with "> ", then a blank line and the comment');

  assert.strictEqual(quoteBlock('first\n\nsecond', 'c'), '> first\n>\n> second\n\nc');
  assert.strictEqual(quoteBlock('a\n   \nb', ''), '> a\n>\n> b\n\n');
  ok('empty (or blank) lines in the selection become ">"');

  assert.strictEqual(quoteBlock('a\r\nb\r\n\r\nc\r\n', 'x\r\ny'), '> a\n> b\n>\n> c\n\nx\ny');
  assert.strictEqual(quoteBlock('a  \nb\t\n\n\n  ', ''), '> a\n> b\n\n');
  assert.strictEqual(quoteBlock('\n\n  indented', ''), '>   indented\n\n');
  ok('\\r\\n is normalised, trailing whitespace trimmed, leading blank lines dropped, indentation kept');

  assert.strictEqual(quoteBlock('text', ''), '> text\n\n');
  assert.strictEqual(quoteBlock('text'), '> text\n\n');
  assert.strictEqual(quoteBlock('text', '   '), '> text\n\n');
  assert.strictEqual(quoteBlock('text', '  note  '), '> text\n\nnote');
  assert.strictEqual(quoteBlock('   \n ', 'only a comment'), 'only a comment');
  ok('without a comment the quote ends with a blank line; a comment is trimmed');

  assert.strictEqual(appendToDraft('', '> q\n\nc'), '> q\n\nc');
  assert.strictEqual(appendToDraft(undefined, '> q\n\n'), '> q\n\n');
  assert.strictEqual(appendToDraft('Hello', '> q\n\nc'), 'Hello\n\n> q\n\nc');
  assert.strictEqual(appendToDraft('Hello\n', '> q\n\nc'), 'Hello\n\n> q\n\nc');
  assert.strictEqual(appendToDraft('Hello\n\n\n  ', '> q\n\nc'), 'Hello\n\n> q\n\nc');
  assert.strictEqual(appendToDraft('Hello\r\nthere', '> q\n\n'), 'Hello\nthere\n\n> q\n\n');
  assert.strictEqual(appendToDraft('Keep me', ''), 'Keep me');
  ok('appendToDraft keeps what is typed and leaves exactly one blank line before the addition');

  let draft = 'My reply';
  draft = appendToDraft(draft, quoteBlock('first part', 'agree'));
  draft = appendToDraft(draft, quoteBlock('second\npart', ''));
  assert.strictEqual(draft, 'My reply\n\n> first part\n\nagree\n\n> second\n> part\n\n');
  draft = appendToDraft(draft, quoteBlock('third', 'and this'));
  assert.strictEqual(draft, 'My reply\n\n> first part\n\nagree\n\n> second\n> part\n\n> third\n\nand this');
  ok('several quotes in a row stack up, one blank line apart');

  assert.deepStrictEqual([NAV_MIN, NAV_MAX, NAV_DEFAULT], [200, 520, 270]);
  assert.strictEqual(clampWidth(300, 1400), 300);
  assert.strictEqual(clampWidth(150, 1400), 200);
  assert.strictEqual(clampWidth(-40, 1400), 200);
  assert.strictEqual(clampWidth(900, 1400), 520);
  assert.strictEqual(clampWidth(Infinity, 1400), 270);
  assert.strictEqual(clampWidth(301.6, 1400), 302);
  ok('clampWidth keeps widths between 200px and 520px, rounding to whole pixels');

  assert.strictEqual(maxWidth(800), 480);
  assert.strictEqual(clampWidth(500, 800), 480);
  assert.strictEqual(maxWidth(300), 200);
  assert.strictEqual(clampWidth(270, 300), 200);
  assert.strictEqual(maxWidth(undefined), 520);
  ok('on a narrow window the maximum is 60% of its width, never below the minimum');

  for (const bad of [null, undefined, '', '   ', 'abc', '12px', NaN, {}, [], true])
    assert.strictEqual(clampWidth(bad, 1400), 270, String(bad));
  assert.strictEqual(clampWidth('320', 1400), 320);
  assert.strictEqual(clampWidth(' 340 ', 1400), 340);
  assert.strictEqual(clampWidth('9999', 1400), 520);
  assert.strictEqual(clampWidth('10', 1400), 200);
  ok('saved values: garbage, null or missing give the default; a string number is used and clamped');

  assert.strictEqual(stepWidth(270, 'ArrowRight', false, 1400), 286);
  assert.strictEqual(stepWidth(270, 'ArrowLeft', false, 1400), 254);
  assert.strictEqual(stepWidth(270, 'ArrowRight', true, 1400), 334);
  assert.strictEqual(stepWidth(270, 'ArrowLeft', true, 1400), 206);
  assert.strictEqual(stepWidth(210, 'ArrowLeft', false, 1400), 200);
  assert.strictEqual(stepWidth(510, 'ArrowRight', true, 1400), 520);
  assert.strictEqual(stepWidth(400, 'Home', false, 1400), 200);
  assert.strictEqual(stepWidth(300, 'End', false, 1400), 520);
  assert.strictEqual(stepWidth(300, 'End', false, 700), 420);
  assert.strictEqual(stepWidth(300, 'ArrowRight', false, 500), 300);
  assert.strictEqual(stepWidth('junk', 'ArrowRight', false, 1400), 286);
  for (const k of ['ArrowUp', 'ArrowDown', 'Enter', 'a', 'Tab']) assert.strictEqual(stepWidth(300, k, false, 1400), null, k);
  ok('stepWidth: arrows move 16px (64px with Shift) within the limits, Home and End jump to min and max, other keys do nothing');
});
