import type {
  API,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from 'homebridge';

import { ConnectionError, PairingError, ThermostatConnection, errText } from './connection.ts';
import { DEFAULT_PORT, HoldType, type Timing } from './const.ts';
import { zoneDisplayName } from './mapping.ts';
import { loadPairing, savePairing } from './pairingStore.ts';
import { ZoneAccessory, type ZoneContext, type ZoneOptions } from './zoneAccessory.ts';

export const PLUGIN_NAME = 'homebridge-trane-local';
export const PLATFORM_NAME = 'TraneLocal';

export const PAIRING_INSTRUCTIONS =
  'On the thermostat, go to Menu > Settings > Network > Advanced Setup > ' +
  'Remote Connection > Pair.';

interface ThermostatConfig {
  name?: string;
  host: string;
  port?: number;
  secretKey?: string;
  /** "permanent" (default) or "nextPeriod". */
  holdMode?: 'permanent' | 'nextPeriod';
  exposeHoldSwitch?: boolean;
  exposeFan?: boolean;
  exposeCirculateSwitch?: boolean;
}

interface TraneLocalConfig extends PlatformConfig {
  thermostats?: ThermostatConfig[];
  /** Testing hook: override protocol timing. */
  _timing?: Partial<Timing>;
}

const PAIRING_RETRY_SECONDS = 10;

class Thermostat {
  readonly zones = new Map<string, ZoneAccessory>();
  conn?: ThermostatConnection;
  readonly name: string;
  readonly config: ThermostatConfig;
  private readonly platform: TraneLocalPlatform;
  private stopped = false;

  constructor(platform: TraneLocalPlatform, config: ThermostatConfig) {
    this.platform = platform;
    this.config = config;
    this.name = config.name || 'Thermostat';
  }

  get host(): string {
    return this.config.host;
  }

  async start(): Promise<void> {
    const key = await this.resolveSecretKey();
    if (!key || this.stopped) {
      return;
    }
    const conn = this.newConnection(key);
    this.conn = conn;

    // Restore cached zones right away so they show "No Response" (instead of
    // disappearing) until the thermostat is reachable.
    for (const accessory of this.platform.cachedFor(this.host)) {
      this.attach(accessory);
    }

    conn.on('ready', () => {
      this.platform.log.info(
        `[${this.name}] Connected to ${this.host}; ${conn.state.zones.size} zone(s)`,
      );
      this.syncZones();
      this.refreshAll();
    });
    conn.on('update', () => this.refreshAll());
    conn.on('disconnected', () => this.refreshAll());
    conn.start();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.conn?.disconnect();
  }

  private newConnection(secretKey: string): ThermostatConnection {
    const log = this.platform.log;
    const prefix = `[${this.name}]`;
    return new ThermostatConnection(this.host, {
      port: this.config.port ?? DEFAULT_PORT,
      secretKey,
      timing: (this.platform.config as TraneLocalConfig)._timing,
      log: {
        debug: (m) => log.debug(`${prefix} ${m}`),
        info: (m) => log.info(`${prefix} ${m}`),
        warn: (m) => log.warn(`${prefix} ${m}`),
        error: (m) => log.error(`${prefix} ${m}`),
      },
    });
  }

  /** Secret key from config, then from storage, else pair now. */
  private async resolveSecretKey(): Promise<string | undefined> {
    if (this.config.secretKey) {
      return this.config.secretKey;
    }
    const storage = this.platform.api.user.storagePath();
    const stored = await loadPairing(storage, this.host);
    if (stored) {
      return stored.secretKey;
    }
    return this.pairUntilDone(storage);
  }

  private async pairUntilDone(storage: string): Promise<string | undefined> {
    const log = this.platform.log;
    log.warn(
      `[${this.name}] Not paired with ${this.host} yet. ${PAIRING_INSTRUCTIONS} ` +
        'Homebridge will keep trying until pairing succeeds.',
    );
    while (!this.stopped) {
      const conn = this.newConnection('');
      try {
        await conn.connect();
        log.info(`[${this.name}] Waiting for the thermostat to accept pairing...`);
        const key = await conn.pair();
        const file = await savePairing(storage, this.host, key);
        log.info(`[${this.name}] Paired with ${this.host}. Secret key saved to ${file}`);
        return key;
      } catch (err) {
        if (err instanceof PairingError || err instanceof ConnectionError) {
          log.debug(`[${this.name}] Pairing attempt failed: ${errText(err)}`);
        } else {
          log.error(`[${this.name}] Pairing failed: ${errText(err)}`);
        }
      } finally {
        await conn.disconnect();
      }
      await new Promise((r) => setTimeout(r, PAIRING_RETRY_SECONDS * 1000));
    }
    return undefined;
  }

  private zoneOptions(zoneId: string): ZoneOptions {
    const c = this.config;
    const ids = this.conn ? [...this.conn.state.zones.keys()] : [];
    const cachedIds = this.platform.cachedFor(this.host).map((a) => a.context.zoneId);
    const allIds = [...new Set([...ids, ...cachedIds])].sort(compareZoneIds);
    return {
      holdType: c.holdMode === 'nextPeriod' ? HoldType.HOLD : HoldType.MANUAL,
      exposeHold: c.exposeHoldSwitch ?? true,
      primary: allIds[0] === zoneId,
      exposeFan: c.exposeFan ?? true,
      exposeCirculate: c.exposeCirculateSwitch ?? false,
    };
  }

  private attach(accessory: PlatformAccessory<ZoneContext>): void {
    if (!this.conn || this.zones.has(accessory.context.zoneId)) {
      return;
    }
    this.zones.set(
      accessory.context.zoneId,
      new ZoneAccessory(this.platform, accessory, this.conn, this.zoneOptions(accessory.context.zoneId)),
    );
  }

  /** Create accessories for zones that don't have one yet. */
  private syncZones(): void {
    const conn = this.conn!;
    const api = this.platform.api;
    const added: PlatformAccessory[] = [];
    for (const zone of conn.state.zones.values()) {
      if (this.zones.has(zone.zoneId)) {
        continue;
      }
      const displayName = zoneDisplayName(this.name, zone, conn.state.zones.size);
      const uuid = api.hap.uuid.generate(`${PLUGIN_NAME}:${this.host}:${zone.zoneId}`);
      const accessory = new api.platformAccessory<ZoneContext>(displayName, uuid);
      accessory.context = { host: this.host, zoneId: zone.zoneId };
      this.attach(accessory);
      this.platform.log.info(`[${this.name}] Adding zone ${zone.zoneId} as "${displayName}"`);
      added.push(accessory);
    }
    if (added.length) {
      api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, added);
    }
  }

  private refreshAll(): void {
    for (const zone of this.zones.values()) {
      zone.refresh();
    }
  }
}

function compareZoneIds(a: string, b: string): number {
  return a.localeCompare(b, undefined, { numeric: true });
}

export class TraneLocalPlatform implements DynamicPlatformPlugin {
  readonly log: Logging;
  readonly config: PlatformConfig;
  readonly api: API;
  private readonly cached = new Map<string, PlatformAccessory<ZoneContext>>();
  private readonly thermostats: Thermostat[] = [];

  constructor(log: Logging, config: PlatformConfig, api: API) {
    this.log = log;
    this.config = config;
    this.api = api;

    const entries = (config as TraneLocalConfig).thermostats ?? [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry?.host) {
        log.error('Each thermostat needs a "host" (its IP address). Skipping an entry.');
        continue;
      }
      if (seen.has(entry.host)) {
        log.error(`Thermostat ${entry.host} is listed twice. Skipping the duplicate.`);
        continue;
      }
      seen.add(entry.host);
      this.thermostats.push(new Thermostat(this, entry));
    }
    if (!this.thermostats.length) {
      log.warn('No thermostats configured. Add one with its IP address under "thermostats".');
    }

    api.on('didFinishLaunching', () => this.launch());
    api.on('shutdown', () => {
      for (const t of this.thermostats) {
        void t.stop();
      }
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory as PlatformAccessory<ZoneContext>);
  }

  cachedFor(host: string): PlatformAccessory<ZoneContext>[] {
    return [...this.cached.values()].filter((a) => a.context?.host === host);
  }

  private launch(): void {
    const hosts = new Set(this.thermostats.map((t) => t.host));
    const stale = [...this.cached.values()].filter((a) => !hosts.has(a.context?.host));
    if (stale.length) {
      this.log.info(`Removing ${stale.length} accessory(ies) for thermostats no longer configured`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      for (const a of stale) {
        this.cached.delete(a.UUID);
      }
    }
    for (const t of this.thermostats) {
      t.start().catch((err) =>
        this.log.error(`[${t.name}] Failed to start: ${errText(err)}`),
      );
    }
  }
}
