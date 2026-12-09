import { Client } from 'ssh2';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { configPath, loadHosts, lookupEnv, resolveAuth } from './config.js';

const stateDir = path.dirname(configPath);
const knownHostsPath = path.join(stateDir, 'known_hosts.json');

const MAX_OUTPUT = 64 * 1024;
const MAX_READ = 256 * 1024;

let hosts = null;
const pool = new Map(); // alias -> Promise<Client>
const dead = new WeakSet();
const sftpChannels = new WeakMap(); // Client -> Promise<SFTPWrapper>

function getHost(name) {
  hosts ??= loadHosts();
  const entry = hosts.get(name);
  if (!entry) {
    const known = [...hosts.keys()].join(', ') || '(none)';
    throw new Error(`unknown host "${name}". Configured: ${known}`);
  }
  return entry;
}

function fingerprint(key) {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
}

function loadKnown() {
  try {
    return JSON.parse(readFileSync(knownHostsPath, 'utf8'));
  } catch {
    return {};
  }
}

function saveKnown(known) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(knownHostsPath, JSON.stringify(known, null, 2) + '\n');
}

// Trust on first use, then pin. A changed key fails instead of hanging on a prompt.
function makeVerifier(entry, state) {
  const id = `${entry.host}:${entry.port}`;
  return (key) => {
    const fp = fingerprint(key);
    const known = loadKnown();
    if (!known[id]) {
      known[id] = fp;
      saveKnown(known);
      state.warning = `first connection to ${id}, pinned ${fp}`;
      return true;
    }
    if (known[id] !== fp) {
      state.error =
        `host key for ${id} changed: pinned ${known[id]}, got ${fp}. ` +
        `If that is expected, delete the "${id}" entry from ${knownHostsPath}.`;
      return false;
    }
    return true;
  };
}

async function connect(entry) {
  const conn = new Client();
  const auth = resolveAuth(entry);
  const state = {};

  await new Promise((resolve, reject) => {
    conn.once('ready', resolve);
    conn.once('error', (err) => reject(state.error ? new Error(state.error) : err));
    conn.connect({
      host: entry.host,
      port: entry.port,
      username: entry.user,
      ...auth,
      readyTimeout: 20_000,
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      hostVerifier: makeVerifier(entry, state),
    });
  });

  conn.on('close', () => {
    dead.add(conn);
    pool.delete(entry.name);
  });
  conn.on('error', () => {
    dead.add(conn);
    pool.delete(entry.name);
  });

  return { conn, warning: state.warning };
}

async function get(entry) {
  const existing = pool.get(entry.name);
  if (existing) {
    const { conn } = await existing;
    if (!dead.has(conn)) return existing;
    pool.delete(entry.name);
  }
  const pending = connect(entry);
  pool.set(entry.name, pending);
  pending.catch(() => pool.delete(entry.name));
  return pending;
}

// Reconnect only when the previous connection is actually dead, so a failed
// command is never executed twice.
async function withConn(name, fn) {
  const entry = getHost(name);
  for (let attempt = 0; ; attempt++) {
    const info = await get(entry);
    const conn = info.conn;
    const warning = info.warning;
    info.warning = null; // report the pin once per connection
    try {
      const result = await fn(conn);
      if (warning && result && typeof result === 'object') result.warning = warning;
      return result;
    } catch (err) {
      if (attempt === 0 && dead.has(conn)) continue;
      throw err;
    }
  }
}

function clip(text, limit = MAX_OUTPUT) {
  if (text.length <= limit) return { text, truncated: false };
  return {
    text: text.slice(0, limit) + `\n[truncated: ${text.length - limit} more characters]`,
    truncated: true,
  };
}

function openSftp(conn) {
  let pending = sftpChannels.get(conn);
  if (!pending) {
    pending = new Promise((resolve, reject) => {
      conn.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
    });
    sftpChannels.set(conn, pending);
    pending.catch(() => sftpChannels.delete(conn));
  }
  return pending;
}

function stat(sftp, remotePath) {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, stats) => (err ? reject(err) : resolve(stats)));
  });
}

// An exec channel has no tty and its stdin is closed as soon as the command is
// written, so an interactive `su -` can never work. Escalation is therefore per
// command: the script travels base64-encoded as an argument, and stdin carries
// only the password. `sudo -S` reads it from stdin; `su` needs a terminal, so it
// runs under `script`, which allocates a pty and forwards the password into it.
const MAX_PAYLOAD = 24_000; // the exec request rides in one SSH packet (~32 KB)

// `su` receives its password through a pty, and the pty echoes it before su gets
// to turn echo off, so the password comes back in the command output. Strip it.
function redact(text, secret) {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join('[redacted]');
}

function escalate(entry, command) {
  const become = entry.become;
  const terminated = command.endsWith('\n') ? command : command + '\n';
  if (!become) return { cmd: 'bash -s', send: 'command', stdin: terminated, secret: null };

  const password = lookupEnv(become.passwordEnv);
  if (!password) {
    throw new Error(`${entry.name}: env ${become.passwordEnv} is not set (become password).`);
  }

  const payload = `echo ${Buffer.from(command, 'utf8').toString('base64')} | base64 -d | bash`;
  if (payload.length > MAX_PAYLOAD) {
    throw new Error(
      `${entry.name}: command too long to escalate (${payload.length} bytes). ` +
        'Write it to a file first and run that.',
    );
  }

  if (become.method === 'su') {
    return {
      cmd: `script -qec "su -l -c '${payload}' ${become.user}" /dev/null`,
      send: 'prompt', // su flushes input written before its prompt, so wait for it
      stdin: password + '\n',
      secret: password,
    };
  }
  return {
    cmd: `sudo -S -p '' -u ${become.user} bash -c '${payload}'`,
    send: 'password', // sudo -S reads the password straight off stdin
    stdin: password + '\n',
    secret: password,
  };
}

export async function run(name, command, timeoutMs = 60_000) {
  const entry = getHost(name);
  const { cmd, send, stdin, secret } = escalate(entry, command);

  return withConn(name, (conn) =>
    new Promise((resolve, reject) => {
      conn.exec(cmd, (err, stream) => {
        if (err) return reject(err);

        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const started = Date.now();

        const timer = setTimeout(() => {
          timedOut = true;
          stream.close();
        }, timeoutMs);

        stream.on('data', (chunk) => (stdout += chunk.toString('utf8')));
        stream.stderr.on('data', (chunk) => (stderr += chunk.toString('utf8')));
        stream.on('close', (code, signal) => {
          clearTimeout(timer);
          const out = clip(redact(stdout, secret));
          const errOut = clip(redact(stderr, secret));
          resolve({
            exitCode: typeof code === 'number' ? code : signal ? 128 : 0,
            signal: signal || null,
            timedOut,
            durationMs: Date.now() - started,
            stdout: out.text,
            stderr: errOut.text,
            truncated: out.truncated || errOut.truncated,
          });
        });

        // Without `become` the command goes to bash stdin, so no quoting layer
        // anywhere. With it, the command is an argument and stdin is the password.
        if (send === 'prompt') {
          let answered = false;
          let seen = '';
          const answer = () => {
            if (answered) return;
            answered = true;
            clearTimeout(fallback);
            stream.write(stdin);
          };
          const fallback = setTimeout(answer, 3000);
          stream.on('data', (chunk) => {
            seen = (seen + chunk.toString('utf8')).slice(-128);
            if (!answered && /password:/i.test(seen)) answer();
          });
          stream.on('close', () => clearTimeout(fallback));
        } else {
          stream.end(stdin);
        }
      });
    }),
  );
}

async function withSftp(conn, fn) {
  const sftp = await openSftp(conn);
  try {
    return await fn(sftp);
  } catch (err) {
    sftpChannels.delete(conn); // next call reopens the subsystem
    throw err;
  }
}

export async function read(name, remotePath, maxBytes = MAX_READ) {
  return withConn(name, (conn) =>
    withSftp(conn, async (sftp) => {
      const stats = await stat(sftp, remotePath);

      if (stats.isDirectory()) {
        const listing = await new Promise((resolve, reject) => {
          sftp.readdir(remotePath, (err, list) => (err ? reject(err) : resolve(list)));
        });
        return {
          path: remotePath,
          type: 'directory',
          entries: listing.map((e) => ({
            name: e.filename,
            type: e.attrs.isDirectory() ? 'dir' : 'file',
            size: e.attrs.size,
          })),
        };
      }

      const size = Number(stats.size);
      const limit = Math.min(size, Math.max(1, maxBytes));
      const buffer = await new Promise((resolve, reject) => {
        const chunks = [];
        const stream = sftp.createReadStream(remotePath, { start: 0, end: limit - 1 });
        stream.on('data', (chunk) => chunks.push(chunk));
        stream.on('error', reject);
        stream.on('end', () => resolve(Buffer.concat(chunks)));
      });

      const binary = buffer.subarray(0, 8192).includes(0);
      return {
        path: remotePath,
        type: 'file',
        size,
        truncated: size > limit,
        encoding: binary ? 'base64' : 'utf8',
        content: buffer.toString(binary ? 'base64' : 'utf8'),
      };
    }),
  );
}

export async function write(name, remotePath, content) {
  return withConn(name, (conn) =>
    withSftp(conn, async (sftp) => {
      await new Promise((resolve, reject) => {
        sftp.writeFile(remotePath, content, (err) => (err ? reject(err) : resolve()));
      });
      const stats = await stat(sftp, remotePath);
      return { path: remotePath, bytes: Number(stats.size) };
    }),
  );
}

export function closeAll() {
  for (const pending of pool.values()) {
    pending.then(({ conn }) => conn.end()).catch(() => {});
  }
  pool.clear();
}
