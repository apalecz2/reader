/* @reader/ai: the skip-clean pipeline (rules, prompts, validation, processors), model
 * providers, the task registry and transports. Browser-safe; '@reader/ai/node' adds
 * claude -p. */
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
export { AnthropicAPI, ANTHROPIC_PRICES } from './providers/anthropic';
export { OpenAICompat } from './providers/openaiCompat';
