import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HoldType, ZoneMode } from '../src/const.ts';
import {
  HK,
  LIMITS,
  cToF,
  currentHeatingCooling,
  fToC,
  isHeld,
  setpointsForTarget,
  targetTempF,
  validTargetModes,
  zoneDisplayName,
} from '../src/mapping.ts';
import { applyEvent, newState, newZone } from '../src/state.ts';

const zone = (over: Partial<ReturnType<typeof newZone>> = {}) => ({
  ...newZone('1'),
  heatSetpoint: '68',
  coolSetpoint: '76',
  ...over,
});

describe('temperature conversion', () => {
  it('round-trips every whole °F the thermostat supports', () => {
    for (let f = 40; f <= 99; f++) {
      assert.equal(cToF(fToC(f)), f);
    }
  });

  it('current-temperature limits are HomeKit\'s -20..60 °C, not 60 °F', () => {
    assert.equal(fToC(LIMITS.current.min), -20);
    assert.equal(fToC(LIMITS.current.max), 60);
    assert.ok(LIMITS.current.max > 99, 'room temperatures must not be clamped');
  });
});

describe('mode mapping', () => {
  it('reports what the equipment is doing, filtered by zone mode', () => {
    const s = newState();
    s.heatingActive = '2';
    assert.equal(currentHeatingCooling(s, zone({ mode: ZoneMode.HEAT })), HK.HEAT);
    assert.equal(currentHeatingCooling(s, zone({ mode: ZoneMode.COOL })), HK.OFF);
    assert.equal(currentHeatingCooling(s, zone({ mode: ZoneMode.OFF })), HK.OFF);
    s.heatingActive = '1';
    s.coolingActive = '2';
    assert.equal(currentHeatingCooling(s, zone({ mode: ZoneMode.AUTO })), HK.COOL);
    assert.equal(currentHeatingCooling(s, zone({ mode: ZoneMode.HEAT })), HK.OFF);
  });

  it('limits target modes to those the system supports', () => {
    const s = newState();
    assert.deepEqual(validTargetModes(s), [0, 1, 2, 3]);
    s.supportedModes = [ZoneMode.HEAT];
    assert.deepEqual(validTargetModes(s), [HK.OFF, HK.HEAT]);
  });
});

describe('target temperature', () => {
  it('uses the active setpoint, or the middle of the range', () => {
    assert.equal(targetTempF(zone({ mode: ZoneMode.HEAT })), 68);
    assert.equal(targetTempF(zone({ mode: ZoneMode.COOL })), 76);
    assert.equal(targetTempF(zone({ mode: ZoneMode.AUTO })), 72);
  });

  it('maps a single target onto setpoints', () => {
    assert.deepEqual(setpointsForTarget(zone({ mode: ZoneMode.HEAT }), 70.4), { heatSetpoint: '70' });
    assert.deepEqual(setpointsForTarget(zone({ mode: ZoneMode.COOL }), 74), { coolSetpoint: '74' });
    // AUTO keeps the 8° width, centred on the target
    assert.deepEqual(setpointsForTarget(zone({ mode: ZoneMode.AUTO }), 70), {
      heatSetpoint: '66',
      coolSetpoint: '74',
    });
    assert.equal(setpointsForTarget(zone({ mode: ZoneMode.OFF }), 70), undefined);
  });

  it('clamps out-of-range targets', () => {
    assert.deepEqual(setpointsForTarget(zone({ mode: ZoneMode.HEAT }), 120), { heatSetpoint: '90' });
  });
});

describe('state reducer', () => {
  it('applies events and skips malformed ones', () => {
    const s = newState();
    const errors: string[] = [];
    applyEvent(s, { ZoneAdded: { zone_id: '2' } });
    applyEvent(s, { ZoneModeUpdated: { zone_id: '2', zone_mode: '9' } }, (t) => errors.push(t));
    applyEvent(s, { TemperatureSetpointUpdated: { zone_id: '2', heat_setpoint: '65' } });
    applyEvent(s, { SupportedZoneModesUpdated: { modes: '0, 3,x,' } });
    applyEvent(s, { SomethingNew: {} });
    assert.deepEqual(errors, ['ZoneModeUpdated']);
    assert.equal(s.zones.get('2')!.heatSetpoint, '65');
    assert.equal(s.zones.get('2')!.coolSetpoint, '');
    assert.deepEqual(s.supportedModes, [ZoneMode.OFF, ZoneMode.HEAT]);
  });

  it('treats both permanent and next-period holds as held', () => {
    assert.equal(isHeld(zone({ holdType: HoldType.MANUAL })), true);
    assert.equal(isHeld(zone({ holdType: HoldType.HOLD })), true);
    assert.equal(isHeld(zone({ holdType: HoldType.SCHEDULE })), false);
  });

  it('names zones', () => {
    assert.equal(zoneDisplayName('Thermostat', zone(), 1), 'Thermostat');
    assert.equal(zoneDisplayName('Thermostat', zone(), 2), 'Thermostat Zone 1');
    assert.equal(zoneDisplayName('Thermostat', zone({ name: 'Upstairs' }), 2), 'Upstairs');
  });
});
