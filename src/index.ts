import type { API } from 'homebridge';

import { PLATFORM_NAME, TraneLocalPlatform } from './platform.ts';

export default (api: API): void => {
  api.registerPlatform(PLATFORM_NAME, TraneLocalPlatform);
};
