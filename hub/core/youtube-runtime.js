'use strict';

const { accessSync, constants } = require('node:fs');
const { homedir } = require('node:os');
const { join } = require('node:path');

function binary() {
  if (process.env.YT_BIN) return process.env.YT_BIN;
  const local = [join(__dirname, '../bin/yt-dlp'), join(homedir(), 'ytv/bin/yt-dlp')];
  for (const candidate of local) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch (_) {
      // Other installations can supply yt-dlp on PATH or set YT_BIN explicitly.
    }
  }
  return 'yt-dlp';
}

module.exports = { binary: binary(), node: process.env.YT_JS || process.execPath };
