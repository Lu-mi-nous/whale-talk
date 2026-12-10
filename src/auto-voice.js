import { createSummarizer } from './context-memory.js';
import { normalizeTtsText } from './tts.js';
import { normalizeVoiceInstruction, voiceDeliverySchema } from './voice-delivery.js';

const VOICE_SYSTEM_PROMPT = [
  '为已经写好的 QQ 回复选一段自然的朗读方式。line 是确定的台词，context 和 replyTo 只提供语境。',
  '返回形如 {"instruction":"语气说明","emphasis":["重读词"],"speed":1} 的 JSON 对象。instruction 用一句简短的话说明口吻、停顿或句尾。',
  'emphasis 选择台词中能唯一定位、对意思有用的重读词，优先选一处，最多两处。平直的接话可返回空数组。',
  'speed 可选，1 是正常语速。voice 是已有的读法。台词原样保留，输出里只写读法。'
].join('\n');

function isValidEmphasis(text, words) {
  if (!words) return false;
  const spans = [];
  for (const word of words) {
    const start = text.indexOf(word);
    const end = start + word.length;
    if (start < 0 || start !== text.lastIndexOf(word) || !/[\p{L}\p{N}]/u.test(word) || /[<>\[\]]/.test(word)) return false;
    if (spans.some(([left, right]) => start < right && left < end)) return false;
    spans.push([start, end]);
  }
  return true;
}

function readDelivery(text, value) {
  const parsed = voiceDeliverySchema.safeParse(value);
  if (!parsed.success || !parsed.data) return {};
  const { instruction, emphasis, speed } = parsed.data;
  return {
    instruction: normalizeVoiceInstruction(instruction) || undefined,
    emphasis: isValidEmphasis(text, emphasis) ? emphasis : undefined,
    speed
  };
}

export function createAutoVoicePlanner({
  getModelConfig, getRecentMessages, redact = (text) => text, onAttempt, createSummarizerFn = createSummarizer
}) {
  const messageText = (message) => redact(String(message?.plain ?? message?.text ?? '').trim().slice(0, 160));

  return async function planAutoVoice({ key, text, voice, quoted }) {
    const spoken = normalizeTtsText(text, { punctuate: false });
    if (!spoken) return null;
    const supplied = readDelivery(spoken, voice);
    if (supplied.instruction && supplied.emphasis) return supplied;

    const recent = (getRecentMessages(key) ?? []).slice(-4)
      .map((message) => ({ speaker: message?.isSelf ? '机器人' : '对方', text: messageText(message) }))
      .filter((message) => message.text);
    const replyTo = messageText(quoted);
    const prompt = JSON.stringify({ line: redact(spoken), context: recent, replyTo, voice: supplied });
    const config = getModelConfig();
    const summarize = createSummarizerFn({
      baseUrl: config.gatewayUrl,
      apiKey: config.apiKey || process.env.LOCAL_MODEL_API_KEY || '',
      model: config.model,
      systemPrompt: VOICE_SYSTEM_PROMPT,
      timeoutMs: 10000,
      maxTokens: 768,
      onAttempt
    });
    try {
      const raw = await summarize(prompt, { key });
      const decoded = JSON.parse(String(raw).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
      const generated = readDelivery(spoken, decoded);
      const instruction = supplied.instruction ?? generated.instruction;
      const emphasis = supplied.emphasis ?? generated.emphasis;
      const speed = supplied.speed ?? generated.speed;
      return instruction && emphasis ? { instruction, emphasis, speed } : null;
    } catch {
      return null;
    }
  };
}
