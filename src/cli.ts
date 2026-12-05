#!/usr/bin/env node
/**
 * trane-local: pair with a thermostat or check that it's reachable.
 *
 *   trane-local pair <host> [--storage <homebridge dir>]
 *   trane-local status <host> [--key <secret> | --storage <homebridge dir>]
 */
import { parseArgs } from 'node:util';

import { ThermostatConnection, errText, type Logger } from './connection.ts';
import { DEFAULT_PORT, FanMode, HoldType, ZoneMode } from './const.ts';
import { loadPairing, savePairing } from './pairingStore.ts';
import { PAIRING_INSTRUCTIONS } from './platform.ts';

const USAGE = `Usage:
  trane-local pair <host> [--storage <dir>]
  trane-local status <host> [--key <secret> | --storage <dir>]

Options:
  --storage <dir>  Homebridge storage directory (usually ~/.homebridge). "pair"
                   saves the key there so the plugin picks it up; "status"
                   reads it from there.
  --key <secret>   Secret key from a previous pairing.
  --port <n>       Thermostat port (default ${DEFAULT_PORT}).
  --debug          Print protocol traffic.
`;

const name = <T extends Record<string, number>>(values: T, v: number) =>
  Object.entries(values).find(([, n]) => n === v)?.[0] ?? String(v);

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      storage: { type: 'string' },
      key: { type: 'string' },
      port: { type: 'string' },
      debug: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, host] = positionals;
  if (values.help || !command || !host || !['pair', 'status'].includes(command)) {
    process.stdout.write(USAGE);
    return values.help ? 0 : 2;
  }
  const log: Logger = {
    debug: (m) => values.debug && console.error(`debug: ${m}`),
    info: (m) => console.error(m),
    warn: (m) => console.error(`warning: ${m}`),
    error: (m) => console.error(`error: ${m}`),
  };
  const port = values.port ? Number.parseInt(values.port, 10) : DEFAULT_PORT;

  if (command === 'pair') {
    const conn = new ThermostatConnection(host, { port, secretKey: '', log });
    try {
      await conn.connect();
      console.error(`Connected to ${host}. ${PAIRING_INSTRUCTIONS}`);
      console.error('Waiting up to 2 minutes for the thermostat...');
      const key = await conn.pair();
      if (values.storage) {
        const file = await savePairing(values.storage, host, key);
        console.error(`Paired. Key saved to ${file}; restart Homebridge to use it.`);
      } else {
        console.error('Paired. Put this in the plugin config as "secretKey":');
        console.log(key);
      }
      return 0;
    } finally {
      await conn.disconnect();
    }
  }

  let key = values.key;
  if (!key && values.storage) {
    key = (await loadPairing(values.storage, host))?.secretKey;
  }
  if (!key) {
    console.error('No secret key. Pass --key, or --storage pointing at a paired Homebridge.');
    return 2;
  }
  const conn = new ThermostatConnection(host, { port, secretKey: key, log });
  try {
    await conn.connect();
    await conn.login();
    const s = conn.state;
    console.log(`Thermostat ${host}`);
    console.log(`  Humidity:  ${s.relativeHumidity || '?'}%`);
    console.log(`  Fan:       ${name(FanMode, s.fanMode)}`);
    console.log(`  Heating:   ${s.heatingActive === '2' ? 'running' : 'idle'}`);
    console.log(`  Cooling:   ${s.coolingActive === '2' ? 'running' : 'idle'}`);
    console.log(`  Modes:     ${s.supportedModes.map((m) => name(ZoneMode, m)).join(', ')}`);
    for (const z of s.zones.values()) {
      console.log(`  Zone ${z.zoneId}${z.name ? ` (${z.name})` : ''}:`);
      console.log(`    Mode ${name(ZoneMode, z.mode)}, ${z.indoorTemperature || '?'}°F,` +
        ` heat ${z.heatSetpoint || '?'}°F, cool ${z.coolSetpoint || '?'}°F,` +
        ` hold ${name(HoldType, z.holdType)}`);
    }
    return 0;
  } finally {
    await conn.disconnect();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`error: ${errText(err)}`);
    process.exit(1);
  },
);
