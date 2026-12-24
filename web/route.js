// Hash routing, kept apart from app.js so it can be unit-tested. "topic/<id>" carries a parameter; every other hash is a view name as before.
export function parseRoute(hash) {
  const s = String(hash || '').replace(/^#/, '');
  const m = /^topic\/([A-Za-z0-9]+)$/.exec(s);
  return m ? { view: 'topic', param: m[1] } : { view: s, param: null };
}
