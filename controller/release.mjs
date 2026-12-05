import {existsSync, readFileSync} from 'node:fs';
const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');
export function componentVersion(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) throw new Error('Invalid component version: '+value);
  const [major, minor, build] = value.split('.').map(Number);
  return {version:value, release:major+'.'+minor, build};
}
export function generateRelease() {
  const platform = componentVersion(JSON.parse(read('package.json')).version);
  const hostSource = read('host/main.go');
  const version = hostSource.match(/^const\s+version\s*=\s*"([^"]+)"/m)?.[1];
  const host = componentVersion(version);
  if (platform.release !== host.release) throw new Error('Platform and published host release families differ');
  return {productVersion:platform.release, platform, host:{...host, sourceRevision:JSON.parse(read('vendor-lock.json')).builders.revision}};
}
export const RELEASE = existsSync(new URL('release.json', root)) ? JSON.parse(read('release.json')) : generateRelease();
