// The Claude Code login that scoring (autoscore.js) and career-ops
// (tailor.js) use. A claude.ai login has a time limit; after it, every
// `claude -p` call fails and the board scores nothing (2026-12-12).
// server.js reads `claude auth status --json` at start and before each
// refresh; from claude_login.warn_days before the limit it writes an
// alert to the log and the board shows a warning. docs/SETUP.md §6.
import { execFile } from 'child_process';
import { CLAUDE_BIN } from './models.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// The error text of a `claude` call that failed because of the login.
const LOGIN_ERROR = /login reached its time limit|claude auth login|not logged in|please run \/login|oauth token (has )?expired|invalid api key/i;

export function isLoginError(text) {
  return LOGIN_ERROR.test(String(text || ''));
}

// auth: the JSON of `claude auth status --json`, or null when it did not
// run. Returns { state, loggedIn, expiresAt, daysLeft, checkedAt }.
// state: 'ok', 'expiring' (warnDays or less left), 'expired', 'unknown'.
export function loginState(auth, { now = Date.now(), warnDays = 3 } = {}) {
  const checkedAt = new Date(now).toISOString();
  if (!auth || typeof auth !== 'object') {
    return { state: 'unknown', loggedIn: null, expiresAt: null, daysLeft: null, checkedAt };
  }
  const expiresAt = auth.loginExpiresAt || null;
  const ms = expiresAt ? Date.parse(expiresAt) - now : NaN;
  const daysLeft = Number.isFinite(ms) ? Math.floor(ms / DAY_MS) : null;
  let state = 'ok';
  if (!auth.loggedIn || (Number.isFinite(ms) && ms <= 0)) state = 'expired';
  else if (Number.isFinite(ms) && ms <= warnDays * DAY_MS) state = 'expiring';
  return { state, loggedIn: Boolean(auth.loggedIn), expiresAt, daysLeft, checkedAt };
}

// One line for the server log and the macOS notification.
export function loginMessage(login) {
  if (!login) return '';
  if (login.state === 'expired') {
    return 'The Claude Code login has expired. Scoring and career-ops stop until you sign in again: run "claude auth login" in Terminal.';
  }
  if (login.state === 'expiring') {
    const when = login.daysLeft < 1 ? 'in less than 1 day' : `in ${login.daysLeft} day${login.daysLeft === 1 ? '' : 's'}`;
    return `The Claude Code login expires ${when} (${login.expiresAt}). Run "claude auth login" in Terminal before then.`;
  }
  return '';
}

// Never rejects: null when `claude auth status` fails or its output is
// not JSON.
export function readClaudeAuth({ bin = CLAUDE_BIN, timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    execFile(bin, ['auth', 'status', '--json'], { timeout: timeoutMs }, (_err, stdout) => {
      try { resolve(JSON.parse(String(stdout))); } catch { resolve(null); }
    });
  });
}

// A macOS notification. Does nothing on other systems; never throws.
export function notifyMac(title, message) {
  if (process.platform !== 'darwin') return;
  const q = (s) => `"${String(s).replace(/["\\]/g, '\\$&')}"`;
  execFile('osascript', ['-e', `display notification ${q(message)} with title ${q(title)}`], () => {});
}
