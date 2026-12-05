/** Thermostat state model and event reducer, ported from steamloop. */
import { FanMode, HoldType, ZoneMode } from './const.ts';

export interface Zone {
  zoneId: string;
  name: string;
  mode: ZoneMode;
  /** Wire-format strings, e.g. "72.00"; empty until first received. */
  indoorTemperature: string;
  heatSetpoint: string;
  coolSetpoint: string;
  deadband: string;
  holdType: HoldType;
}

export interface ThermostatState {
  zones: Map<string, Zone>;
  supportedModes: ZoneMode[];
  fanMode: FanMode;
  emergencyHeat: string;
  relativeHumidity: string;
  coolingActive: string;
  heatingActive: string;
}

export function newZone(zoneId: string): Zone {
  return {
    zoneId,
    name: '',
    mode: ZoneMode.OFF,
    indoorTemperature: '',
    heatSetpoint: '',
    coolSetpoint: '',
    deadband: '',
    holdType: HoldType.UNDEFINED,
  };
}

export function newState(): ThermostatState {
  return {
    zones: new Map(),
    supportedModes: [],
    fanMode: FanMode.AUTO,
    emergencyHeat: '',
    relativeHumidity: '',
    coolingActive: '',
    heatingActive: '',
  };
}

function enumValue<T extends Record<string, number>>(
  values: T,
  raw: unknown,
): T[keyof T] {
  const n = Number.parseInt(String(raw), 10);
  if (!Object.values(values).includes(n)) {
    throw new Error(`unknown value ${JSON.stringify(raw)}`);
  }
  return n as T[keyof T];
}

type Data = Record<string, string>;

function zone(state: ThermostatState, zoneId: string): Zone {
  let z = state.zones.get(zoneId);
  if (!z) {
    z = newZone(zoneId);
    state.zones.set(zoneId, z);
  }
  return z;
}

function required(data: Data, key: string): string {
  const v = data[key];
  if (typeof v !== 'string') {
    throw new Error(`missing ${key}`);
  }
  return v;
}

const HANDLERS: Record<string, (s: ThermostatState, d: Data) => void> = {
  ZoneAdded(s, d) {
    zone(s, required(d, 'zone_id'));
  },
  ZoneNameUpdated(s, d) {
    zone(s, required(d, 'zone_id')).name = required(d, 'zone_name');
  },
  IndoorTemperatureUpdated(s, d) {
    zone(s, required(d, 'zone_id')).indoorTemperature = required(d, 'indoor_temperature');
  },
  TemperatureSetpointUpdated(s, d) {
    const z = zone(s, required(d, 'zone_id'));
    z.heatSetpoint = d.heat_setpoint ?? z.heatSetpoint;
    z.coolSetpoint = d.cool_setpoint ?? z.coolSetpoint;
    z.deadband = d.deadband ?? z.deadband;
    if (d.hold_type !== undefined) {
      z.holdType = enumValue(HoldType, d.hold_type);
    }
  },
  ZoneModeUpdated(s, d) {
    zone(s, required(d, 'zone_id')).mode = enumValue(ZoneMode, required(d, 'zone_mode'));
  },
  SupportedZoneModesUpdated(s, d) {
    const modes: ZoneMode[] = [];
    for (const raw of required(d, 'modes').split(',')) {
      const trimmed = raw.trim();
      if (!trimmed) {
        continue;
      }
      try {
        modes.push(enumValue(ZoneMode, trimmed));
      } catch {
        // ignore unknown modes
      }
    }
    s.supportedModes = modes;
  },
  FanModeUpdated(s, d) {
    s.fanMode = enumValue(FanMode, required(d, 'fan_mode'));
  },
  EmergencyHeatUpdated(s, d) {
    s.emergencyHeat = required(d, 'emergency_heat');
  },
  IndoorRelativeHumidityUpdated(s, d) {
    s.relativeHumidity = required(d, 'relative_humidity');
  },
  CoolingStatusUpdated(s, d) {
    s.coolingActive = required(d, 'cooling_active');
  },
  HeatingStatusUpdated(s, d) {
    s.heatingActive = required(d, 'heating_active');
  },
};

/**
 * Apply an `Event` payload (an object with one key per event type) to state.
 * Returns the names of events that were handled; malformed events are
 * reported through `onError` and skipped.
 */
export function applyEvent(
  state: ThermostatState,
  event: Record<string, unknown>,
  onError: (type: string, err: unknown) => void = () => {},
): string[] {
  const handled: string[] = [];
  for (const [type, data] of Object.entries(event)) {
    const handler = HANDLERS[type];
    if (!handler) {
      continue;
    }
    try {
      handler(state, (data ?? {}) as Data);
      handled.push(type);
    } catch (err) {
      onError(type, err);
    }
  }
  return handled;
}
