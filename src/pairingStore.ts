/** Persists the secret key obtained from pairing, one file per thermostat. */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface PairingRecord {
  host: string;
  secretKey: string;
  pairedAt: string;
}

export function pairingDir(storagePath: string): string {
  return path.join(storagePath, 'trane-local');
}

export function pairingFile(storagePath: string, host: string): string {
  const safe = host.replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(pairingDir(storagePath), `${safe}.json`);
}

export async function loadPairing(
  storagePath: string,
  host: string,
): Promise<PairingRecord | undefined> {
  try {
    const raw = JSON.parse(await readFile(pairingFile(storagePath, host), 'utf8'));
    if (raw && typeof raw.secretKey === 'string' && raw.secretKey) {
      return raw as PairingRecord;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  return undefined;
}

export async function savePairing(
  storagePath: string,
  host: string,
  secretKey: string,
): Promise<string> {
  const file = pairingFile(storagePath, host);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const record: PairingRecord = { host, secretKey, pairedAt: new Date().toISOString() };
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, file);
  return file;
}
