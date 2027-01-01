// Who is using the web version: the owner (password), a guest (optional password, or no password at all when the
// site is open) or a person with a code. The session is a signed cookie; passwords and codes are never stored.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const OWNER_DAYS = 180, GUEST_DAYS = 1, OPEN_DAYS = 180;
const MIN = 12;
const COOKIE = '__Host-charts';
const MAX_FAILS = 8;
const LOCK_MS = 15 * 60_000;
const SESSION = /^(?:(g|o|a[0-9a-f]{32})\.)?(\d{1,16})\.([\w-]+)$/; // no mark: the owner
const sha = s => createHash('sha256').update(s).digest();

// Why a guest password cannot be used, or null when it is fine.
export function guestProblem(password, guestPassword) {
  if (guestPassword.length < MIN) return `GUEST_PASSWORD needs at least ${MIN} characters`;
  return guestPassword === password ? 'GUEST_PASSWORD must be different from APP_PASSWORD' : null;
}

export function createAuth({ password, guestPassword = '', open = false, secret, store, now = Date.now }) {
  if (!password || password.length < MIN) throw new Error(`APP_PASSWORD must be set with at least ${MIN} characters`);
  // Changing a password ends the sessions that used it. A bad guest password only turns guests off.
  const signer = (kind, pw) => { const key = sha(`${kind}|${pw}|${secret}`); return text => createHmac('sha256', key).update(String(text)).digest('base64url'); };
  const same = (a, b) => timingSafeEqual(sha(a), sha(b));
  const guests = guestPassword && !guestProblem(password, guestPassword);
  const signOwner = signer('charts', password), signGuest = guests ? signer('charts-guest', guestPassword) : null;
  // These end when the site is no longer open, but not when a password changes.
  const signOpen = open ? signer('charts-open', '') : null, signAccount = open ? signer('charts-account', '') : null;

  function session(mark, days, sign) {
    const exp = now() + days * 86400_000;
    return `${COOKIE}=${mark && mark + '.'}${exp}.${sign(mark[0] === 'a' ? `${mark}.${exp}` : exp)}; Path=/; Max-Age=${days * 86400}; Secure; HttpOnly; SameSite=Lax`;
  }

  return {
    // { role: 'owner' }, { role: 'guest' }, { role: 'account', acc } or null.
    check(cookieHeader) {
      const raw = (cookieHeader ?? '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
      const [, mark = '', exp, sig] = SESSION.exec(raw ?? '') ?? [];
      if (!exp || Number(exp) <= now()) return null;
      if (mark[0] === 'a') return signAccount && same(sig, signAccount(`${mark}.${exp}`)) ? { role: 'account', acc: mark.slice(1) } : null;
      const sign = { '': signOwner, g: signGuest, o: signOpen }[mark];
      return sign && same(sig, sign(exp)) ? { role: mark ? 'guest' : 'owner' } : null;
    },
    openSession: () => session('o', OPEN_DAYS, signOpen),
    accountSession: acc => session('a' + acc, OWNER_DAYS, signAccount),

    // The guest password is meant to be shared, so it does not count as an attempt and cannot reset the count.
    // Returns the cookie, or null for a wrong password. Too many attempts from one address lock it for 15 minutes.
    async login(given, ip) {
      if (guests && typeof given === 'string' && same(given, guestPassword)) return { cookie: session('g', GUEST_DAYS, signGuest) };
      const k = 'login:' + createHash('sha256').update(ip || 'unknown').digest('hex').slice(0, 24);
      const saved = JSON.parse(await store.meta(k) ?? '{"n":0,"at":0}');
      const fails = now() - saved.at < LOCK_MS ? saved.n : 0;
      if (fails >= MAX_FAILS) return { locked: true };
      // Count the attempt before checking, so parallel attempts cannot slip through.
      await store.setMeta(k, JSON.stringify({ n: fails + 1, at: now() }));
      if (typeof given !== 'string' || !same(given, password)) return { cookie: null };
      await store.deleteMeta(k);
      return { cookie: session('', OWNER_DAYS, signOwner) };
    },
    logout: () => `${COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax`,
  };
}
