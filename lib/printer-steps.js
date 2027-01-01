/*
 * Tuning the printer itself, in the order of Voron's own documentation: the startup guide for the V2
 * (docs.vorondesign.com/build/startup) and then Secondary Printer Tuning (docs.vorondesign.com/tuning).
 * The frame and the belts come first, because everything after them depends on them.
 */
'use strict';
const path = require('path');
const { writeAtomic, readJson } = require('./store');
const V = 'Voron', K = 'Klipper';
const STEPS = [
  { key: 'square', name: 'Gantry squaring', by: V, about: 'The gantry must move freely and sit square in the frame. Nothing after this can make up for a racked gantry.', how: ['Follow Voron\'s V2 gantry squaring instructions.', 'With the motors off, the toolhead moves to all four corners with the same light force.'], again: 'After work on the frame, the rails or the belts' },
  { key: 'belts', name: 'Belt tension', by: V, about: 'Both A/B belts must be equally tight.', how: ['A/B belts: move the gantry forward until the idlers are 150 mm apart, pluck that length and measure the tone with a phone app. About 110 Hz is the target. Tightening one also tightens the other, so go back and forth.', 'Z belts: also a length of 150 mm. About 140 Hz is a starting point.'], fields: [['a', 'A belt', 'Hz'], ['b', 'B belt', 'Hz'], ['z', 'Z belts', 'Hz']], again: 'Every few months, and after work on the belts' },
  { key: 'probe', name: 'Probe accuracy', by: V, about: 'Leveling, Z offset and mesh are only as good as the probe.', how: ['Home and level, move to the middle of the bed, and run the command.', 'The standard deviation must be below 0.003 mm, and the values must not drift up or down. Do it cold first, then with the bed at 100 °C and the hotend at 150 °C.'], cmd: 'PROBE_ACCURACY', fields: [['sd', 'Standard deviation', 'mm']], good: ['sd', 0.003], again: 'After work on the toolhead' },
  { key: 'pidbed', name: 'Bed PID', by: V, about: 'Keeps the bed temperature steady.', how: ['Move the nozzle 5 to 10 mm above the middle of the bed. It takes about 10 minutes.', 'Voron uses 100 °C. Another temperature that you print with more often is fine too.'], cmd: 'PID_CALIBRATE HEATER=heater_bed TARGET=100\nSAVE_CONFIG', fields: [['t', 'Target', '°C']], again: 'After changing the heater or the bed' },
  { key: 'pidhot', name: 'Hotend PID', by: V, about: 'Keeps the nozzle temperature steady, also with the fan on.', how: ['Part fan at 25 %, then run the command. It takes about 5 minutes.', 'Voron uses 245 °C. Use what you print with most.'], cmd: 'M106 S64\nPID_CALIBRATE HEATER=extruder TARGET=245\nSAVE_CONFIG', fields: [['t', 'Target', '°C']], again: 'After changing the nozzle, the heater, the sensor or the silicone sock' },
  { key: 'qgl', name: 'Gantry leveling', by: V, about: 'Makes the gantry parallel to the bed.', how: ['Warm: bed at 100 °C and hotend at 150 °C, until PROBE_ACCURACY is steady. Then run the command.', 'The adjustments must get smaller with every try.'], cmd: 'G28\nQUAD_GANTRY_LEVEL', fields: [['r', 'Range after', 'mm']], again: 'It runs before every print. Here you check that it settles' },
  { key: 'zoff', name: 'Z offset', by: V, about: 'The height of the nozzle over the bed for every print.', how: ['Home, move to the middle, run the command, and lower the nozzle with TESTZ Z=-0.1 until a sheet of paper drags lightly. Then ACCEPT and SAVE_CONFIG.', 'For the fine adjustment, use the First layer height test under Filament tuning.'], cmd: 'G28\nPROBE_CALIBRATE', fields: [['z', 'Probe z_offset', 'mm']], again: 'After changing the nozzle, the probe or the build plate' },
  { key: 'esteps', name: 'Extruder calibration', by: V, about: 'When the printer feeds 100 mm of filament, 100 mm must go in. Do this before any flow test.', how: ['Hotend at printing temperature. Mark the filament 120 mm above the extruder, feed 50 mm twice at 1 mm/s, and measure what is left.', 'New rotation_distance = old one × measured length ÷ 100 mm. Good is 99.5 to 100.5 mm.'], cmd: 'M83\nG1 E50 F60\nG1 E50 F60', fields: [['mm', 'Length fed', 'mm'], ['rd', 'rotation_distance', 'mm']], again: 'After work on the extruder' },
  { key: 'mesh', name: 'Bed mesh', by: V, about: 'Evens out the shape of the bed. Always after homing and gantry leveling, with the bed hot.', how: ['Heat soak first. 5 × 5 points are enough for any Voron.', 'Read the variance, not the colors. Below 0.05 mm a mesh hardly matters. Make a new one before every print and do not reuse old ones.'], cmd: 'BED_MESH_CALIBRATE', fields: [['r', 'Variance', 'mm']], again: 'It runs before every print. Here you check the number' },
  { key: 'shaper', name: 'Input shaper', by: V + ', ' + K, about: 'Takes out the ripples beside corners. The belts must be right first.', how: ['Needs an accelerometer. Without one, print Klipper\'s ringing tower and measure the ripples.', 'Write down the frequency and the suggested max_accel of each axis.'], cmd: 'SHAPER_CALIBRATE\nSAVE_CONFIG', fields: [['x', 'X', 'Hz'], ['y', 'Y', 'Hz'], ['a', 'max_accel', 'mm/s²']], again: 'After work on the belts or the toolhead' },
  { key: 'skew', name: 'Skew', by: K, about: 'Makes right angles right. Only after the gantry is square: this corrects a small rest, not a crooked frame.', how: ['Print a skew test such as the Califlower or Calilantern, or Klipper\'s own, and measure the diagonals with a caliper.', 'Enter AC, BD and AD with SET_SKEW and save the profile. Check that PRINT_START loads it.'], cmd: 'SET_SKEW XY=<AC>,<BD>,<AD>\nSKEW_PROFILE SAVE=my_skew\nSAVE_CONFIG', fields: [['ac', 'AC', 'mm'], ['bd', 'BD', 'mm'], ['ad', 'AD', 'mm']], again: 'After squaring the gantry' },
];
function open(dir) {
  const file = path.join(dir, 'printer-steps.json'); let d = readJson(file, {});
  return {
    view: () => ({ steps: STEPS, done: d }),
    /** values: { field: number or '' }. done false takes the step back. */
    set(key, b) {
      const s = STEPS.find((x) => x.key === key); if (!s) throw new Error('Unknown step'); if (b.done === false) { delete d[key]; writeAtomic(file, JSON.stringify(d)); return; }
      const v = {}; for (const [k, n] of s.fields || []) { const x = b.values && b.values[k]; if (x === '' || x == null) continue; const q = Number(x); if (!Number.isFinite(q) || Math.abs(q) > 1e6) throw new Error(n + ' must be a number'); v[k] = q; }
      d[key] = { at: Date.now(), v, note: String(b.note || '').replace(/\s+/g, ' ').trim().slice(0, 300) }; writeAtomic(file, JSON.stringify(d));
    },
  };
}
module.exports = { open, STEPS };
