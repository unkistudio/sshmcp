import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = path.join(here, '..', 'src', 'mcp.js');

const host = process.argv[2];
if (!host) {
  console.error('usage: node test/smoke.mjs <host-alias>');
  process.exit(2);
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  env: process.env,
  stderr: 'inherit',
});

const client = new Client({ name: 'sshmcp-smoke', version: '0.0.0' });
await client.connect(transport);

function show(label, result) {
  const body = (result.content ?? [])
    .map((part) => part.text ?? '')
    .join('\n')
    .trim();
  const lines = body.split('\n');
  const preview = lines.slice(0, 10).join('\n');
  const more = lines.length > 10 ? `\n... (${lines.length - 10} more lines)` : '';
  console.log(`\n### ${label}${result.isError ? ' [ERROR]' : ''}\n${preview}${more}`);
}

const tools = await client.listTools();
show('tools', { content: [{ text: tools.tools.map((t) => t.name).join(', ') }] });

show('hosts', await client.callTool({ name: 'hosts', arguments: {} }));

show(
  'run basic',
  await client.callTool({
    name: 'run',
    arguments: { host, command: 'hostname; id -un; . /etc/os-release; echo "$PRETTY_NAME"' },
  }),
);

show(
  'run quoting',
  await client.callTool({
    name: 'run',
    arguments: {
      host,
      command: `psql -U postgres -Atc "select 1 as \\"one\\", 'two' as \\"two\\"" | tr '\\n' ' '`,
    },
  }),
);

show(
  'read',
  await client.callTool({
    name: 'read',
    arguments: { host, path: '/etc/ssh/sshd_config', max_bytes: 300 },
  }),
);

show(
  'write',
  await client.callTool({
    name: 'write',
    arguments: { host, path: '/tmp/sshmcp-smoke.txt', content: 'hello from sshmcp\n' },
  }),
);

show(
  'read back',
  await client.callTool({ name: 'read', arguments: { host, path: '/tmp/sshmcp-smoke.txt' } }),
);

show(
  'cleanup',
  await client.callTool({
    name: 'run',
    arguments: { host, command: 'rm -f /tmp/sshmcp-smoke.txt && echo cleaned' },
  }),
);

await client.close();
