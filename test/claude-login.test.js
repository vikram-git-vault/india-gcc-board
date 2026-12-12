import { loginState, loginMessage, isLoginError } from '../lib/claude-login.js';

const NOW = Date.parse('2026-12-12T00:00:00Z');
const auth = (expires, loggedIn = true) => ({ loggedIn, loginExpiresAt: expires });

describe('loginState', () => {
  test('more than warnDays left is ok', () => {
    const s = loginState(auth('2027-01-09T23:03:03Z'), { now: NOW, warnDays: 3 });
    expect(s).toMatchObject({ state: 'ok', loggedIn: true, daysLeft: 28 });
    expect(loginMessage(s)).toBe('');
  });
  test('warnDays or less left is expiring', () => {
    const s = loginState(auth('2026-12-14T12:00:00Z'), { now: NOW, warnDays: 3 });
    expect(s).toMatchObject({ state: 'expiring', daysLeft: 2 });
    expect(loginMessage(s)).toContain('expires in 2 days');
    expect(loginMessage(loginState(auth('2026-12-12T05:00:00Z'), { now: NOW }))).toContain('in less than 1 day');
  });
  test('a past date or no login is expired', () => {
    expect(loginState(auth('2026-12-11T00:00:00Z'), { now: NOW }).state).toBe('expired');
    const s = loginState(auth(null, false), { now: NOW });
    expect(s.state).toBe('expired');
    expect(loginMessage(s)).toContain('claude auth login');
  });
  test('logged in with no date is ok; no output is unknown', () => {
    expect(loginState(auth(null), { now: NOW }).state).toBe('ok');
    expect(loginState(null, { now: NOW })).toMatchObject({ state: 'unknown', loggedIn: null });
  });
});

describe('isLoginError', () => {
  test('finds the login errors of claude', () => {
    expect(isLoginError('claude exited with 1: this login reached its time limit and cannot be renewed. Run `claude auth login`')).toBe(true);
    expect(isLoginError('Not logged in · Please run /login')).toBe(true);
    expect(isLoginError('the Claude call took more than 15 minutes (claude stopped)')).toBe(false);
    expect(isLoginError(undefined)).toBe(false);
  });
});

