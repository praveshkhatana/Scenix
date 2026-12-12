'use strict';
/**
 * The one place the hub learns its own version.
 *
 * The release identity lives beside the repository; the environment may override it for a test rig.
 * Every consumer - the manifest, the health answer, the discovery banner - asks this module, so no
 * screen can carry a second copy that drifts from the release.
 */
const fs = require('fs');
const path = require('path');

function versionFileValue(field) {
  try {
    const txt = fs.readFileSync(path.join(__dirname, '..', '..', 'VERSION'), 'utf8');
    const m = new RegExp('^' + field + '=([^\\r\\n]*)', 'm').exec(txt);
    return m ? m[1].trim() : null;
  } catch (e) {
    return null;
  }
}

module.exports = {
  HUB_VERSION: process.env.HUB_VERSION || versionFileValue('hubVersion') || '0.1.10',
};
