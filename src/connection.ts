/**
 * Local connection to a Trane thermostat over mutual TLS (port 7878).
 *
 * TypeScript port of steamloop's connection.py
 * (https://github.com/hvaclibs/steamloop, Apache-2.0).
 *
 * Wire format: compact JSON followed by " \0". The thermostat delimits
 * messages with null bytes.
 */
import { constants as cryptoConstants } from 'node:crypto';
import { EventEmitter } from 'node:events';
import tls from 'node:tls';

import { type CertSet, certSets } from './certs.ts';
import {
  DEFAULT_COOL_SETPOINT,
  DEFAULT_DEADBAND,
  DEFAULT_HEAT_SETPOINT,
  DEFAULT_PORT,
  DEFAULT_TIMING,
  type FanMode,
  HoldType,
  type Timing,
  type ZoneMode,
} from './const.ts';
import { applyEvent, newState, type ThermostatState } from './state.ts';

export class SteamloopError extends Error {
  override name = 'SteamloopError';
}
export class ConnectionError extends SteamloopError {
  override name = 'ConnectionError';
}
export class AuthenticationError extends SteamloopError {
  override name = 'AuthenticationError';
}
export class PairingError extends SteamloopError {
  override name = 'PairingError';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Message = Record<string, any>;

export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

export interface ConnectionOptions {
  port?: number;
  secretKey: string;
  /** Force a specific certificate set instead of trying each in turn. */
  certSet?: CertSet;
  /** Certificate sets tried in order when `certSet` is not given. */
  certSets?: CertSet[];
  deviceType?: string;
  deviceId?: string;
  log?: Logger;
  timing?: Partial<Timing>;
}

interface Events {
  /** Every complete message received from the thermostat. */
  message: [Message];
  /** State changed; `types` lists the handled event types. */
  update: [types: string[]];
  /** Logged in and the initial state burst has been received. */
  ready: [];
  /** The connection dropped (or failed to come up during `start()`). */
  disconnected: [error?: Error];
}

export function encodeMessage(msg: Message): Buffer {
  return Buffer.concat([Buffer.from(JSON.stringify(msg)), Buffer.from(' \0')]);
}

/** Splits a byte stream into null-delimited JSON messages. */
export class MessageFramer {
  private buf: Buffer = Buffer.alloc(0);
  private readonly onMessage: (msg: Message) => void;
  private readonly onBadJson: (text: string) => void;

  constructor(onMessage: (msg: Message) => void, onBadJson: (text: string) => void = () => {}) {
    this.onMessage = onMessage;
    this.onBadJson = onBadJson;
  }

  push(data: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
    let idx: number;
    while ((idx = this.buf.indexOf(0)) !== -1) {
      const segment = this.buf.subarray(0, idx);
      this.buf = this.buf.subarray(idx + 1);
      if (!segment.length) {
        continue;
      }
      const text = segment.toString('utf8');
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start < 0 || end <= start) {
        continue;
      }
      let msg: unknown;
      try {
        msg = JSON.parse(text.slice(start, end + 1));
      } catch {
        this.onBadJson(text.slice(start, end + 1).slice(0, 200));
        continue;
      }
      if (msg && typeof msg === 'object') {
        this.onMessage(msg as Message);
      }
    }
  }

  clear(): void {
    this.buf = Buffer.alloc(0);
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) {
      return resolve();
    }
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

export class ThermostatConnection extends EventEmitter<Events> {
  readonly host: string;
  readonly port: number;
  state: ThermostatState = newState();

  private secret: string;
  private certSet: CertSet | undefined;
  private readonly candidateCertSets: CertSet[];
  private readonly deviceType: string;
  private readonly deviceId: string;
  private readonly log: Logger;
  private readonly timing: Timing;

  private socket: tls.TLSSocket | undefined;
  private readonly framer: MessageFramer;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private runAbort: AbortController | undefined;
  private runPromise: Promise<void> | undefined;
  private lostWaiters: Array<() => void> = [];

  constructor(host: string, options: ConnectionOptions) {
    super();
    this.host = host;
    this.port = options.port ?? DEFAULT_PORT;
    this.secret = options.secretKey;
    this.certSet = options.certSet;
    this.candidateCertSets = options.certSets ?? certSets();
    this.deviceType = options.deviceType ?? 'automation';
    this.deviceId = options.deviceId ?? 'module';
    this.log = options.log ?? silentLogger;
    this.timing = { ...DEFAULT_TIMING, ...options.timing };
    this.framer = new MessageFramer(
      (msg) => this.onMessage(msg),
      (text) => this.log.warn(`Failed to parse JSON from thermostat: ${text}`),
    );
  }

  get connected(): boolean {
    return this.socket !== undefined && !this.socket.destroyed;
  }

  get secretKey(): string {
    return this.secret;
  }

  // --- Connection lifecycle ---

  /**
   * Open the TLS connection. Tries each certificate set in turn unless one
   * was given (or already worked). Closes any existing connection first.
   */
  async connect(): Promise<void> {
    this.closeSocket();
    if (this.certSet) {
      await this.connectWith(this.certSet);
      return;
    }
    let lastErr: unknown;
    for (const set of this.candidateCertSets) {
      try {
        await this.connectWith(set);
        this.certSet = set;
        return;
      } catch (err) {
        this.log.debug(`Connecting with ${set.name} certificates failed: ${errText(err)}`);
        lastErr = err;
      }
    }
    throw new ConnectionError(`Could not connect with any certificate set: ${errText(lastErr)}`);
  }

  private connectWith(set: CertSet): Promise<void> {
    this.log.debug(`Connecting to ${this.host}:${this.port} using ${set.name} certificates`);
    return new Promise((resolve, reject) => {
      const socket = tls.connect({
        host: this.host,
        port: this.port,
        cert: set.cert,
        key: set.key,
        ca: set.ca,
        // The thermostat uses a self-signed certificate.
        rejectUnauthorized: false,
        checkServerIdentity: () => undefined,
        // It only speaks TLS 1.2 and drops a TLS 1.3 ClientHello.
        maxVersion: 'TLSv1.2',
        // It needs older ciphers and legacy renegotiation.
        ciphers: 'DEFAULT:@SECLEVEL=0',
        secureOptions: cryptoConstants.SSL_OP_LEGACY_SERVER_CONNECT,
      });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new ConnectionError(`Connection timed out after ${this.timing.connectTimeout}s`));
      }, this.timing.connectTimeout * 1000);

      const onError = (err: Error) => {
        clearTimeout(timer);
        socket.destroy();
        reject(new ConnectionError(`TLS connect failed: ${err.message}`));
      };
      socket.once('error', onError);
      socket.once('secureConnect', () => {
        clearTimeout(timer);
        socket.off('error', onError);
        socket.setKeepAlive(true, 30_000);
        this.attach(socket);
        this.log.debug(`TLS connected to ${this.host}:${this.port}`);
        resolve();
      });
    });
  }

  private attach(socket: tls.TLSSocket): void {
    this.socket = socket;
    this.framer.clear();
    socket.on('data', (data: Buffer) => {
      this.log.debug(`RX ${data.length} bytes: ${data.toString('utf8')}`);
      this.framer.push(data);
    });
    socket.on('error', (err) => {
      this.log.debug(`Socket error: ${err.message}`);
    });
    socket.once('close', (hadError) => {
      if (this.socket !== socket) {
        return; // superseded by a newer connection
      }
      this.socket = undefined;
      this.stopHeartbeat();
      const err = hadError ? new ConnectionError('Connection lost') : undefined;
      this.log.debug(hadError ? 'Connection lost' : 'Connection closed by thermostat');
      const waiters = this.lostWaiters;
      this.lostWaiters = [];
      waiters.forEach((w) => w());
      this.emit('disconnected', err);
    });
  }

  private closeSocket(): void {
    const socket = this.socket;
    this.socket = undefined;
    this.stopHeartbeat();
    if (socket) {
      socket.removeAllListeners('data');
      socket.destroy();
    }
    this.framer.clear();
    const waiters = this.lostWaiters;
    this.lostWaiters = [];
    waiters.forEach((w) => w());
  }

  // --- Sending ---

  send(msg: Message): void {
    if (!this.connected || !this.socket) {
      throw new ConnectionError('Not connected');
    }
    const encoded = encodeMessage(msg);
    this.log.debug(`TX ${encoded.toString('utf8').trimEnd()}`);
    this.socket.write(encoded);
  }

  sendRequest(command: string, data: Record<string, string>): void {
    this.send({ Request: { [command]: data } });
  }

  // --- Receiving ---

  private onMessage(msg: Message): void {
    if (msg.Event && typeof msg.Event === 'object') {
      const handled = applyEvent(this.state, msg.Event, (type, err) =>
        this.log.warn(`Error handling ${type} event: ${errText(err)}`),
      );
      if (handled.length) {
        this.emit('update', handled);
      }
    }
    this.emit('message', msg);
  }

  /**
   * Resolve with the first message for which `handle` returns a value other
   * than `undefined`; `handle` may also throw to reject. Rejects on timeout
   * or when the connection drops.
   */
  private waitFor<T>(
    timeoutSec: number,
    handle: (msg: Message) => T | undefined,
    onTimeout: () => Error,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off('message', onMsg);
        this.lostWaiters = this.lostWaiters.filter((w) => w !== onLost);
      };
      const onMsg = (msg: Message) => {
        try {
          const result = handle(msg);
          if (result !== undefined) {
            cleanup();
            resolve(result);
          }
        } catch (err) {
          cleanup();
          reject(err);
        }
      };
      const onLost = () => {
        cleanup();
        reject(new ConnectionError('Connection lost'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(onTimeout());
      }, timeoutSec * 1000);
      this.on('message', onMsg);
      this.lostWaiters.push(onLost);
    });
  }

  /** Resolve once no message has arrived for `quietSec` seconds. */
  private waitForQuiet(quietSec: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.off('message', onMsg);
        this.lostWaiters = this.lostWaiters.filter((w) => w !== done);
        resolve();
      };
      let timer = setTimeout(done, quietSec * 1000);
      const onMsg = () => {
        clearTimeout(timer);
        timer = setTimeout(done, quietSec * 1000);
      };
      this.on('message', onMsg);
      this.lostWaiters.push(done);
    });
  }

  // --- Login / pairing ---

  /**
   * Authenticate with the secret key, then wait for the initial burst of
   * state events so that `state` is populated when this resolves.
   */
  async login(): Promise<Record<string, string>> {
    const response = this.waitFor(
      this.timing.responseTimeout,
      (msg) => {
        const resp = msg.Response;
        if (!resp) {
          return undefined;
        }
        if (resp.LoginResponse) {
          if (resp.LoginResponse.status === '1') {
            return resp.LoginResponse as Record<string, string>;
          }
          throw new AuthenticationError(
            `Authentication failed: ${JSON.stringify(resp.LoginResponse)}`,
          );
        }
        if (resp.Error) {
          throw new AuthenticationError(
            `Error ${resp.Error.error_type}: ${resp.Error.description}`,
          );
        }
        return undefined;
      },
      () => new AuthenticationError('No login response received'),
    );
    this.sendRequest('Login', {
      device_id: this.deviceId,
      device_type: this.deviceType,
      secret_key: this.secret,
    });
    const loginResponse = await response;
    this.log.debug('Authenticated');
    await this.waitForQuiet(this.timing.initialStateTimeout);
    if (!this.connected) {
      throw new ConnectionError('Connection lost');
    }
    return loginResponse;
  }

  /**
   * Pair with a thermostat that is in pairing mode and return the new secret
   * key (also stored on this connection).
   */
  async pair(): Promise<string> {
    const result = this.waitFor(
      this.timing.pairingTimeout,
      (msg) => {
        const ssk = msg.Request?.SetSecretKey;
        if (ssk && typeof ssk.secret_key === 'string') {
          return ssk.secret_key as string;
        }
        const resp = msg.Response;
        if (resp?.LoginResponse) {
          if (resp.LoginResponse.status === '1') {
            this.log.debug('Login accepted, waiting for secret key');
            return undefined;
          }
          throw new PairingError(
            `Thermostat rejected pairing (status=${resp.LoginResponse.status})`,
          );
        }
        if (resp?.Error) {
          throw new PairingError(
            `Pairing error ${resp.Error.error_type}: ${resp.Error.description}`,
          );
        }
        return undefined;
      },
      () => new PairingError(`Pairing timed out after ${this.timing.pairingTimeout}s`),
    );
    this.sendRequest('Login', {
      device_id: this.deviceId,
      device_type: this.deviceType,
      secret_key: '',
    });
    const secretKey = await result;
    this.secret = secretKey;
    this.send({ Response: { SecretKeyUpdated: { secret_key: secretKey } } });
    return secretKey;
  }

  // --- Background loop ---

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (this.connected) {
        try {
          this.heartbeat();
        } catch {
          // reconnect loop handles it
        }
      }
    }, this.timing.heartbeatInterval * 1000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private waitForLost(): Promise<void> {
    if (!this.connected) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.lostWaiters.push(resolve));
  }

  /**
   * Keep a session alive: connect, log in, heartbeat, and reconnect with
   * exponential backoff whenever the connection drops or can't be opened.
   * Emits `ready` after each successful login. Authentication failures are
   * retried too (at the maximum backoff) since the cause may be transient.
   */
  start(): void {
    if (this.runPromise) {
      return;
    }
    const abort = new AbortController();
    this.runAbort = abort;
    this.runPromise = this.run(abort.signal);
  }

  private async run(signal: AbortSignal): Promise<void> {
    const t = this.timing;
    let delay = t.reconnectDelay;
    while (!signal.aborted) {
      try {
        if (!this.connected) {
          await this.connect();
          if (signal.aborted) {
            break;
          }
          this.state = newState();
          await this.login();
        }
        if (signal.aborted) {
          break;
        }
        delay = t.reconnectDelay;
        this.startHeartbeat();
        this.emit('ready');
        await Promise.race([
          this.waitForLost(),
          new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true })),
        ]);
        if (signal.aborted) {
          break;
        }
        this.log.warn(`Lost connection to thermostat at ${this.host}`);
      } catch (err) {
        if (signal.aborted) {
          break;
        }
        this.closeSocket();
        if (err instanceof AuthenticationError) {
          delay = t.reconnectMax;
          this.log.error(`${err.message}. Re-pair the thermostat if this persists.`);
        } else {
          this.log.warn(`Could not connect to thermostat at ${this.host}: ${errText(err)}`);
        }
        this.emit('disconnected', err instanceof Error ? err : undefined);
      }
      this.log.info(`Reconnecting to ${this.host} in ${delay}s`);
      await sleep(delay * 1000, signal);
      delay = Math.min(delay * t.backoffFactor, t.reconnectMax);
    }
  }

  /** Stop the background loop and close the connection. */
  async disconnect(): Promise<void> {
    this.runAbort?.abort();
    this.closeSocket();
    await this.runPromise;
    this.runPromise = undefined;
    this.runAbort = undefined;
  }

  // --- Commands ---

  /**
   * Set a zone's setpoints (°F). Missing setpoints keep their current value.
   * If the pair would violate the deadband, the other setpoint is moved:
   * only cool given → heat is lowered; otherwise cool is raised.
   */
  setTemperatureSetpoint(
    zoneId: string,
    opts: { heatSetpoint?: string; coolSetpoint?: string; holdType?: HoldType } = {},
  ): void {
    const zone = this.state.zones.get(zoneId);
    const db = zone?.deadband ? Number.parseFloat(zone.deadband) : DEFAULT_DEADBAND;
    const heatRequested = !!opts.heatSetpoint;
    const coolRequested = !!opts.coolSetpoint;
    let heat = opts.heatSetpoint || zone?.heatSetpoint || DEFAULT_HEAT_SETPOINT;
    let cool = opts.coolSetpoint || zone?.coolSetpoint || DEFAULT_COOL_SETPOINT;
    const heatF = Number.parseFloat(heat);
    const coolF = Number.parseFloat(cool);
    if (coolF - heatF < db) {
      if (coolRequested && !heatRequested) {
        heat = String(Math.trunc(coolF - db));
      } else {
        cool = String(Math.trunc(heatF + db));
      }
    }
    this.sendRequest('UpdateTemperatureSetpoint', {
      zone_id: zoneId,
      heat_setpoint: heat,
      cool_setpoint: cool,
      deadband: String(Math.trunc(db)),
      hold_type: String(opts.holdType ?? HoldType.MANUAL),
    });
  }

  setFanMode(mode: FanMode): void {
    this.sendRequest('UpdateFanMode', { fan_mode: String(mode) });
  }

  setZoneMode(zoneId: string, mode: ZoneMode): void {
    this.sendRequest('UpdateZoneMode', { zone_id: zoneId, zone_mode: String(mode) });
  }

  /**
   * Values as sent by steamloop. Unverified: an XL1050 on firmware 6.0.0
   * reported emergency_heat "1" while emergency heat was off, so the
   * encoding may be wrong. Not exposed in HomeKit for that reason.
   */
  setEmergencyHeat(enabled: boolean): void {
    this.sendRequest('UpdateEmergencyHeat', { emergency_heat: enabled ? '1' : '2' });
  }

  heartbeat(): void {
    this.send({ Heartbeat: {} });
  }
}

export function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
