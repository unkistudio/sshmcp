#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { configPath, hasSecretsFile, loadHosts, lookupEnv, secretsPath } from './config.js';
import { closeAll, read, run, write } from './ssh.js';

const server = new McpServer(
  { name: 'sshmcp', version: '0.1.0' },
  {
    instructions:
      'Remote server debugging over SSH. Call "hosts" first to learn the aliases. ' +
      'Use "run" for shell commands (they are piped to bash on stdin, so quotes and pipes need no escaping). ' +
      'A host with a "become" block runs "run" as another user (shown by "hosts"), one command at a time. ' +
      'Start read-only — inspect before changing anything — and never put credentials in a command.',
  },
);

const text = (value) => ({ content: [{ type: 'text', text: value }] });
const failure = (err) => ({
  content: [{ type: 'text', text: `sshmcp error: ${err?.message ?? err}` }],
  isError: true,
});

server.registerTool(
  'hosts',
  {
    title: 'List SSH hosts',
    description:
      'List the SSH hosts configured in hosts.yaml, with user, address and auth type. ' +
      'Call this first when you do not know which alias to use.',
    inputSchema: {},
  },
  async () => {
    try {
      const hosts = loadHosts();
      if (hosts.size === 0) return text('no hosts configured');
      const lines = [...hosts.values()].map((h) => {
        const auth = h.passwordEnv
          ? `password ${h.passwordEnv}${lookupEnv(h.passwordEnv) ? '' : ' (NOT SET)'}`
          : h.keyEnv
            ? `key ${h.keyEnv}${lookupEnv(h.keyEnv) ? '' : ' (NOT SET)'}`
            : 'NO AUTH CONFIGURED';
        const become = h.become
          ? `  become ${h.become.method} ${h.become.user} via ${h.become.passwordEnv}` +
            (lookupEnv(h.become.passwordEnv) ? '' : ' (NOT SET)')
          : '';
        return `${h.name}  ${h.user}@${h.host}:${h.port}  ${auth}${become}`;
      });
      return text(lines.join('\n'));
    } catch (err) {
      return failure(err);
    }
  },
);

server.registerTool(
  'run',
  {
    title: 'Run a command over SSH',
    description:
      'Run a shell command on a configured host. The command is sent verbatim to `bash -s` on stdin, ' +
      'so quotes, pipes, globs and $VARIABLES work as written — do not escape them for the local shell. ' +
      'If the host has a `become` block it runs as that user (usually root); escalation is per command, ' +
      'and `read`/`write` stay as the login user. ' +
      'Use it for logs (tail, grep), service status, disk/process/memory checks, package and config inspection. ' +
      'Returns exit code, stdout, stderr and duration. Non-zero exit is a result, not a failure.',
    inputSchema: {
      host: z.string().describe('Host alias from hosts.yaml'),
      command: z.string().describe('Shell command, sent verbatim to bash on the remote host'),
      timeout_ms: z
        .number()
        .int()
        .positive()
        .max(600_000)
        .optional()
        .describe('Kill the command after this many milliseconds (default 60000)'),
    },
  },
  async ({ host, command, timeout_ms }) => {
    try {
      const result = await run(host, command, timeout_ms);
      const header = [
        `exit ${result.exitCode}`,
        `${result.durationMs} ms`,
        result.timedOut ? `TIMED OUT after ${timeout_ms ?? 60_000} ms` : null,
        result.warning ? `note: ${result.warning}` : null,
      ]
        .filter(Boolean)
        .join(' | ');

      const body = [
        header,
        result.stdout ? `--- stdout ---\n${result.stdout}` : '--- stdout ---\n(empty)',
        result.stderr ? `--- stderr ---\n${result.stderr}` : null,
        result.truncated ? '[output truncated]' : null,
      ]
        .filter(Boolean)
        .join('\n');

      return { ...text(body), isError: result.timedOut };
    } catch (err) {
      return failure(err);
    }
  },
);

server.registerTool(
  'read',
  {
    title: 'Read a remote file',
    description:
      'Read a file from a host over SFTP (first 256 KB by default). Directories return an entry listing. ' +
      'Binary files are returned base64-encoded.',
    inputSchema: {
      host: z.string().describe('Host alias from hosts.yaml'),
      path: z.string().describe('Absolute path on the remote host'),
      max_bytes: z.number().int().positive().max(8_388_608).optional(),
    },
  },
  async ({ host, path, max_bytes }) => {
    try {
      const result = await read(host, path, max_bytes);
      if (result.type === 'directory') {
        const listing = result.entries
          .map((e) => `${e.type === 'dir' ? 'd' : '-'} ${String(e.size).padStart(10)} ${e.name}`)
          .join('\n');
        return text(`${result.path} (directory)\n${listing}`);
      }
      const note = result.truncated
        ? `\n[truncated: showing ${max_bytes ?? 262_144} of ${result.size} bytes]`
        : '';
      return text(`${result.path} (${result.size} bytes, ${result.encoding})${note}\n${result.content}`);
    } catch (err) {
      return failure(err);
    }
  },
);

server.registerTool(
  'write',
  {
    title: 'Write a remote file',
    description:
      'Write a text file on a host over SFTP. Overwrites silently, so read the file first. ' +
      'Prefer run() with a normal install command unless you are patching a specific line.',
    inputSchema: {
      host: z.string().describe('Host alias from hosts.yaml'),
      path: z.string().describe('Absolute path on the remote host'),
      content: z.string().describe('Full file contents to write'),
    },
  },
  async ({ host, path, content }) => {
    try {
      const result = await write(host, path, content);
      return text(`wrote ${result.bytes} bytes to ${result.path}`);
    } catch (err) {
      return failure(err);
    }
  },
);

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(
  `sshmcp ready (config: ${configPath}, secrets: ${hasSecretsFile() ? secretsPath : 'none'})`,
);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    closeAll();
    process.exit(0);
  });
}
