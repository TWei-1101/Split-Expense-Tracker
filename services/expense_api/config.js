import { constants, openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import { createHash, timingSafeEqual } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { isIPv4 } from 'node:net';
import { z } from 'zod';

const segment = z.string().min(1).max(128).regex(/^[^/]+$/)
  .refine(value => value !== '.' && value !== '..' && !/^__.*__$/.test(value));
const absolutePath = z.string().refine(isAbsolute);
const privateIPv4 = value => isIPv4(value) &&
  /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(value);

const configSchema = z.strictObject({
  host: z.string().refine(privateIPv4),
  port: z.number().int().min(1024).max(65535),
  projectId: z.string().min(1),
  appId: segment,
  allowedHosts: z.array(z.string().regex(/^[a-zA-Z0-9.-]+(?::\d{1,5})?$/)).min(1),
  allowedOrigins: z.array(z.string().url()).default([]),
  tls: z.strictObject({ certFile: absolutePath, keyFile: absolutePath }).optional(),
  agents: z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,40}$/), z.strictObject({
    uid: segment,
    bookIds: z.array(segment).min(1).max(50),
    tokenFile: absolutePath,
  })),
});

export function readPrivateFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid()) {
      throw new Error('private_file_permissions');
    }
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/;
const digest = token => createHash('sha256').update(token).digest();

export function createAuthenticator(agents, readToken = path => readPrivateFile(path).trim()) {
  const entries = [];
  for (const [name, { uid, bookIds, tokenFile }] of Object.entries(agents)) {
    const token = readToken(tokenFile);
    if (typeof token !== 'string' || !tokenPattern.test(token)) throw new Error('invalid_agent_token');
    const hash = digest(token);
    if (entries.some(entry => timingSafeEqual(entry.hash, hash))) throw new Error('duplicate_agent_token');
    entries.push({ hash, actor: { name, uid, bookIds: [...new Set(bookIds)] } });
  }
  if (!entries.length) throw new Error('no_agents');
  return authorization => {
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/i.exec(authorization ?? '')?.[1];
    if (!token) return undefined;
    const hash = digest(token);
    let actor;
    for (const entry of entries) if (timingSafeEqual(entry.hash, hash)) actor = entry.actor;
    return actor;
  };
}

export function loadConfig(path) {
  if (!path || !isAbsolute(path)) throw new Error('config_path_required');
  const config = configSchema.parse(JSON.parse(readPrivateFile(path)));
  if (!config.host.startsWith('127.') && !config.tls) throw new Error('tls_required_for_lan');
  return config;
}
