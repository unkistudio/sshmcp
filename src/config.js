import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

const expandHome = (value) => path.resolve(value.replace(/^~(?=$|[\\/])/, homedir()));

export const configPath = expandHome(process.env.SSHMCP_CONFIG || '~/.config/sshmcp/hosts.yaml');
export const secretsPath = expandHome(process.env.SSHMCP_SECRETS || '~/.config/sshmcp/secrets.env');

function parseEnvFile(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;

    const match = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;

    let value = match[2].trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    values[match[1]] = value;
  }
  return values;
}

// The secrets file is re-read whenever its mtime or size changes, so editing it
// takes effect without restarting the server.
let secretsCache = { mtimeMs: -1, size: -1, values: {} };

function readSecrets() {
  let stat;
  try {
    stat = statSync(secretsPath);
  } catch {
    secretsCache = { mtimeMs: -1, size: -1, values: {} };
    return secretsCache.values;
  }

  if (stat.mtimeMs !== secretsCache.mtimeMs || stat.size !== secretsCache.size) {
    let values = {};
    try {
      values = parseEnvFile(readFileSync(secretsPath, 'utf8'));
    } catch {
      values = {};
    }
    secretsCache = { mtimeMs: stat.mtimeMs, size: stat.size, values };
  }

  return secretsCache.values;
}

export const hasSecretsFile = () => existsSync(secretsPath);

// A real environment variable wins over the file, so an agent or shell can override it.
export function lookupEnv(name) {
  return process.env[name] ?? readSecrets()[name];
}

// Optional per-host escalation. The password lives in secrets.env like every
// other secret; the SSH login itself still uses password_env / key_env.
function readBecome(name, value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`sshmcp: host "${name}": become must be a mapping.`);
  }

  const method = String(value.method ?? 'sudo');
  if (method !== 'sudo' && method !== 'su') {
    throw new Error(`sshmcp: host "${name}": become.method must be "sudo" or "su".`);
  }
  if (!value.password_env) {
    throw new Error(`sshmcp: host "${name}": become.password_env is required.`);
  }

  return {
    method,
    user: String(value.user ?? 'root'),
    passwordEnv: String(value.password_env),
  };
}

export function loadHosts() {
  if (!existsSync(configPath)) {
    throw new Error(
      `sshmcp: no config at ${configPath}. Create it (see hosts.example.yaml) or set SSHMCP_CONFIG.`,
    );
  }

  const raw = parse(readFileSync(configPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`sshmcp: ${configPath} must be a YAML mapping of hosts.`);
  }

  // Accept both "alias: {...}" and "hosts: { alias: {...} }".
  const entries = raw.hosts && typeof raw.hosts === 'object' ? raw.hosts : raw;

  const hosts = new Map();
  for (const [name, value] of Object.entries(entries)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`sshmcp: host "${name}" must be a mapping.`);
    }
    hosts.set(name, {
      name,
      host: String(value.host ?? name),
      port: Number(value.port ?? 22),
      user: String(value.user ?? 'root'),
      passwordEnv: value.password_env,
      keyEnv: value.key_env,
      become: readBecome(name, value.become),
    });
  }
  return hosts;
}

export function resolveAuth(entry) {
  if (entry.keyEnv) {
    const value = lookupEnv(entry.keyEnv);
    if (!value) throw new Error(`${entry.name}: env ${entry.keyEnv} is not set (private key).`);
    if (value.includes('-----BEGIN')) return { privateKey: value };
    if (!existsSync(value)) {
      throw new Error(`${entry.name}: ${entry.keyEnv} is neither a key file nor key contents.`);
    }
    return { privateKey: readFileSync(value) };
  }

  if (entry.passwordEnv) {
    const value = lookupEnv(entry.passwordEnv);
    if (!value) throw new Error(`${entry.name}: env ${entry.passwordEnv} is not set (password).`);
    return { password: value, tryKeyboard: true };
  }

  throw new Error(`${entry.name}: set password_env or key_env.`);
}
