/** Protocol constants, ported from steamloop's const.py. */

export const ZoneMode = {
  OFF: 0,
  AUTO: 1,
  COOL: 2,
  HEAT: 3,
} as const;
export type ZoneMode = (typeof ZoneMode)[keyof typeof ZoneMode];

export const FanMode = {
  AUTO: 1,
  ALWAYS_ON: 2,
  CIRCULATE: 3,
} as const;
export type FanMode = (typeof FanMode)[keyof typeof FanMode];

/**
 * UNDEFINED: no hold type set.
 * MANUAL: permanent hold (manual override by the user).
 * SCHEDULE: following the programmed schedule.
 * HOLD: hold until the next scheduled period.
 */
export const HoldType = {
  UNDEFINED: 0,
  MANUAL: 1,
  SCHEDULE: 2,
  HOLD: 3,
} as const;
export type HoldType = (typeof HoldType)[keyof typeof HoldType];

/** Values of `heating_active` / `cooling_active`. */
export const EquipmentStatus = {
  OFF: '0',
  IDLE: '1',
  RUNNING: '2',
} as const;

export const DEFAULT_PORT = 7878;

export interface Timing {
  /** Seconds between heartbeats (the thermostat expects one every 60s). */
  heartbeatInterval: number;
  connectTimeout: number;
  pairingTimeout: number;
  responseTimeout: number;
  /** Quiet period that marks the end of the post-login state burst. */
  initialStateTimeout: number;
  reconnectDelay: number;
  reconnectMax: number;
  backoffFactor: number;
}

export const DEFAULT_TIMING: Timing = {
  heartbeatInterval: 55,
  connectTimeout: 10,
  pairingTimeout: 120,
  responseTimeout: 10,
  initialStateTimeout: 1,
  reconnectDelay: 5,
  reconnectMax: 300,
  backoffFactor: 2,
};

export const DEFAULT_HEAT_SETPOINT = '55';
export const DEFAULT_COOL_SETPOINT = '75';
export const DEFAULT_DEADBAND = 3;
