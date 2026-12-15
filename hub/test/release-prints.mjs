/**
 * Stated-only parser gate for the Quality sheet's release tags: every sample below is a release name a
 * scene or addon would actually emit, and each expectation is what the menu is allowed to claim about it.
 * Run with: node hub/test/release-prints.mjs
 */
import { releasePrints, releaseLooksStretched } from '../web/js/format.js';

const CASES = [
  ['Toy.Story.1995.1080p.BluRay.x264-YIFY', ['Blu-ray', 'H.264'], false],
  ['Chennai.Express.2023.2160p.WEB-DL.HEVC.DV HDR.mkv', ['WEB-DL', 'HEVC', 'Dolby Vision'], false],
  ['some.cam.telesync.xvid.bin', ['CAM'], false],
  ['Big.Buck.2024.HDTV.x264', ['HDTV', 'H.264'], false],
  ['Remux.1080p.AVC', ['Remux', 'H.264'], false],
  ['upscaled.fake.60fps.x265', ['HEVC'], true],
  ['plain.adaptive.stream', [], false],
];

let failed = 0;
for (const [name, prints, stretched] of CASES) {
  const got = releasePrints(name);
  const gotStretch = releaseLooksStretched(name);
  const same = JSON.stringify(got) === JSON.stringify(prints) && gotStretch === stretched;
  if (!same) failed += 1;
  console.log((same ? 'ok   ' : 'FAIL ') + name + ' -> ' + JSON.stringify(got) + ' stretched=' + gotStretch);
}
if (failed) {
  console.error(failed + ' case(s) disagree with the sheet contract');
  process.exit(1);
}
console.log('all ' + CASES.length + ' cases agree');