/** One HomeKit accessory per thermostat zone. */
import type { CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';

import type { ThermostatConnection } from './connection.ts';
import { FanMode, HoldType } from './const.ts';
import {
  HK_TO_ZONE,
  type HKMode,
  LIMITS,
  type SetpointChange,
  ZONE_TO_HK,
  clamp,
  coolSetpointF,
  cToF,
  currentHeatingCooling,
  currentTempF,
  fToC,
  fanOn,
  heatSetpointF,
  humidity,
  isHeld,
  setpointsForTarget,
  targetTempF,
  validTargetModes,
} from './mapping.ts';
import type { TraneLocalPlatform } from './platform.ts';
import type { Zone } from './state.ts';

export interface ZoneContext {
  host: string;
  zoneId: string;
}

export interface ZoneOptions {
  holdType: HoldType;
  exposeHold: boolean;
  /** The fan is system-wide; only one zone exposes it. */
  primary: boolean;
  exposeFan: boolean;
  exposeCirculate: boolean;
}

/** HomeKit sends heat and cool threshold writes separately; coalesce them. */
const SETPOINT_DEBOUNCE_MS = 150;

export class ZoneAccessory {
  private readonly thermostat: Service;
  private readonly holdSwitch?: Service;
  private readonly fan?: Service;
  private readonly circulate?: Service;

  private pending: SetpointChange = {};
  private pendingTimer: NodeJS.Timeout | undefined;
  private pendingWaiters: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];

  private readonly platform: TraneLocalPlatform;
  readonly accessory: PlatformAccessory<ZoneContext>;
  private readonly conn: ThermostatConnection;
  private readonly opts: ZoneOptions;

  constructor(
    platform: TraneLocalPlatform,
    accessory: PlatformAccessory<ZoneContext>,
    conn: ThermostatConnection,
    opts: ZoneOptions,
  ) {
    this.platform = platform;
    this.accessory = accessory;
    this.conn = conn;
    this.opts = opts;
    const { Service: S, Characteristic: C } = platform.api.hap;

    accessory
      .getService(S.AccessoryInformation)!
      .setCharacteristic(C.Manufacturer, 'Trane')
      .setCharacteristic(C.Model, 'Trane Home Thermostat')
      .setCharacteristic(C.SerialNumber, `${conn.host}-zone-${this.zoneId}`);

    const t = (this.thermostat =
      accessory.getService(S.Thermostat) ?? accessory.addService(S.Thermostat));

    t.getCharacteristic(C.CurrentHeatingCoolingState).onGet(() =>
      currentHeatingCooling(this.conn.state, this.zone()),
    );
    t.getCharacteristic(C.TargetHeatingCoolingState)
      .onGet(() => ZONE_TO_HK[this.zone().mode])
      .onSet((v) => this.setMode(v as HKMode));
    t.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: fToC(LIMITS.current.min), maxValue: fToC(LIMITS.current.max), minStep: 0.1 })
      .onGet(() =>
        this.celsius(currentTempF(this.zone()), fToC(LIMITS.current.min), fToC(LIMITS.current.max)),
      );
    t.getCharacteristic(C.TargetTemperature)
      .setProps({ minValue: fToC(LIMITS.heat.min), maxValue: fToC(LIMITS.cool.max), minStep: 0.1 })
      .onGet(() =>
        this.celsius(targetTempF(this.zone()), fToC(LIMITS.heat.min), fToC(LIMITS.cool.max)),
      )
      .onSet((v) => this.setTarget(v as number));
    t.getCharacteristic(C.HeatingThresholdTemperature)
      // HAP's default value (0) is below our minimum; move it before narrowing.
      .updateValue(fToC(LIMITS.heat.min))
      .setProps({ minValue: fToC(LIMITS.heat.min), maxValue: fToC(LIMITS.heat.max), minStep: 0.1 })
      .onGet(() =>
        this.celsius(heatSetpointF(this.zone()), fToC(LIMITS.heat.min), fToC(LIMITS.heat.max)),
      )
      .onSet((v) => this.queueSetpoints({ heatSetpoint: String(cToF(v as number)) }));
    t.getCharacteristic(C.CoolingThresholdTemperature)
      .setProps({ minValue: fToC(LIMITS.cool.min), maxValue: fToC(LIMITS.cool.max), minStep: 0.1 })
      .onGet(() =>
        this.celsius(coolSetpointF(this.zone()), fToC(LIMITS.cool.min), fToC(LIMITS.cool.max)),
      )
      .onSet((v) => this.queueSetpoints({ coolSetpoint: String(cToF(v as number)) }));
    t.getCharacteristic(C.TemperatureDisplayUnits)
      .onGet(() => C.TemperatureDisplayUnits.FAHRENHEIT)
      .onSet(() => {
        // The thermostat's own display unit isn't exposed over the local API.
      });
    t.getCharacteristic(C.CurrentRelativeHumidity).onGet(() => {
      this.assertAvailable();
      return humidity(this.conn.state) ?? 0;
    });

    const label = (suffix: string) => `${accessory.displayName} ${suffix}`;
    this.holdSwitch = this.syncSwitch(opts.exposeHold, 'hold', label('Hold'), {
      get: () => isHeld(this.zone()),
      set: (on) =>
        this.conn.setTemperatureSetpoint(this.zoneId, {
          holdType: on ? HoldType.MANUAL : HoldType.SCHEDULE,
        }),
    });

    const primary = opts.primary;
    this.fan = this.syncService(S.Fanv2, primary && opts.exposeFan, 'fan', label('Fan'));
    if (this.fan) {
      this.fan
        .getCharacteristic(C.Active)
        .onGet(() => {
          this.assertAvailable();
          return fanOn(this.conn.state) ? C.Active.ACTIVE : C.Active.INACTIVE;
        })
        .onSet((v) =>
          this.command(() =>
            this.conn.setFanMode(v === C.Active.ACTIVE ? FanMode.ALWAYS_ON : FanMode.AUTO),
          ),
        );
    }
    this.circulate = this.syncSwitch(primary && opts.exposeCirculate, 'circulate', label('Fan Circulate'), {
      get: () => this.conn.state.fanMode === FanMode.CIRCULATE,
      set: (on) => this.conn.setFanMode(on ? FanMode.CIRCULATE : FanMode.AUTO),
    });
  }

  get zoneId(): string {
    return this.accessory.context.zoneId;
  }

  /** Push current state to HomeKit (called on every thermostat update). */
  refresh(): void {
    const { Characteristic: C, HapStatusError, HAPStatus } = this.platform.api.hap;
    if (!this.conn.connected || !this.conn.state.zones.has(this.zoneId)) {
      const err = new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
      this.thermostat.updateCharacteristic(C.CurrentTemperature, err);
      return;
    }
    const state = this.conn.state;
    const zone = this.zone();
    const t = this.thermostat;

    t.getCharacteristic(C.TargetHeatingCoolingState).setProps({
      validValues: validTargetModes(state),
    });
    t.updateCharacteristic(C.CurrentHeatingCoolingState, currentHeatingCooling(state, zone));
    t.updateCharacteristic(C.TargetHeatingCoolingState, ZONE_TO_HK[zone.mode]);
    this.update(t, C.CurrentTemperature, currentTempF(zone), LIMITS.current.min, LIMITS.current.max);
    this.update(t, C.TargetTemperature, targetTempF(zone), LIMITS.heat.min, LIMITS.cool.max);
    this.update(t, C.HeatingThresholdTemperature, heatSetpointF(zone), LIMITS.heat.min, LIMITS.heat.max);
    this.update(t, C.CoolingThresholdTemperature, coolSetpointF(zone), LIMITS.cool.min, LIMITS.cool.max);
    const h = humidity(state);
    if (h !== undefined) {
      t.updateCharacteristic(C.CurrentRelativeHumidity, h);
    }
    this.holdSwitch?.updateCharacteristic(C.On, isHeld(zone));
    this.fan?.updateCharacteristic(
      C.Active,
      fanOn(state) ? C.Active.ACTIVE : C.Active.INACTIVE,
    );
    this.circulate?.updateCharacteristic(C.On, state.fanMode === FanMode.CIRCULATE);
  }

  // --- helpers ---

  private zone(): Zone {
    this.assertAvailable();
    return this.conn.state.zones.get(this.zoneId)!;
  }

  private assertAvailable(): void {
    if (!this.conn.connected || !this.conn.state.zones.has(this.zoneId)) {
      const { HapStatusError, HAPStatus } = this.platform.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  /** °F → °C clamped to the characteristic's range (in °C). */
  private celsius(f: number | undefined, minC: number, maxC: number): number {
    if (f === undefined) {
      return minC;
    }
    return clamp(fToC(f), minC, maxC);
  }

  private update(
    service: Service,
    char: WithUUID<new () => import('homebridge').Characteristic>,
    f: number | undefined,
    minF: number,
    maxF: number,
  ): void {
    if (f !== undefined) {
      service.updateCharacteristic(char, clamp(fToC(f), fToC(minF), fToC(maxF)));
    }
  }

  /** Run a command, turning "not connected" into HomeKit's No Response. */
  private command(fn: () => void): void {
    this.assertAvailable();
    try {
      fn();
    } catch (err) {
      this.platform.log.warn(`Command failed: ${(err as Error).message}`);
      const { HapStatusError, HAPStatus } = this.platform.api.hap;
      throw new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
  }

  private setMode(mode: HKMode): void {
    this.command(() => this.conn.setZoneMode(this.zoneId, HK_TO_ZONE[mode]));
  }

  private async setTarget(celsius: number): Promise<void> {
    const change = setpointsForTarget(this.zone(), cToF(celsius));
    if (change) {
      await this.queueSetpoints(change);
    }
  }

  private queueSetpoints(change: SetpointChange): Promise<void> {
    this.assertAvailable();
    Object.assign(this.pending, change);
    clearTimeout(this.pendingTimer);
    this.pendingTimer = setTimeout(() => this.flushSetpoints(), SETPOINT_DEBOUNCE_MS);
    return new Promise((resolve, reject) => this.pendingWaiters.push({ resolve, reject }));
  }

  private flushSetpoints(): void {
    const change = this.pending;
    const waiters = this.pendingWaiters;
    this.pending = {};
    this.pendingWaiters = [];
    this.pendingTimer = undefined;
    try {
      this.command(() =>
        this.conn.setTemperatureSetpoint(this.zoneId, { ...change, holdType: this.opts.holdType }),
      );
      waiters.forEach((w) => w.resolve());
    } catch (err) {
      waiters.forEach((w) => w.reject(err));
    }
  }

  /** Add or remove a named sub-service so config changes take effect. */
  private syncService(
    type: WithUUID<typeof Service>,
    enabled: boolean,
    subtype: string,
    name: string,
  ): Service | undefined {
    const existing = this.accessory.getServiceById(type, subtype);
    if (!enabled) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return undefined;
    }
    const { Characteristic: C } = this.platform.api.hap;
    const service = existing ?? this.accessory.addService(type, name, subtype);
    service.setCharacteristic(C.Name, name);
    if (!service.testCharacteristic(C.ConfiguredName)) {
      service.addCharacteristic(C.ConfiguredName);
      service.setCharacteristic(C.ConfiguredName, name);
    }
    return service;
  }

  private syncSwitch(
    enabled: boolean,
    subtype: string,
    name: string,
    handlers: { get: () => boolean; set: (on: boolean) => void },
  ): Service | undefined {
    const { Service: S, Characteristic: C } = this.platform.api.hap;
    const service = this.syncService(S.Switch, enabled, subtype, name);
    service
      ?.getCharacteristic(C.On)
      .onGet(() => {
        this.assertAvailable();
        return handlers.get();
      })
      .onSet((v: CharacteristicValue) => this.command(() => handlers.set(!!v)));
    return service;
  }
}
