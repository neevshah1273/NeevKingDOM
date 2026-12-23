// Small pure helpers for the page (quoting, sidebar width), kept here so they can be tested in Node. The page loads this
// file at /ui.js; in Node it is required from test/ui.spec.js.
(function (root) {
  const clean = s => String(s == null ? '' : s).replace(/\r\n?/g, '\n');

  // The selected text as a '> ' quote block, then a blank line and the comment (if any).
  // Ends with that blank line when there is no comment, so a reply goes below the quote.
  function quoteBlock(text, comment) {
    const lines = clean(text).replace(/\s+$/, '').replace(/^\s*\n/, '').split('\n').map(l => l.replace(/\s+$/, ''));
    const note = clean(comment).trim();
    if (!lines.join('')) return note;
    return lines.map(l => (l ? '> ' + l : '>')).join('\n') + '\n\n' + note;
  }

  // Adds to what is already typed, never replacing it, with exactly one blank line between.
  function appendToDraft(draft, addition) {
    const before = clean(draft).replace(/\s+$/, ''), add = clean(addition);
    if (!add.trim()) return clean(draft);
    return before ? before + '\n\n' + add : add;
  }

  // Sidebar width (resizable on wider screens). The page saves it in localStorage, so anything may come back.
  const NAV_MIN = 200, NAV_MAX = 520, NAV_DEFAULT = 270, NAV_STEP = 16, NAV_BIG_STEP = 64;

  // The widest the sidebar may be: 520px, or 60% of a narrower window, but never below the minimum.
  function maxWidth(viewport) {
    const vw = Number(viewport);
    return Number.isFinite(vw) && vw > 0 ? Math.max(NAV_MIN, Math.min(NAV_MAX, Math.floor(vw * 0.6))) : NAV_MAX;
  }

  // A whole number of pixels between the minimum and maximum. Missing, empty or non-numeric values
  // (null, '', 'abc', NaN, objects) give the default; numeric strings such as '300' are accepted.
  function clampWidth(value, viewport) {
    const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
    const w = Number.isFinite(n) ? n : NAV_DEFAULT;
    return Math.round(Math.min(maxWidth(viewport), Math.max(NAV_MIN, w)));
  }

  // The width after a key on the resize handle, or null if the key does nothing.
  // Arrows move by 16px (64px with Shift); Home and End jump to the minimum and maximum.
  function stepWidth(current, key, shift, viewport) {
    const step = shift ? NAV_BIG_STEP : NAV_STEP, w = clampWidth(current, viewport);
    if (key === 'ArrowLeft') return clampWidth(w - step, viewport);
    if (key === 'ArrowRight') return clampWidth(w + step, viewport);
    if (key === 'Home') return NAV_MIN;
    if (key === 'End') return maxWidth(viewport);
    return null;
  }

  const api = { quoteBlock, appendToDraft, NAV_MIN, NAV_MAX, NAV_DEFAULT, NAV_STEP, NAV_BIG_STEP, maxWidth, clampWidth, stepWidth };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else Object.assign(root, api);
})(typeof window !== 'undefined' ? window : this);
