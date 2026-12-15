import { keywordHits, chapterFor } from './topicHints.js';
// Obsidian vault <-> local FTS index. Markdown files stay authoritative; the index is disposable.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { tx } from '../db.js';

export function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!m) return { data: {}, body: text };
  const data = {};
  let key = null;
  for (const line of m[1].split(/\r?\n/)) {
    const li = /^\s+-\s+(.*)$/.exec(line);
    if (li && key) { (data[key] ||= []).push(unq(li[1])); continue; }
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    key = kv[1];
    const v = kv[2].trim();
    if (v === '') data[key] = [];
    else if (v.startsWith('[') && v.endsWith(']')) data[key] = v.slice(1, -1).split(',').map(s => unq(s.trim())).filter(Boolean);
    else data[key] = unq(v);
  }
  return { data, body: text.slice(m[0].length) };
}
const unq = s => s.replace(/^["']|["']$/g, '');

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p); else if (e.name.endsWith('.md')) yield p;
  }
}

/** Incremental: only re-indexes files whose content hash changed; drops deleted files. */
export function indexVault(db, vaultDir) {
  if (!vaultDir || !fs.existsSync(vaultDir)) throw new Error(`vault not found: ${vaultDir}`);
  const seen = new Set(); let changed = 0;
  tx(db, () => {
    const get = db.prepare('SELECT hash FROM vault_note WHERE path=?');
    for (const abs of walk(vaultDir)) {
      const rel = path.relative(vaultDir, abs).split(path.sep).join('/');
      if (rel.startsWith('Templates/') || rel.startsWith('MCAT Ascend Sync/')) continue;
      seen.add(rel);
      const text = fs.readFileSync(abs, 'utf8');
      const hash = crypto.createHash('sha1').update(text).digest('hex');
      if (get.get(rel)?.hash === hash) continue;
      const { data, body } = parseFrontmatter(text);
      const title = data.title || /^#\s+(.+)$/m.exec(body)?.[1] || path.basename(rel, '.md');
      const links = [...body.matchAll(/\[\[([^\]|#]+)/g)].map(x => x[1].trim());
      db.prepare(`INSERT INTO vault_note(path,id,title,subject,topic,knowledge_type,verification,aamc,links,hash,mtime,indexed_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,datetime('now'))
        ON CONFLICT(path) DO UPDATE SET id=excluded.id,title=excluded.title,subject=excluded.subject,topic=excluded.topic,knowledge_type=excluded.knowledge_type,
        verification=excluded.verification,aamc=excluded.aamc,links=excluded.links,hash=excluded.hash,mtime=excluded.mtime,indexed_at=excluded.indexed_at`)
        .run(rel, data.id || null, title, data.subject || null, data.topic || null, data.knowledge_type || null, data.verification || 'unverified',
          [].concat(data.aamc || []).join(','), JSON.stringify(links), hash, fs.statSync(abs).mtimeMs);
      db.prepare('DELETE FROM vault_fts WHERE path=?').run(rel);
      db.prepare('INSERT INTO vault_fts(path,title,body) VALUES (?,?,?)').run(rel, title, body);
      if (data.concept) db.prepare("UPDATE concept SET vault_path=?, verification=? WHERE id=?").run(rel, data.verification === 'verified' ? 'verified' : 'drafted', data.concept);
      changed++;
    }
    for (const { path: p } of db.prepare('SELECT path FROM vault_note').all()) if (!seen.has(p)) {
      db.prepare('DELETE FROM vault_note WHERE path=?').run(p); db.prepare('DELETE FROM vault_fts WHERE path=?').run(p);
    }
  });
  return { indexed: seen.size, changed };
}

export function searchVault(db, q, limit = 5) {
  const terms = String(q).toLowerCase().match(/[a-z0-9]{2,}/g) || [];
  const stop = new Set(['the', 'is', 'a', 'an', 'of', 'and', 'or', 'to', 'in', 'why', 'what', 'how', 'does', 'do', 'isn', 'this', 'that', 'it', 'for', 'on', 'with', 'are', 'be', 'not', 'can', 'my', 'me', 'explain', 'eli5']);
  const use = terms.filter(t => !stop.has(t));
  if (!use.length) return [];
  const match = use.map(t => `"${t}"*`).join(' OR ');
  return db.prepare(`SELECT f.path, n.title, n.verification, n.subject, snippet(vault_fts, 2, '«', '»', ' … ', 24) snippet, bm25(vault_fts, 0, 8, 1) score
    FROM vault_fts f JOIN vault_note n ON n.path=f.path WHERE vault_fts MATCH ? ORDER BY score LIMIT ?`).all(match, limit);
}

export function readNote(vaultDir, rel) {
  const abs = path.resolve(vaultDir, rel);
  if (!abs.startsWith(path.resolve(vaultDir) + path.sep)) throw new Error('path escapes vault');
  return fs.readFileSync(abs, 'utf8');
}

/** Write a new note; refuses to overwrite an existing file (never silently clobber manual notes). */
export function writeNewNote(vaultDir, rel, content) {
  const abs = path.resolve(vaultDir, rel);
  if (!abs.startsWith(path.resolve(vaultDir) + path.sep) || !abs.endsWith('.md')) throw new Error('invalid note path');
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, { flag: 'wx' });
  return rel;
}

export function coverage(db) {
  return db.prepare(`SELECT t.section, t.id topic, t.name, count(c.id) concepts, sum(c.verification='verified') verified, sum(c.verification='drafted') drafted
    FROM topic t LEFT JOIN concept c ON c.topic_id=t.id GROUP BY t.id ORDER BY t.section, t.id`).all();
}

/** Copy starter notes into a vault; never overwrites existing files. Returns count added. */
export function seedVault(vaultDir, files) {
  let n = 0;
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.resolve(vaultDir, rel);
    if (!abs.startsWith(path.resolve(vaultDir) + path.sep) || fs.existsSync(abs)) continue;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, { flag: 'wx' }); n++;
  }
  return n;
}

/** Guess curriculum concepts for a block of page text: exact concept-name mentions, plus vault notes that match. */
export function guessConcepts(db, text, limit = 3) {
  const t = String(text || '').toLowerCase().slice(0, 8000);
  if (t.length < 20) return [];
  const score = new Map();
  const add = (id, s) => score.set(id, (score.get(id) || 0) + s);
  const stem = w => w.replace(/(ations?|ions?|ors?|ers?|ing|ed|ies|es|s|ic|al)$/, '').slice(0, 6);
  const STOP = new Set(['and', 'the', 'of', 'to', 'in', 'its', 'their', 'with', 'from', 'for', 'system', 'systems', 'structure', 'function', 'types', 'basic']);
  const textStems = new Set((t.match(/[a-z][a-z0-9-]{2,}/g) || []).map(stem));
  for (const c of db.prepare('SELECT id, name FROM concept').all()) {
    const n = c.name.toLowerCase().replace(/\s*\(.*?\)/g, '').replace(/[:,]/g, '');
    if (n.length > 4 && t.includes(n)) { add(c.id, 5); continue; }
    // the concept's own name words, matched by stem ("inhibitor" ~ "inhibition"): strongest signal short of an exact phrase
    const words = (n.match(/[a-z][a-z0-9-]{2,}/g) || []).filter(w => !STOP.has(w));
    if (!words.length) continue;
    const hit = words.filter(w => textStems.has(stem(w))).length / words.length;
    if (hit === 1) add(c.id, 3.5 + Math.min(words.length, 3) * 0.3); else if (hit >= 0.5 && words.length >= 2) add(c.id, 1.2 * hit);
  }
  // keyword cues (half-life, capacitor, buffer...) outweigh loose name overlap
  for (const [id, n] of Object.entries(keywordHits(t))) add(id, 2.5 + Math.min(n, 6) * 1.2);
  const words = (t.match(/[a-z][a-z0-9-]{3,}/g) || []).slice(0, 400);
  const freq = {}; for (const w of words) freq[w] = (freq[w] || 0) + 1;
  const top = Object.entries(freq).sort((a, b) => b[1] - a[1]).slice(0, 14).map(([w]) => w).join(' ');
  searchVault(db, top, 6).forEach((h, i) => {
    const c = db.prepare('SELECT id FROM concept WHERE vault_path=?').get(h.path);
    if (c) add(c.id, 3 - i * 0.4);
  });
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit)
    .map(([id, sc]) => db.prepare('SELECT id, name, topic_id, subject_id FROM concept WHERE id=?').get(id)).filter(Boolean)
    .map((c, i, a) => ({ ...c, ...chapterFor(c), score: Math.round(score.get(c.id) * 10) / 10 }));
}
