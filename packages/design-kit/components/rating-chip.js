/* ==========================================================================
   packages/design-kit/components/rating-chip.js - one owner for chip
   semantics. The rating field carries two different facts: a numeric score
   an aggregator earned ("8.4") and a certification class an Indian stream
   cert issues ("U", "UA", "A"). Before r179 both hosts (the sc-card badge
   and the r178 hover preview) stamped a yellow IMDb tick on every string,
   so cert titles read as if IMDb had cast a vote on them. This module
   classifies once and both hosts defer to it; unknown strings earn no
   claim at all - plain text, no tick.
   ========================================================================== */

const SCORE_RE = /^\d{1,3}(\.\d+)?$/;
const CERT_RE = /^(u|ua|a|s|uacp\s?7\+?|u\/a(?:\s?13\+|\s?7\+)?)$/i;

export function ratingKind(text) {
  const t = String(text ?? '').trim();
  if (!t) return 'none';
  if (SCORE_RE.test(t)) return 'score';
  if (CERT_RE.test(t)) return 'cert';
  return 'text';
}

/* Returns { kind, nodes }: score -> [IMDb tick, " 8.4"]; cert -> [bordered
   tag]; anything else -> [plain text]. Hosts append the nodes and set their
   own modifier class from kind; the tag geometry lives in components.css
   (.sc-rating-tag) so both hosts paint identically. */
export function buildRatingChip(text) {
  const kind = ratingKind(text);
  const t = String(text ?? '').trim();
  if (kind === 'score') {
    const tick = document.createElement('i');
    tick.textContent = 'IMDb';
    return { kind, nodes: [tick, document.createTextNode(` ${t}`)] };
  }
  if (kind === 'cert') {
    const tag = document.createElement('span');
    tag.className = 'sc-rating-tag';
    tag.textContent = t.toUpperCase();
    return { kind, nodes: [tag] };
  }
  return { kind, nodes: [document.createTextNode(t)] };
}
