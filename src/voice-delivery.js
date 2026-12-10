import { z } from 'zod';

export const DEFAULT_COSYVOICE_URL = 'http://127.0.0.1:50000';
const MAX_INSTRUCTION_CHARS = 120;
const emphasisWords = z.array(z.string().trim().min(1).max(32)).max(2);

export const voiceDeliverySchema = z.object({
  instruction: z.string().trim().min(1).max(MAX_INSTRUCTION_CHARS).optional()
    .describe('按对话写一句简短的读法。可以点明哪里稍停、语气怎么转、句尾上扬或收轻。'),
  emphasis: emphasisWords.optional()
    .describe('需要重读时，从台词中照抄能唯一定位的词或短语，通常一个，最多两个。'),
  speed: z.number().min(0.5).max(2).optional()
    .describe('整句语速倍率。1.0 正常，0.9 稍慢，1.1 稍快。')
}).optional().describe('CosyVoice3 模型模式的读法，也可随普通回复一起提供，自动转成语音时生效。正文只写要念的台词。');

export function ttsProvider(config = {}) {
  return config.provider === 'cosyvoice3' ? 'cosyvoice3' : 'sovits';
}

export function normalizeCosyVoiceUrl(value) {
  try {
    const url = new URL(String(value || DEFAULT_COSYVOICE_URL).trim());
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return '';
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return '';
    return url.origin;
  } catch {
    return '';
  }
}

export function normalizeVoiceInstruction(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/<\|[^<>]*\|>/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_INSTRUCTION_CHARS);
}

const MOOD_INSTRUCTIONS = {
  laugh: '带一点笑意，轻快地说。',
  happy: '语气轻快，有一点开心。',
  proud: '用轻松得意的语气说。',
  sad: '声音放轻，语气低落一些。',
  angry: '有一点不满，表达克制。',
  shy: '有点不好意思，轻声说。',
  cute: '语气自然，带一点撒娇。',
  confused: '语气里带一点疑惑。'
};

export function resolveCosyVoiceDelivery(config, { voice, mood, preview = false } = {}) {
  const choose = preview || config.voiceMode !== 'fixed';
  const speed = choose && Number.isFinite(voice?.speed) ? voice.speed
    : Number.isFinite(config.speed) ? config.speed : 1;
  const instruction = (choose ? normalizeVoiceInstruction(voice?.instruction) : '')
    || normalizeVoiceInstruction(config.defaultInstruction)
    || (choose && Object.hasOwn(MOOD_INSTRUCTIONS, mood) ? MOOD_INSTRUCTIONS[mood] : '');
  const emphasis = choose && voice?.emphasis ? emphasisWords.safeParse(voice.emphasis) : null;
  return {
    instruction,
    speed: Math.round(Math.min(2, Math.max(0.5, speed)) * 1000) / 1000,
    ...(emphasis?.success && emphasis.data.length ? { emphasis: emphasis.data } : {})
  };
}
