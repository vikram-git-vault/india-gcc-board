import { consoleLine } from '../lib/logger.js';

const line = (level) => ({ level, message: 'msg', timestamp: 'T', component: 'server' });

describe('consoleLine', () => {
  test('warn is all yellow, error all bold red, info has a green level word', () => {
    expect(consoleLine(line('warn'), true)).toBe('\x1b[33mT warn: [server] msg\x1b[0m');
    expect(consoleLine(line('error'), true)).toBe('\x1b[1;31mT error: [server] msg\x1b[0m');
    expect(consoleLine(line('info'), true)).toBe('T \x1b[32minfo\x1b[0m: [server] msg');
  });
  test('no colour when colour is off', () => {
    expect(consoleLine(line('error'), false)).toBe('T error: [server] msg');
  });
});
