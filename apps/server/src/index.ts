/* Entry point: npm run start -w @reader/server (see config.ts for the environment). */
import { buildApp } from './app';
import { loadConfig } from './config';

const config = loadConfig();
const app = await buildApp({ config, logger: true });
app.log.info({ data: config.dataDir, web: config.webDir, models: config.modelsDir, voice: config.voiceUrl, runner: config.runner.url ?? null }, 'reader server');
if (!config.webDir) app.log.warn('no built app found (npm run build, or READER_WEB_DIR): serving the API only');
if (!config.runner.url || !config.runner.key) app.log.warn('claude-runner is not configured (CLAUDE_RUNNER_URL, CLAUDE_RUNNER_KEY): AI clean-up is off');

const stop = async () => { await app.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

await app.listen({ host: config.host, port: config.port });
