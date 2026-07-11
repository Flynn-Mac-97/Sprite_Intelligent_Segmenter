import fs from 'node:fs';
import path from 'node:path';

loadDotEnv();

export const DEFAULT_MODEL = process.env.OPENAI_IMAGE_MODEL ?? 'gpt-image-2';

export function hasEnvApiKey() {
  return Boolean(process.env.OPENAI_API_KEY);
}

export async function regenerateWithOpenAI(body, apiKeyOverride = '') {
  const apiKey = apiKeyOverride || String(body?.apiKey ?? '').trim() || process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('Add an OpenAI API key in the app or set OPENAI_API_KEY.');
  }

  const prompt = String(body?.prompt ?? '').trim();
  if (!prompt) throw new Error('A prompt is required.');

  const sprite = body?.sprite;
  if (!sprite?.dataUrl) throw new Error('A sprite image is required.');

  const refs = Array.isArray(body?.styleReferences) ? body.styleReferences : [];
  const model = String(body?.model || DEFAULT_MODEL);
  const size = String(body?.size || '1024x1024');
  const quality = String(body?.quality || 'auto');
  const background = String(body?.background || 'transparent');
  const count = clampInteger(Number(body?.count ?? 1), 1, 4);

  const images = [];
  for (let i = 0; i < count; i++) {
    const json = await callOpenAI({
      apiKey,
      model,
      prompt,
      sprite,
      refs,
      size,
      quality,
      background,
    });
    images.push(...extractOpenAIImages(json));
  }

  if (images.length === 0) throw new Error('OpenAI returned no image data.');
  return { images, model };
}

async function callOpenAI({ apiKey, model, prompt, sprite, refs, size, quality, background }) {
  const form = new FormData();
  form.set('model', model);
  form.set('prompt', prompt);
  form.set('size', size);
  form.set('quality', quality);
  form.set('background', background);
  form.set('output_format', 'png');
  form.append('image[]', dataUrlToFile(sprite.dataUrl), 'sprite.png');
  for (let i = 0; i < Math.min(refs.length, 15); i++) {
    const ref = refs[i];
    if (ref?.dataUrl) form.append('image[]', dataUrlToFile(ref.dataUrl), `style-reference-${i + 1}.png`);
  }

  const response = await fetch(`${process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1'}/images/edits`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
    },
    body: form,
  });

  const raw = await response.text();
  const json = raw ? safeParseJson(raw) : null;
  if (!response.ok) {
    const upstreamMessage = json?.error?.message
      ?? json?.message
      ?? trimForError(raw)
      ?? response.statusText
      ?? 'unknown upstream error';
    throw new Error(`OpenAI image generation failed (${response.status}): ${upstreamMessage}`);
  }
  if (!json) throw new Error('OpenAI returned a non-JSON image generation response.');
  return json;
}

function extractOpenAIImages(json) {
  const data = Array.isArray(json?.data) ? json.data : [];
  const images = [];
  for (const image of data) {
    if (typeof image?.b64_json === 'string') {
      images.push({ dataUrl: `data:image/png;base64,${image.b64_json}`, revisedPrompt: image.revised_prompt ?? null });
    }
  }
  return images;
}

function dataUrlToFile(dataUrl) {
  const match = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) throw new Error('A regeneration image was invalid. Please try again.');
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length === 0 || bytes.length > 50 * 1024 * 1024) {
    throw new Error('Each regeneration image must be between 1 byte and 50 MB.');
  }
  return new Blob([bytes], { type: match[1] });
}

function safeParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function trimForError(raw) {
  if (typeof raw !== 'string') return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, 500);
}

function clampInteger(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;

  const text = fs.readFileSync(envPath, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
