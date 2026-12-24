const ACCOUNT_ATTEMPTS = 20;
const DEVICE_ATTEMPTS = 10;
const CODE_ATTEMPTS = 10;
const MAILBOX_REQUESTS = 10;
const WINDOW_MS = 15 * 60_000;
const UNKNOWN_EMAIL_CAPACITY = 5_000;

/** Reserve before hashing so concurrent requests count against the same budget. */
function attemptBudget(max: number, capacity = Infinity) {
  const attempts = new Map<string, number[]>();
  let sweepAt = 0;

  return (key: string): (() => void) | undefined => {
    const now = Date.now();
    const cutoff = now - WINDOW_MS;
    if (now >= sweepAt) {
      for (const [id, times] of attempts) if (times.at(-1)! <= cutoff) attempts.delete(id);
      sweepAt = now + WINDOW_MS;
    }

    const existing = attempts.get(key);
    const times = existing ?? [];
    while (times.length && times[0]! <= cutoff) times.shift();
    if (times.length >= max) return;
    if (!existing) {
      if (attempts.size >= capacity) attempts.delete(attempts.keys().next().value!);
      attempts.set(key, times);
    }
    times.push(now);

    return () => {
      const index = times.indexOf(now);
      if (index >= 0) times.splice(index, 1);
      if (!times.length && attempts.get(key) === times) attempts.delete(key);
    };
  };
}

export function passwordAttemptLimiter() {
  const accounts = attemptBudget(ACCOUNT_ATTEMPTS);
  const addresses = attemptBudget(ACCOUNT_ATTEMPTS);
  const devices = attemptBudget(DEVICE_ATTEMPTS);
  // Unknown addresses get the same threshold, in a separate cache so spraying cannot evict real accounts' budgets.
  const unknownEmails = attemptBudget(ACCOUNT_ATTEMPTS, UNKNOWN_EMAIL_CAPACITY);

  return (ip: string, email: string, userId?: string, device?: string): (() => void) | undefined => {
    if (!userId) return unknownEmails(email);
    const releaseTarget = device ? devices(device) : accounts(userId);
    if (!releaseTarget) return;
    const releaseAddress = addresses(`${ip}\0${email}`);
    if (!releaseAddress) {
      releaseTarget();
      return;
    }
    return () => {
      releaseTarget();
      releaseAddress();
    };
  };
}

const shared = new WeakMap<object, ReturnType<typeof passwordAttemptLimiter>>();
const sharedCodes = new WeakMap<object, (userId: string) => (() => void) | undefined>();

/**
 * One budget per server, keyed by its database handle. The browser login and the iPad's password sign-in draw from
 * it together, so a second endpoint never doubles the guesses allowed against an account.
 */
export function sharedPasswordAttempts(owner: object) {
  let limiter = shared.get(owner);
  if (!limiter) shared.set(owner, (limiter = passwordAttemptLimiter()));
  return limiter;
}

/**
 * Wrong two-factor codes per account, across the browser and the iPad: 10 in 15 minutes, then both refuse further codes
 * until the window passes. A challenge allows five tries, and knowing the password gives new challenges, so without this
 * the code could be guessed one challenge after another. Reserve before checking the code; release when it is right.
 */
export function sharedTwoFactorAttempts(owner: object) {
  let limiter = sharedCodes.get(owner);
  if (!limiter) sharedCodes.set(owner, (limiter = attemptBudget(CODE_ATTEMPTS)));
  return limiter;
}

/** Requests per account to confirm its address through single sign-on: each can send a message. Abandoned ones count too. */
export const mailboxRequestLimiter = () => attemptBudget(MAILBOX_REQUESTS);
