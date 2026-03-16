// src/utils/logger.js
// Structured, colorized logger for the pipeline

import chalk from 'chalk';

const LEVEL_ORDER = { debug: 0, info: 1, warn: 2, error: 3 };
const MIN_LEVEL = LEVEL_ORDER[process.env.LOG_LEVEL ?? 'info'] ?? 1;

const STAGE_COLORS = {
  1: chalk.cyan,
  2: chalk.blue,
  3: chalk.magenta,
  4: chalk.yellow,
  5: chalk.greenBright,
  6: chalk.green,
  7: chalk.redBright,   // Stage 7 (GPT-4o Mini) is the brain — highlight it
  8: chalk.red,
  9: chalk.white,
  10: chalk.bold.white,
};

function timestamp() {
  return chalk.gray(new Date().toISOString().substring(11, 23));
}

function stageTag(stage) {
  if (!stage) return '';
  const color = STAGE_COLORS[stage] ?? chalk.white;
  return color(`[S${stage}]`) + ' ';
}

function levelTag(level) {
  switch (level) {
    case 'debug': return chalk.gray('[DBG]');
    case 'info':  return chalk.blueBright('[INF]');
    case 'warn':  return chalk.yellow('[WRN]');
    case 'error': return chalk.red('[ERR]');
    default:      return chalk.white('[???]');
  }
}

function log(level, stage, message, data) {
  if (LEVEL_ORDER[level] < MIN_LEVEL) return;
  const parts = [timestamp(), levelTag(level), stageTag(stage), message];
  const out = parts.filter(Boolean).join(' ');
  if (level === 'error') {
    console.error(out);
    if (data) console.error(chalk.gray(JSON.stringify(data, null, 2)));
  } else {
    console.log(out);
    if (data && level === 'debug') console.log(chalk.gray(JSON.stringify(data, null, 2)));
  }
}

export const logger = {
  debug: (msg, data, stage) => log('debug', stage, msg, data),
  info:  (msg, data, stage) => log('info',  stage, msg, data),
  warn:  (msg, data, stage) => log('warn',  stage, msg, data),
  error: (msg, data, stage) => log('error', stage, msg, data),
  stage: (stageNum, msg, data) => log('info', stageNum, chalk.bold(msg), data),
};
