/**
 * Run a fake thermostat for manual / end-to-end testing:
 *   node test/runFake.ts [port] [--pairing] [--zones N]
 * Logs every message it receives as one JSON line on stdout.
 */
import { FakeThermostat } from './fakeThermostat.ts';

const args = process.argv.slice(2);
const port = Number.parseInt(args.find((a) => /^\d+$/.test(a)) ?? '7878', 10);
const fake = new FakeThermostat();
fake.pairingMode = args.includes('--pairing');
const zi = args.indexOf('--zones');
const zoneCount = zi >= 0 ? Number.parseInt(args[zi + 1], 10) : 1;
for (let i = 2; i <= zoneCount; i++) {
  fake.zones.push({ ...fake.zones[0], zone_id: String(i), zone_name: `Zone ${i}` });
}

const server = (fake as unknown as { server: import('node:tls').Server }).server;
server.listen(port, '127.0.0.1', () => console.log(`fake thermostat listening on ${port}`));

const origPush = fake.received.push.bind(fake.received);
fake.received.push = (...msgs) => {
  for (const m of msgs) {
    console.log(JSON.stringify(m));
  }
  return origPush(...msgs);
};

// Simulate the house warming up and the furnace cycling.
let t = 70;
setInterval(() => {
  t = t >= 72 ? 70 : t + 0.5;
  fake.setIndoorTemperature('1', t.toFixed(2));
}, 2000);
setTimeout(() => fake.setEquipment('2', '1'), 3000);

process.on('SIGTERM', () => process.exit(0));
