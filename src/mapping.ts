/**
 * Pure mapping between thermostat state and HomeKit values, kept free of
 * Homebridge imports so it can be unit tested directly.
 */
import { EquipmentStatus, FanMode, HoldType, ZoneMode } from './const.ts';
import type { ThermostatState, Zone } from './state.ts';

/** HomeKit TargetHeatingCoolingState / CurrentHeatingCoolingState values. */
export const HK = {
  OFF: 0,
  HEAT: 1,
  COOL: 2,
  AUTO: 3,
} as const;
export type HKMode = (typeof HK)[keyof typeof HK];

export const ZONE_TO_HK: Record<ZoneMode, HKMode> = {
  [ZoneMode.OFF]: HK.OFF,
  [ZoneMode.HEAT]: HK.HEAT,
  [ZoneMode.COOL]: HK.COOL,
  [ZoneMode.AUTO]: HK.AUTO,
};

export const HK_TO_ZONE: Record<HKMode, ZoneMode> = {
  [HK.OFF]: ZoneMode.OFF,
  [HK.HEAT]: ZoneMode.HEAT,
  [HK.COOL]: ZoneMode.COOL,
  [HK.AUTO]: ZoneMode.AUTO,
};

/** Setpoint limits in °F (the thermostat's own range is narrower). */
export const LIMITS = {
  heat: { min: 40, max: 90 },
  cool: { min: 50, max: 99 },
  /** HomeKit's CurrentTemperature range (-20..60 °C), in °F. */
  current: { min: -4, max: 140 },
};

export function fToC(f: number): number {
  return Math.round(((f - 32) * 5) / 9 * 10) / 10;
}

export function cToF(c: number): number {
  return Math.round((c * 9) / 5 + 32);
}

export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function num(s: string): number | undefined {
  if (!s) {
    return undefined;
  }
  const n = Number.parseFloat(s);
  return Number.isFinite(n) ? n : undefined;
}

export function currentTempF(zone: Zone): number | undefined {
  return num(zone.indoorTemperature);
}

export function heatSetpointF(zone: Zone): number | undefined {
  return num(zone.heatSetpoint);
}

export function coolSetpointF(zone: Zone): number | undefined {
  return num(zone.coolSetpoint);
}

export function humidity(state: ThermostatState): number | undefined {
  const h = num(state.relativeHumidity);
  return h === undefined ? undefined : clamp(Math.round(h), 0, 100);
}

/** HomeKit modes the zone supports (OFF is always allowed). */
export function validTargetModes(state: ThermostatState): HKMode[] {
  if (!state.supportedModes.length) {
    return [HK.OFF, HK.HEAT, HK.COOL, HK.AUTO];
  }
  const modes = new Set<HKMode>([HK.OFF]);
  for (const m of state.supportedModes) {
    modes.add(ZONE_TO_HK[m]);
  }
  return [...modes].sort();
}

/**
 * What the equipment is doing for this zone. heating/cooling status is
 * system-wide, so filter by the zone's mode (a zone in COOL never reports
 * heating) the same way Home Assistant does. HomeKit has no "idle", so idle
 * is reported as OFF.
 */
export function currentHeatingCooling(state: ThermostatState, zone: Zone): HKMode {
  if (zone.mode === ZoneMode.OFF) {
    return HK.OFF;
  }
  if (zone.mode !== ZoneMode.HEAT && state.coolingActive === EquipmentStatus.RUNNING) {
    return HK.COOL;
  }
  if (zone.mode !== ZoneMode.COOL && state.heatingActive === EquipmentStatus.RUNNING) {
    return HK.HEAT;
  }
  return HK.OFF;
}

/**
 * The single target temperature HomeKit shows. In HEAT/COOL this is the
 * active setpoint; in AUTO/OFF it's the middle of the heat/cool range.
 */
export function targetTempF(zone: Zone): number | undefined {
  const heat = heatSetpointF(zone);
  const cool = coolSetpointF(zone);
  switch (zone.mode) {
    case ZoneMode.HEAT:
      return heat;
    case ZoneMode.COOL:
      return cool;
    default:
      if (heat !== undefined && cool !== undefined) {
        return (heat + cool) / 2;
      }
      return heat ?? cool;
  }
}

export type SetpointChange = { heatSetpoint?: string; coolSetpoint?: string };

/**
 * Translate a HomeKit TargetTemperature write (°F) into setpoint changes.
 * In AUTO, the heat/cool range is re-centred on the target, keeping its
 * width. In OFF there's nothing meaningful to change.
 */
export function setpointsForTarget(zone: Zone, targetF: number): SetpointChange | undefined {
  const t = Math.round(targetF);
  switch (zone.mode) {
    case ZoneMode.HEAT:
      return { heatSetpoint: String(clamp(t, LIMITS.heat.min, LIMITS.heat.max)) };
    case ZoneMode.COOL:
      return { coolSetpoint: String(clamp(t, LIMITS.cool.min, LIMITS.cool.max)) };
    case ZoneMode.AUTO: {
      const heat = heatSetpointF(zone);
      const cool = coolSetpointF(zone);
      if (heat === undefined || cool === undefined) {
        return undefined;
      }
      const below = Math.floor((cool - heat) / 2);
      const above = cool - heat - below;
      return {
        heatSetpoint: String(clamp(t - below, LIMITS.heat.min, LIMITS.heat.max)),
        coolSetpoint: String(clamp(t + above, LIMITS.cool.min, LIMITS.cool.max)),
      };
    }
    default:
      return undefined;
  }
}

export function isHeld(zone: Zone): boolean {
  return zone.holdType === HoldType.MANUAL || zone.holdType === HoldType.HOLD;
}

export function fanOn(state: ThermostatState): boolean {
  return state.fanMode !== FanMode.AUTO;
}

export function zoneDisplayName(thermostatName: string, zone: Zone, zoneCount: number): string {
  if (zone.name) {
    return zone.name;
  }
  return zoneCount > 1 ? `${thermostatName} Zone ${zone.zoneId}` : thermostatName;
}
