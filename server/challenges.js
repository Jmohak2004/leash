import { DatabaseSync } from 'node:sqlite';

// One row per quote. A unique signature and a conditional UPDATE make the
// transition from pending to claimed atomic across local server processes.
export function sqliteChallenges(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS challenges (
      reference TEXT PRIMARY KEY,
      terms TEXT NOT NULL,
      expires INTEGER NOT NULL,
      signature TEXT UNIQUE
    ) STRICT;
    CREATE INDEX IF NOT EXISTS expiry ON challenges(expires);
    CREATE INDEX IF NOT EXISTS pending ON challenges(signature) WHERE signature IS NULL;
  `);
  const prune = db.prepare('DELETE FROM challenges WHERE expires <= ?');
  const issue = db.prepare(`
    INSERT OR IGNORE INTO challenges(reference, terms, expires)
    SELECT ?, ?, ? WHERE (SELECT count(*) FROM challenges WHERE signature IS NULL) < ?
  `);
  const matches = db.prepare(`
    SELECT 1 FROM challenges WHERE reference = ? AND terms = ? AND expires > ? AND signature IS NULL
  `);
  const claim = db.prepare(`
    UPDATE OR IGNORE challenges SET signature = ?, expires = ?
    WHERE reference = ? AND terms = ? AND expires > ? AND signature IS NULL
  `);
  return {
    prune: now => prune.run(now),
    issue: (...args) => issue.run(...args).changes === 1,
    matches: (...args) => Boolean(matches.get(...args)),
    claim: (ref, terms, signature, now, ttlMs) =>
      claim.run(signature, now + ttlMs, ref, terms, now).changes === 1,
    close: () => db.close(),
  };
}
