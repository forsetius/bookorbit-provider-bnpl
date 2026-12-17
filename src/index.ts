import { readFileSync } from 'node:fs';
import { createBnDataSearch } from './bn-data.ts';
import { createProvider } from './provider.ts';
import { createProviderServer } from './server.ts';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const portText = process.env.PORT ?? '8080';
const port = Number(portText);
if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 1 || port > 65_535) {
  throw new Error('PORT must be an integer from 1 to 65535');
}
const authToken = process.env.AUTH_TOKEN;
if (authToken && !/^[!-~]+$/.test(authToken)) {
  throw new Error('AUTH_TOKEN must contain only visible ASCII characters');
}

const server = createProviderServer({
  provider: createProvider(createBnDataSearch(version)),
  version,
  ...(authToken ? { authToken } : {}),
  logFailure: (operation, status, elapsedMilliseconds, reason) => {
    console.warn(JSON.stringify({ operation, status, elapsedMilliseconds, reason }));
  },
});
server.listen(port, '0.0.0.0', () => console.info(`BookOrbit BN Data provider ${version} listening on port ${port}`));

function shutdown(): void {
  server.close();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
