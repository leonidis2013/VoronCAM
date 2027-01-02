/* What Klipper's error messages mean, in plain words, and what to do first. */
'use strict';
const LIST = [
  [/too many retries/i, 'The gantry did not get level within the allowed tries. Usually the nozzle or the probe has plastic on it, or the bed was not warmed through yet. Clean the nozzle and start again. If it keeps happening, check the Z belts and the probe accuracy.'],
  [/retries aborting|probed points range is increasing/i, 'Each leveling try made the gantry worse. Check that the Z motors and belts are in the right order and that none of them slips.'],
  [/move out of range/i, 'The print needs a place that the toolhead cannot reach. Move the parts toward the middle of the bed. Skew correction moves far away places by a few millimeters, so leave some room at the edge.'],
  [/must home axis first/i, 'Something moved before the printer was homed. The start macro must home first.'],
  [/not heating at expected rate|heater .* not heating/i, 'A heater did not get warm fast enough. Check the heater cartridge, its wires and the thermistor, and that the part fan does not blow on the heater block.'],
  [/adc out of range|thermistor/i, 'A temperature sensor gave an impossible value. A loose or broken thermistor wire is the usual cause.'],
  [/lost communication with mcu|timer too close|communication timeout/i, 'The Raspberry Pi and a control board lost each other. Look at the cable to the toolhead and its plugs first, then at the load and the power supply of the Pi.'],
  [/no trigger on .* after full movement/i, 'An endstop or the probe was not reached. Check its wire, and that nothing blocks the axis.'],
  [/endstop .* still triggered|probe triggered prior/i, 'An endstop or the probe was pressed before it should be. Look for plastic on the nozzle, and check the wire.'],
  [/samples exceed/i, 'The probe gave a different height each time. Clean the nozzle and the probe, and check that nothing on the toolhead is loose.'],
  [/extrude below minimum temp/i, 'The printer was asked to push filament while the hotend was cold.'],
  [/past the usable bed/i, 'A part lies outside the area that your start macro allows. Move it in the slicer.'],
  [/emergency stop|m112/i, 'Someone pressed the emergency stop.'],
];
const explain = (t) => { const m = LIST.find((x) => x[0].test(String(t || ''))); return m ? m[1] : ''; };
module.exports = { explain };
