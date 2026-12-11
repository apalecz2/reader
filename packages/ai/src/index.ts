/* @reader/ai: the skip-clean pipeline (rules, prompts, validation, processors), the
 * claude-runner provider, the task registry and transports. The browser uses the rules,
 * the cost estimate and ServerTransport; AI itself only runs as a reader server job
 * ('@reader/ai/server' lists the server's profiles). */
export * from './base';
export * from './doc';
export * from './prompts';
export * as rules from './rules';
export * as spoken from './spoken';
export { checkSay, romanValue } from './spoken';
export * from './validate';
export * from './processors';
export * from './pipeline';
export * from './profiles';
export * from './tasks';
export * from './transports';
export * from './cost';
export * from './score';
export { ClaudeRunner, runnerInput, retryAfterSeconds } from './providers/claudeRunner';
export * from './external';
