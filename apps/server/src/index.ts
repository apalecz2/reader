/* Entry point: npm run start -w @reader/server (see config.ts for the environment). */
import { buildApp } from './app';
import { loadConfig } from './config';

const config = loadConfig();
const app = await buildApp({ config, logger: true });
if (!config.token) app.log.warn('no READER_OWNER_TOKEN: only this computer can reach the server, without a token');

const stop = async () => { await app.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

await app.listen({ host: config.host, port: config.port });
