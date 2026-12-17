/* Entry point: npm run start -w @reader/server (see config.ts for the environment). */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { buildApp } from './app';
import { loadConfig } from './config';

const config = loadConfig();
const app = await buildApp({ config, logger: true });
app.log.info({ data: config.dataDir, web: config.webDir, models: config.modelsDir, voice: config.voiceUrl, runner: config.runner.url ?? null }, 'reader server');
if (!config.webDir) app.log.warn('no built app found (npm run build, or READER_WEB_DIR): serving the API only');
// the in-browser voice downloads these (tools/voice-assets/export.py); without them it is unavailable
if (!config.modelsDir || !existsSync(join(config.modelsDir, 'kokoro-timed-fp32.onnx')) || !existsSync(join(config.modelsDir, 'voices', 'voices.json'))) {
  app.log.warn(`no voice model files ${config.modelsDir ? `in ${config.modelsDir}` : '(READER_MODELS_DIR)'}: the in-browser natural voice is off (export them with tools/voice-assets/export.py)`);
}
if (!config.voiceUrl) app.log.info('no voice server (READER_VOICE_URL): devices without WebGPU use browser voices');
if (!config.runner.url || !config.runner.key) app.log.warn('claude-runner is not configured (CLAUDE_RUNNER_URL, CLAUDE_RUNNER_KEY): AI clean-up is off');

const stop = async () => { await app.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

await app.listen({ host: config.host, port: config.port });
