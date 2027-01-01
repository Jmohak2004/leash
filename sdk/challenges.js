// The browser playground uses this in-memory implementation. Stores must claim
// the signature and the challenge together, even across concurrent verifiers.
export function memoryChallenges() {
  const open = new Map();
  const used = new Map();
  const matches = (reference, terms, now) => {
    const entry = open.get(reference);
    return entry?.terms === terms && entry.expires > now;
  };
  return {
    prune(now) {
      for (const [sig, expiry] of used) if (expiry <= now) used.delete(sig);
      for (const [ref, entry] of open) if (entry.expires <= now) open.delete(ref);
    },
    issue(reference, terms, expires, limit) {
      if (open.size >= limit || open.has(reference)) return false;
      open.set(reference, { terms, expires });
      return true;
    },
    matches,
    claim(reference, terms, signature, now, ttlMs) {
      if (!matches(reference, terms, now) || used.has(signature)) return false;
      used.set(signature, now + ttlMs);
      open.delete(reference);
      return true;
    },
  };
}
