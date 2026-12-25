import { Router, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';

const router = Router();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CACHE_DIR = path.join(__dirname, '..', '..', 'cache', 'tts');
fs.mkdirSync(CACHE_DIR, { recursive: true });

export type SupportedLang = 'en' | 'kn' | 'te' | 'hi';

export const NEURAL_VOICES: Record<SupportedLang, { voice: string; locale: string; label: string }> = {
  en: { voice: 'en-IN-NeerjaNeural', locale: 'en-IN', label: 'English (India) - Neerja Neural' },
  kn: { voice: 'kn-IN-SapnaNeural', locale: 'kn-IN', label: 'Kannada - Sapna Neural' },
  te: { voice: 'te-IN-ShrutiNeural', locale: 'te-IN', label: 'Telugu - Shruti Neural' },
  hi: { voice: 'hi-IN-SwaraNeural', locale: 'hi-IN', label: 'Hindi - Swara Neural' },
};

const inFlight = new Map<string, Promise<Buffer>>();

function isSupportedLang(val: unknown): val is SupportedLang {
  return val === 'en' || val === 'kn' || val === 'te' || val === 'hi';
}

function getCacheKey(lang: SupportedLang, text: string): string {
  const voice = NEURAL_VOICES[lang].voice;
  return crypto.createHash('sha256').update(`${TTS_CACHE_VERSION}|${lang}|${voice}|${text}`).digest('hex');
}

const TTS_CACHE_VERSION = 'v2-mixed-script';

type Segment = { lang: SupportedLang; text: string };

const ENGLISH_PRONUNCIATIONS: Array<[RegExp, string]> = [
  [/Code\s*2\s*Learn/gi, 'Code to Learn'],
  [/Learn\s*2\s*Code/gi, 'Learn to Code'],
];

function prepareEnglishRun(text: string): string {
  let out = text;
  for (const [re, rep] of ENGLISH_PRONUNCIATIONS) out = out.replace(re, rep);
  return out.replace(/_/g, ' ');
}

const isLatinLetter = (ch: string) => /[A-Za-z]/.test(ch);
const isIndicLetter = (ch: string) => /[\u0900-\u0D7F]/.test(ch);

export function segmentByScript(text: string, nativeLang: SupportedLang): Segment[] {
  if (nativeLang === 'en') return [{ lang: 'en', text: prepareEnglishRun(text) }];

  const runs: Segment[] = [];
  let current: Segment | null = null;
  let pendingNeutral = '';

  for (const ch of text) {
    const kind: SupportedLang | null = isLatinLetter(ch) ? 'en' : isIndicLetter(ch) ? nativeLang : null;
    if (kind === null) {
      if (current) current.text += ch;
      else pendingNeutral += ch;
      continue;
    }
    if (!current || current.lang !== kind) {
      if (current) runs.push(current);
      current = { lang: kind, text: pendingNeutral };
      pendingNeutral = '';
    }
    current.text += ch;
  }
  if (current) runs.push(current);
  else if (pendingNeutral.trim()) runs.push({ lang: nativeLang, text: pendingNeutral });

  return runs
    .map((r) => (r.lang === 'en' ? { ...r, text: prepareEnglishRun(r.text) } : r))
    .filter((r) => r.text.trim().length > 0);
}

async function synthesizeSegment(lang: SupportedLang, text: string): Promise<Buffer> {
  const { voice } = NEURAL_VOICES[lang];
  const key = crypto.createHash('sha256').update(`${TTS_CACHE_VERSION}|seg|${voice}|${text}`).digest('hex');
  const filePath = path.join(CACHE_DIR, `${key}.mp3`);
  if (fs.existsSync(filePath) && fs.statSync(filePath).size > 0) return fs.readFileSync(filePath);

  const tts = new MsEdgeTTS();
  await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
  const { audioStream } = tts.toStream(text, { rate: '-4%', pitch: '+0Hz' });
  const chunks: Buffer[] = [];
  for await (const chunk of audioStream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const buf = Buffer.concat(chunks);
  if (buf.length < 128) throw new Error(`Empty audio returned for ${lang} (${voice})`);
  fs.writeFileSync(filePath, buf);
  return buf;
}

async function synthesizeNeuralMp3(lang: SupportedLang, text: string): Promise<{ buffer: Buffer; cached: boolean }> {
  const cleanText = text.trim().slice(0, 1500);
  if (!cleanText) {
    throw new Error('Text is required for speech synthesis');
  }

  const key = getCacheKey(lang, cleanText);
  const filePath = path.join(CACHE_DIR, `${key}.mp3`);

  if (fs.existsSync(filePath)) {
    const stat = fs.statSync(filePath);
    if (stat.size > 0) {
      return { buffer: fs.readFileSync(filePath), cached: true };
    }
  }

  let promise = inFlight.get(key);
  if (!promise) {
    promise = (async () => {
      const segments = segmentByScript(cleanText, lang);
      const parts: Buffer[] = [];
      for (const seg of segments) {
        parts.push(await synthesizeSegment(seg.lang, seg.text));
      }
      const buf = Buffer.concat(parts);
      if (buf.length < 128) {
        throw new Error(`Empty audio returned for ${lang}`);
      }
      fs.writeFileSync(filePath, buf);
      return buf;
    })().finally(() => {
      inFlight.delete(key);
    });
    inFlight.set(key, promise);
  }

  const buffer = await promise;
  return { buffer, cached: false };
}

router.get('/voices', (_req: Request, res: Response) => {
  res.json({ voices: NEURAL_VOICES });
});

router.get('/audio', async (req: Request, res: Response) => {
  const langParam = String(req.query.lang || '').toLowerCase();
  const textParam = String(req.query.text || '');

  if (!isSupportedLang(langParam)) {
    res.status(400).json({ error: `Unsupported language "${langParam}". Expected one of: en, kn, te, hi.` });
    return;
  }

  if (!textParam.trim()) {
    res.status(400).json({ error: 'Missing query parameter "text".' });
    return;
  }

  try {
    const { buffer } = await synthesizeNeuralMp3(langParam, textParam);
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', String(buffer.length));
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Cache-Control', 'public, max-age=604800');
    res.setHeader('X-TTS-Language', NEURAL_VOICES[langParam].locale);
    res.setHeader('X-TTS-Voice', NEURAL_VOICES[langParam].voice);
    res.send(buffer);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Neural TTS synthesis failed';
    res.status(502).json({
      error: `Voice narration unavailable for ${NEURAL_VOICES[langParam].label}: ${message}`,
      lang: langParam,
      voice: NEURAL_VOICES[langParam].voice,
    });
  }
});

router.get('/check', async (req: Request, res: Response) => {
  const langParam = String(req.query.lang || '').toLowerCase();
  const textParam = String(req.query.text || '');

  if (!isSupportedLang(langParam)) {
    res.status(400).json({ ok: false, error: `Unsupported language "${langParam}".` });
    return;
  }

  const sampleText =
    textParam.trim() ||
    (langParam === 'kn'
      ? 'ಕೋಡ್ ಟು ಲರ್ನ್ ಪರೀಕ್ಷಾ ಧ್ವನಿ.'
      : langParam === 'te'
        ? 'కోడ్ టు లెర్న్ పరీక్షా వాయిస్.'
        : langParam === 'hi'
          ? 'कोड टू लर्न परीक्षण आवाज़।'
          : 'Code2Learn neural voice test.');

  try {
    const { buffer, cached } = await synthesizeNeuralMp3(langParam, sampleText);
    res.json({
      ok: true,
      lang: langParam,
      locale: NEURAL_VOICES[langParam].locale,
      voice: NEURAL_VOICES[langParam].voice,
      bytes: buffer.length,
      cached,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Synthesis failed';
    res.status(502).json({
      ok: false,
      lang: langParam,
      locale: NEURAL_VOICES[langParam].locale,
      voice: NEURAL_VOICES[langParam].voice,
      error: message,
    });
  }
});

export default router;
