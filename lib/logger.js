import winston from 'winston';
import path from 'path';
import { settings } from './settings.js';

const { combine, timestamp, printf, errors } = winston.format;

const logFormat = printf(({ level, message, timestamp: ts, component, stack }) => {
  const comp = component ? `[${component}] ` : '';
  return `${ts} ${level}: ${comp}${stack || message}`;
});

// The console (pm2 logs, logs/refresh.log): a warn line is all yellow and
// an error line is all bold red, so they are easy to see; an info line is
// plain with a green level word. logs/combined.log stays plain text:
// tools/board-status.js reads it. NO_COLOR turns the colours off.
const LINE_COLOR = { warn: '\x1b[33m', error: '\x1b[1;31m' };
const RESET = '\x1b[0m';
export function consoleLine({ level, message, timestamp: ts, component, stack }, color = !process.env.NO_COLOR) {
  const comp = component ? `[${component}] ` : '';
  const body = `${comp}${stack || message}`;
  if (!color) return `${ts} ${level}: ${body}`;
  if (LINE_COLOR[level]) return `${LINE_COLOR[level]}${ts} ${level}: ${body}${RESET}`;
  if (level === 'info') return `${ts} \x1b[32minfo${RESET}: ${body}`;
  return `${ts} ${level}: ${body}`;
}

// Under Jest (JEST_WORKER_ID) the logger writes to the console only: a test
// must never add lines to the live logs (test/setup/live-guard.cjs).
const UNDER_TEST = Boolean(process.env.JEST_WORKER_ID);

export function createLogger(component = 'app') {
  return winston.createLogger({
    level: settings.logging.level,
    defaultMeta: { component },
    format: combine(timestamp(), errors({ stack: true }), logFormat),
    transports: [
      new winston.transports.Console({
        format: combine(timestamp(), errors({ stack: true }), printf((info) => consoleLine(info))),
      }),
      ...(UNDER_TEST ? [] : [
        new winston.transports.File({
          filename: path.join('logs', 'combined.log'),
          maxsize: 10 * 1024 * 1024,
          maxFiles: 5,
        }),
        new winston.transports.File({
          filename: path.join('logs', 'error.log'),
          level: 'error',
          maxsize: 10 * 1024 * 1024,
          maxFiles: 5,
        }),
      ]),
    ],
  });
}

export default createLogger('app');
