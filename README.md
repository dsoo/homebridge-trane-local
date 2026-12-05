# homebridge-trane-local

Control Trane Home thermostats (XL1050, XL850 and other models on the same
platform) from Apple Home, **locally**: Homebridge talks straight to the
thermostat on your network. Nothing goes through the Trane or Nexia cloud.

This is a TypeScript port of [steamloop](https://github.com/hvaclibs/steamloop),
the library behind Home Assistant's
[Trane Local](https://www.home-assistant.io/integrations/trane/) integration.

## Requirements

- Thermostat firmware **5.9 or later**.
- The thermostat and Homebridge on the same network, with the thermostat
  reachable on TCP port 7878.
- A fixed IP address for the thermostat. Set up a DHCP reservation on your
  router, because the plugin finds the thermostat (and names its
  accessories) by IP address.
- Homebridge 1.8+ or 2.x, Node.js 20.18+.

## Install

Until this is published to npm, install it from a local checkout:

```sh
cd homebridge-trane-local
npm install && npm run build
sudo npm install -g "$PWD"          # or: cd ~/.homebridge && npm install /path/to/homebridge-trane-local
```

## Setup

1. Add the platform. In Homebridge UI, open the plugin's settings and add
   your thermostat's IP address. Or put this in `config.json`:

   ```json
   {
     "platform": "TraneLocal",
     "name": "Trane Local",
     "thermostats": [
       { "name": "Thermostat", "host": "192.168.1.50" }
     ]
   }
   ```

2. Restart Homebridge. The log will say the thermostat isn't paired yet.

3. Pair on the thermostat: **Menu → Settings → Network → Advanced Setup →
   Remote Connection → Pair**. Within a few seconds the log shows
   `Paired with 192.168.1.50`, and each zone shows up in the Home app.

The secret key is saved in your Homebridge storage folder at
`trane-local/<ip>.json`, so you only pair once. If you delete that file,
the plugin pairs again the next time it starts.

### Pairing from the command line (optional)

```sh
trane-local pair 192.168.1.50 --storage ~/.homebridge   # saves the key for the plugin
trane-local pair 192.168.1.50                           # just prints the key
trane-local status 192.168.1.50 --storage ~/.homebridge # check it's reachable
```

If you use the printed key, put it in the thermostat's `secretKey` setting.

## What you get in Home

You get one accessory per zone, containing:

| Service | Behaviour |
| --- | --- |
| Thermostat | Mode (Off, Heat, Cool, Auto, limited to what your system supports), current temperature and humidity, target temperature in Heat and Cool, and the heat/cool range in Auto. Shows Heating or Cooling while the equipment runs. |
| *Zone* Hold (switch) | On means the zone is holding a temperature. Turn it off to go back to the schedule. |
| *Zone* Fan | On means the fan always runs. Off means auto. Shown on the first zone only, since the fan is shared. |
| *Zone* Fan Circulate (switch, optional) | Circulate fan mode. |

When you change a temperature from HomeKit, the thermostat holds it
**permanently** by default. Set `holdMode` to `nextPeriod` to hold only until
the next schedule period instead.

In Auto, if you ask for a single temperature (e.g. "Hey Siri, set the
thermostat to 70"), the heat/cool range is moved to centre on 70 and keeps
its width.

## Configuration

| Key | Default | |
| --- | --- | --- |
| `host` | (required) | Thermostat IP address |
| `name` | `Thermostat` | Accessory name for single-zone systems, and the prefix for unnamed zones |
| `port` | `7878` | |
| `secretKey` | | Only needed if you paired with the CLI without `--storage` |
| `holdMode` | `permanent` | `permanent` or `nextPeriod` |
| `exposeHoldSwitch` | `true` | |
| `exposeFan` | `true` | |
| `exposeCirculateSwitch` | `false` | |

## Notes and limitations

- **Only one local integration at a time (probably).** This plugin pairs as the
  same kind of client that Home Assistant's Trane Local integration uses.
  Pairing one may unpair the other. The Trane Home app and cloud
  integrations aren't affected.
- **Tested on one XL1050** (firmware 6.0.0, two zones): pairing, live
  state, hold/schedule changes and the HomeKit values were checked against
  the real thermostat. If something misbehaves,
  turn on Homebridge debug mode (in Homebridge UI's settings, or run
  Homebridge with `-D`). The plugin then logs every message sent and
  received.
- **No emergency heat switch.** The thermostat's emergency-heat value
  doesn't match what steamloop assumes (it reports "1" while emergency heat
  is off), so the plugin doesn't expose it until the encoding is known.
- The thermostat works in whole °F. HomeKit works in °C, so values are
  converted and rounded to the nearest whole degree Fahrenheit.
- If the thermostat drops off the network, its accessories show **No
  Response** and the plugin keeps reconnecting, waiting longer between
  attempts up to 5 minutes.
- Zones that disappear from the thermostat aren't removed automatically.
  Remove them in Homebridge UI under *Settings → Remove Single Cached
  Accessory*.

## Development

```sh
npm install
npm test                  # unit + protocol tests against a fake thermostat
npm run build
node test/runFake.ts 7878 --pairing --zones 2   # a fake thermostat to point Homebridge at
```

## License

Apache-2.0. Contains code and client certificates ported from
[steamloop](https://github.com/hvaclibs/steamloop) (Apache-2.0); see `NOTICE`.
