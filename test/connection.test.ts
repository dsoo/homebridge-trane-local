import assert from 'node:assert/strict';
import { once } from 'node:events';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  AuthenticationError,
  MessageFramer,
  ThermostatConnection,
  encodeMessage,
  type Message,
} from '../src/connection.ts';
import { FanMode, HoldType, ZoneMode } from '../src/const.ts';
import { FakeThermostat } from './fakeThermostat.ts';

const timing = { initialStateTimeout: 0.1, reconnectDelay: 0.05, reconnectMax: 0.2, responseTimeout: 1 };

describe('MessageFramer', () => {
  it('splits null-delimited JSON across chunk boundaries', () => {
    const got: Message[] = [];
    const f = new MessageFramer((m) => got.push(m));
    const wire = Buffer.concat([encodeMessage({ a: 1 }), encodeMessage({ b: { c: 'x' } })]);
    f.push(wire.subarray(0, 5));
    assert.equal(got.length, 0);
    f.push(wire.subarray(5, 12));
    f.push(wire.subarray(12));
    assert.deepEqual(got, [{ a: 1 }, { b: { c: 'x' } }]);
  });

  it('ignores junk around the JSON and bad segments', () => {
    const got: Message[] = [];
    const bad: string[] = [];
    const f = new MessageFramer((m) => got.push(m), (t) => bad.push(t));
    f.push(Buffer.from('xx{"ok":true} \0\0garbage\0{not json}\0'));
    assert.deepEqual(got, [{ ok: true }]);
    assert.equal(bad.length, 1);
  });

  it('encodes with the trailing " \\0" the thermostat expects', () => {
    assert.equal(encodeMessage({ Heartbeat: {} }).toString(), '{"Heartbeat":{}} \0');
  });
});

describe('ThermostatConnection', () => {
  let fake: FakeThermostat;
  let port: number;
  let conn: ThermostatConnection | undefined;

  beforeEach(async () => {
    fake = new FakeThermostat();
    port = await fake.listen();
  });

  afterEach(async () => {
    await conn?.disconnect();
    conn = undefined;
    await fake.close();
  });

  const connect = (secretKey = fake.secretKey) =>
    (conn = new ThermostatConnection('127.0.0.1', { port, secretKey, timing }));

  it('connects over mTLS with the embedded client certificate', async () => {
    await connect().connect();
    assert.ok(conn!.connected);
    assert.ok(fake.clientCertSeen, 'client certificate was presented');
  });

  it('pairs and returns the secret key', async () => {
    fake.pairingMode = true;
    const c = connect('');
    await c.connect();
    const key = await c.pair();
    assert.equal(key, 'fake-secret-key');
    assert.equal(c.secretKey, 'fake-secret-key');
    await fake.waitFor((m) => m.Response?.SecretKeyUpdated?.secret_key === 'fake-secret-key');
  });

  it('logs in and collects the initial state burst', async () => {
    const c = connect();
    await c.connect();
    await c.login();
    const login = fake.requests('Login')[0];
    assert.deepEqual(login, { device_id: 'module', device_type: 'automation', secret_key: 'fake-secret-key' });
    const z = c.state.zones.get('1')!;
    assert.equal(z.name, 'Upstairs');
    assert.equal(z.mode, ZoneMode.HEAT);
    assert.equal(z.indoorTemperature, '70.00');
    assert.equal(z.heatSetpoint, '68');
    assert.equal(z.coolSetpoint, '76');
    assert.equal(z.holdType, HoldType.SCHEDULE);
    assert.deepEqual(c.state.supportedModes, [0, 1, 2, 3]);
    assert.equal(c.state.relativeHumidity, '45');
  });

  it('rejects a wrong secret key', async () => {
    const c = connect('wrong');
    await c.connect();
    await assert.rejects(c.login(), AuthenticationError);
  });

  it('sends commands in the wire format and tracks the resulting events', async () => {
    const c = connect();
    await c.connect();
    await c.login();

    c.setZoneMode('1', ZoneMode.COOL);
    c.setFanMode(FanMode.CIRCULATE);
    c.setEmergencyHeat(true);
    await once(c, 'update');
    await fake.waitFor((m) => m.Request?.UpdateEmergencyHeat);
    assert.deepEqual(fake.requests('UpdateZoneMode'), [{ zone_id: '1', zone_mode: '2' }]);
    assert.deepEqual(fake.requests('UpdateFanMode'), [{ fan_mode: '3' }]);
    assert.deepEqual(fake.requests('UpdateEmergencyHeat'), [{ emergency_heat: '1' }]);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(c.state.zones.get('1')!.mode, ZoneMode.COOL);
    assert.equal(c.state.fanMode, FanMode.CIRCULATE);
    assert.equal(c.state.emergencyHeat, '1');
  });

  it('keeps the deadband when setting setpoints (like steamloop)', async () => {
    const c = connect();
    await c.connect();
    await c.login();
    // heat 68 / cool 76, deadband 3
    c.setTemperatureSetpoint('1', { heatSetpoint: '75' }); // raise cool to 78
    c.setTemperatureSetpoint('1', { coolSetpoint: '66' }); // lower heat to 63
    c.setTemperatureSetpoint('1', { heatSetpoint: '72', coolSetpoint: '73', holdType: HoldType.HOLD });
    c.setTemperatureSetpoint('1', { holdType: HoldType.SCHEDULE });
    await fake.waitFor((m) => m.Request?.UpdateTemperatureSetpoint?.hold_type === '2');
    const reqs = fake.requests('UpdateTemperatureSetpoint');
    assert.deepEqual(reqs[0], { zone_id: '1', heat_setpoint: '75', cool_setpoint: '78', deadband: '3', hold_type: '1' });
    assert.deepEqual(reqs[1], { zone_id: '1', heat_setpoint: '63', cool_setpoint: '66', deadband: '3', hold_type: '1' });
    assert.deepEqual(reqs[2], { zone_id: '1', heat_setpoint: '72', cool_setpoint: '75', deadband: '3', hold_type: '3' });
    assert.equal(reqs[3].hold_type, '2');
  });

  it('start() reconnects and logs in again after the connection drops', async () => {
    const c = connect();
    c.start();
    await once(c, 'ready');
    assert.equal(fake.logins, 1);
    const disconnected = once(c, 'disconnected');
    fake.dropAll();
    await disconnected;
    assert.equal(c.connected, false);
    await once(c, 'ready');
    assert.equal(fake.logins, 2);
    assert.ok(c.state.zones.has('1'));
  });

  it('start() keeps retrying until the thermostat is reachable', async () => {
    await fake.close();
    const c = connect();
    c.start();
    await once(c, 'disconnected');
    fake = new FakeThermostat();
    // Re-listen on the same port the connection is using.
    await new Promise<void>((resolve) => {
      (fake as unknown as { server: import('node:tls').Server }).server.listen(port, '127.0.0.1', resolve);
    });
    await once(c, 'ready');
    assert.equal(fake.logins, 1);
  });

  it('sends heartbeats', async () => {
    conn = new ThermostatConnection('127.0.0.1', {
      port,
      secretKey: fake.secretKey,
      timing: { ...timing, heartbeatInterval: 0.05 },
    });
    conn.start();
    await once(conn, 'ready');
    await fake.waitFor((m) => 'Heartbeat' in m, 1000);
  });

  it('disconnect() stops the background loop', async () => {
    const c = connect();
    c.start();
    await once(c, 'ready');
    await c.disconnect();
    assert.equal(c.connected, false);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fake.logins, 1);
  });
});
