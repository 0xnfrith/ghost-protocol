// Versions of GHOST Protocol, x.y.z, and which of two is higher.
export const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;
const PRE = /^(\d+)\.(\d+)\.(\d+)-/;

/** Compares x.y.z versions; a pre-release (x.y.z-…) sorts just before its x.y.z. Anything else counts as lower than a version, and as equal to its like. */
export function cmp(a, b) {
  const pa = a.match(STABLE) || a.match(PRE);
  const pb = b.match(STABLE) || b.match(PRE);
  if (!pa || !pb) return pa ? 1 : pb ? -1 : 0;
  for (let i = 1; i <= 3; i++) if (+pa[i] !== +pb[i]) return +pa[i] - +pb[i];
  return (STABLE.test(a) ? 1 : 0) - (STABLE.test(b) ? 1 : 0);
}
