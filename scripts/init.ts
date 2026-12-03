// First step of `docker compose up`: creates secrets once, then writes the video server's configuration.
import { createECDH, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const dir = process.env.CONFIG_DIR ?? '/config', secretsFile = `${dir}/secrets.env`;
mkdirSync(dir, { recursive: true });
if (!existsSync(secretsFile)) {
  const vapid = createECDH('prime256v1'); vapid.generateKeys();
  const password = randomBytes(24).toString('hex');
  const secrets = {
    DATABASE_URL: `postgresql://lessonboard:${password}@postgres:5432/lessonboard`, SESSION_SECRET: randomBytes(32).toString('hex'),
    LIVEKIT_API_SECRET: randomBytes(32).toString('hex'), BACKUP_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    VAPID_PUBLIC_KEY: vapid.getPublicKey().toString('base64url'), VAPID_PRIVATE_KEY: vapid.getPrivateKey().toString('base64url'),
  };
  writeFileSync(secretsFile, Object.entries(secrets).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 });
  writeFileSync(`${dir}/db_password`, password, { mode: 0o644 });
  console.log(`Generated secrets in ${secretsFile}. Back up BACKUP_ENCRYPTION_KEY separately: backups cannot be restored without it.`);
}
const secret = /^LIVEKIT_API_SECRET=(.+)$/m.exec(readFileSync(secretsFile, 'utf8'))![1]!;
const { DOMAIN = '', PUBLIC_IP = '', RTC_TCP_PORT = '7881', RTC_UDP_PORT = '7882' } = process.env;
// Media goes straight to the video server, so it must announce an address browsers can reach:
// the given IP, the address it discovers when a domain is set, or this computer while trying it out.
const address = PUBLIC_IP ? { node_ip: PUBLIC_IP } : DOMAIN ? { use_external_ip: true } : { node_ip: '127.0.0.1' };
// JSON is valid YAML and avoids quoting problems.
writeFileSync(`${dir}/livekit.yaml`, JSON.stringify({
  port: 7880, keys: { lessonboard: secret }, logging: { level: 'warn' },
  rtc: { tcp_port: Number(RTC_TCP_PORT), udp_port: Number(RTC_UDP_PORT), ...address },
}, null, 2), { mode: 0o644 });
console.log('Configuration ready.');
