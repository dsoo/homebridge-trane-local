/**
 * A fake thermostat speaking the local protocol over mutual TLS, for tests.
 * It mimics the behaviour steamloop expects: TLS 1.2 only, null-delimited
 * JSON, a state burst after login, and events echoing every change.
 */
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import tls from 'node:tls';

import { MessageFramer, encodeMessage, type Message } from '../src/connection.ts';

const fixture = (name: string) => readFileSync(new URL(`fixtures/${name}`, import.meta.url));

export interface FakeZone {
  zone_id: string;
  zone_name: string;
  zone_mode: string;
  indoor_temperature: string;
  heat_setpoint: string;
  cool_setpoint: string;
  deadband: string;
  hold_type: string;
}

export class FakeThermostat {
  secretKey = 'fake-secret-key';
  pairingMode = false;
  /** Require the client to present a certificate. */
  requireClientCert = true;
  supportedModes = '0,1,2,3';
  fanMode = '1';
  emergencyHeat = '2';
  humidity = '45';
  heatingActive = '1';
  coolingActive = '1';
  zones: FakeZone[] = [
    {
      zone_id: '1',
      zone_name: 'Upstairs',
      zone_mode: '3',
      indoor_temperature: '70.00',
      heat_setpoint: '68',
      cool_setpoint: '76',
      deadband: '3',
      hold_type: '2',
    },
  ];

  /** Every message received, in order. */
  readonly received: Message[] = [];
  readonly sockets = new Set<tls.TLSSocket>();
  logins = 0;
  clientCertSeen = false;

  private readonly server: tls.Server;
  private readonly authed = new WeakSet<tls.TLSSocket>();

  constructor() {
    this.server = tls.createServer(
      {
        key: fixture('server.key'),
        cert: fixture('server.crt'),
        maxVersion: 'TLSv1.2',
        requestCert: true,
        rejectUnauthorized: false,
      },
      (socket) => this.onConnection(socket),
    );
  }

  async listen(): Promise<number> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    return (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    this.dropAll();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Simulate the thermostat going away (e.g. Wi-Fi drop). */
  dropAll(): void {
    for (const s of this.sockets) {
      s.destroy();
    }
    this.sockets.clear();
  }

  send(socket: tls.TLSSocket, msg: Message): void {
    socket.write(encodeMessage(msg));
  }

  broadcast(event: Message): void {
    for (const s of this.sockets) {
      if (this.authed.has(s)) {
        this.send(s, { Event: event });
      }
    }
  }

  zone(id: string): FakeZone {
    return this.zones.find((z) => z.zone_id === id)!;
  }

  /** Change the indoor temperature and push an event, like the real device. */
  setIndoorTemperature(zoneId: string, temp: string): void {
    this.zone(zoneId).indoor_temperature = temp;
    this.broadcast({ IndoorTemperatureUpdated: { zone_id: zoneId, indoor_temperature: temp } });
  }

  setEquipment(heating: string, cooling: string): void {
    this.heatingActive = heating;
    this.coolingActive = cooling;
    this.broadcast({ HeatingStatusUpdated: { heating_active: heating } });
    this.broadcast({ CoolingStatusUpdated: { cooling_active: cooling } });
  }

  /** Resolve when a message matching `pred` has been received. */
  async waitFor(pred: (m: Message) => boolean, timeoutMs = 2000): Promise<Message> {
    const start = Date.now();
    for (;;) {
      const found = this.received.find(pred);
      if (found) {
        return found;
      }
      if (Date.now() - start > timeoutMs) {
        throw new Error('fake thermostat: timed out waiting for message');
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  requests(command: string): Record<string, string>[] {
    return this.received.filter((m) => m.Request?.[command]).map((m) => m.Request[command]);
  }

  private onConnection(socket: tls.TLSSocket): void {
    if (socket.getPeerCertificate()?.subject) {
      this.clientCertSeen = true;
    } else if (this.requireClientCert) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    const framer = new MessageFramer((msg) => {
      this.received.push(msg);
      this.handle(socket, msg);
    });
    socket.on('data', (d: Buffer) => framer.push(d));
  }

  private handle(socket: tls.TLSSocket, msg: Message): void {
    const req = msg.Request ?? {};
    if (req.Login) {
      const key = req.Login.secret_key;
      if (key === '' && this.pairingMode) {
        this.send(socket, { Response: { LoginResponse: { status: '1' } } });
        this.send(socket, { Request: { SetSecretKey: { secret_key: this.secretKey } } });
        return;
      }
      if (key && key === this.secretKey) {
        this.logins++;
        this.authed.add(socket);
        this.send(socket, { Response: { LoginResponse: { status: '1' } } });
        this.sendBurst(socket);
        return;
      }
      this.send(socket, { Response: { LoginResponse: { status: '0' } } });
      return;
    }
    if (!this.authed.has(socket)) {
      return;
    }
    if (req.UpdateZoneMode) {
      const { zone_id, zone_mode } = req.UpdateZoneMode;
      this.zone(zone_id).zone_mode = zone_mode;
      this.broadcast({ ZoneModeUpdated: { zone_id, zone_mode } });
    } else if (req.UpdateTemperatureSetpoint) {
      const r = req.UpdateTemperatureSetpoint;
      const z = this.zone(r.zone_id);
      Object.assign(z, {
        heat_setpoint: r.heat_setpoint,
        cool_setpoint: r.cool_setpoint,
        deadband: r.deadband,
        hold_type: r.hold_type,
      });
      this.broadcast({
        TemperatureSetpointUpdated: {
          zone_id: z.zone_id,
          heat_setpoint: z.heat_setpoint,
          cool_setpoint: z.cool_setpoint,
          deadband: z.deadband,
          hold_type: z.hold_type,
        },
      });
    } else if (req.UpdateFanMode) {
      this.fanMode = req.UpdateFanMode.fan_mode;
      this.broadcast({ FanModeUpdated: { fan_mode: this.fanMode } });
    } else if (req.UpdateEmergencyHeat) {
      this.emergencyHeat = req.UpdateEmergencyHeat.emergency_heat;
      this.broadcast({ EmergencyHeatUpdated: { emergency_heat: this.emergencyHeat } });
    }
  }

  private sendBurst(socket: tls.TLSSocket): void {
    const ev = (e: Message) => this.send(socket, { Event: e });
    ev({ SupportedZoneModesUpdated: { modes: this.supportedModes } });
    ev({ FanModeUpdated: { fan_mode: this.fanMode } });
    ev({ EmergencyHeatUpdated: { emergency_heat: this.emergencyHeat } });
    ev({ IndoorRelativeHumidityUpdated: { relative_humidity: this.humidity } });
    ev({ HeatingStatusUpdated: { heating_active: this.heatingActive } });
    ev({ CoolingStatusUpdated: { cooling_active: this.coolingActive } });
    for (const z of this.zones) {
      ev({ ZoneAdded: { zone_id: z.zone_id } });
      ev({ ZoneNameUpdated: { zone_id: z.zone_id, zone_name: z.zone_name } });
      ev({ ZoneModeUpdated: { zone_id: z.zone_id, zone_mode: z.zone_mode } });
      ev({
        IndoorTemperatureUpdated: { zone_id: z.zone_id, indoor_temperature: z.indoor_temperature },
      });
      ev({
        TemperatureSetpointUpdated: {
          zone_id: z.zone_id,
          heat_setpoint: z.heat_setpoint,
          cool_setpoint: z.cool_setpoint,
          deadband: z.deadband,
          hold_type: z.hold_type,
        },
      });
    }
  }
}
