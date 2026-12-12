import { DurableObject } from 'cloudflare:workers';

interface Env {
  AZURE_SPEECH_KEY: string;
  AZURE_SPEECH_REGION: string;
  ALLOWED_ORIGIN?: string;
  SPEECH_ENABLED?: string;
  SYNTHESIS_LIMITER: { limit(options: { key: string }): Promise<{ success: boolean }> };
  SPEECH_QUOTA: DurableObjectNamespace;
}

const MAX_TEXT_LENGTH = 2500;
const MAX_BODY_BYTES = 12_000;
// Conservative hard quotas; adjust only after reviewing actual Azure usage and cost.
const DAILY_REQUEST_LIMIT_GLOBAL = 3000;
const DAILY_CHARACTER_LIMIT_GLOBAL = 1_000_000;
const MONTHLY_CHARACTER_LIMIT_GLOBAL = 10_000_000;
const DAILY_REQUEST_LIMIT_PER_IP = 100;
const DAILY_CHARACTER_LIMIT_PER_IP = 50_000;
const ALLOWED_VOICES = {
  female: 'en-IN-NeerjaNeural',
  male: 'en-IN-PrabhatIndicNeural',
} as const;

function corsHeaders(origin: string, allowedOrigin: string) {
  const allowed = allowedOrigin.split(',').map(value => value.trim());
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : allowed[0] ?? '',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}

function xmlEscape(value: string) {
  return value.replace(/[<>&'\"]/g, character => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;',
  })[character] ?? character);
}

async function readLimitedJson(request: Request): Promise<{ body?: unknown; error?: 'too-large' | 'invalid' }> {
  const reader = request.body?.getReader();
  if (!reader) return { error: 'invalid' };

  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel();
        return { error: 'too-large' };
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { body: JSON.parse(new TextDecoder().decode(bytes)) as unknown };
  } catch {
    return { error: 'invalid' };
  }
}


/**
 * Strongly consistent global and per-IP quotas.
 * Raw IP addresses are hashed before storage and are never persisted.
 * All quota updates are performed atomically in one SQLite transaction.
 */
export class SpeechQuota extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS daily_usage (
        period TEXT NOT NULL,
        scope TEXT NOT NULL,
        request_count INTEGER NOT NULL,
        character_count INTEGER NOT NULL,
        PRIMARY KEY (period, scope)
      );
      CREATE TABLE IF NOT EXISTS monthly_usage (
        period TEXT PRIMARY KEY,
        request_count INTEGER NOT NULL,
        character_count INTEGER NOT NULL
      );
    `);
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST' || new URL(request.url).pathname !== '/consume') {
      return Response.json({ error: 'Ruta no disponible.' }, { status: 404 });
    }

    let payload: { ip?: unknown; characters?: unknown };
    try {
      payload = await request.json() as { ip?: unknown; characters?: unknown };
    } catch {
      return Response.json({ error: 'Solicitud de cuota inválida.' }, { status: 400 });
    }
    if (typeof payload.ip !== 'string' || payload.ip.length > 128 ||
        !Number.isSafeInteger(payload.characters) || (payload.characters as number) < 1 ||
        (payload.characters as number) > MAX_TEXT_LENGTH) {
      return Response.json({ error: 'Solicitud de cuota inválida.' }, { status: 400 });
    }

    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload.ip));
    const ipHash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const characters = payload.characters as number;
    const result = this.ctx.storage.transactionSync(() => {
      // Keep only the current daily and monthly windows to bound storage growth.
      this.ctx.storage.sql.exec('DELETE FROM daily_usage WHERE period < ?', day);
      this.ctx.storage.sql.exec('DELETE FROM monthly_usage WHERE period < ?', month);

      const readDaily = (scope: string) => this.ctx.storage.sql.exec<{ request_count: number; character_count: number }>(
        'SELECT request_count, character_count FROM daily_usage WHERE period = ? AND scope = ?',
        day, scope
      ).toArray()[0] ?? { request_count: 0, character_count: 0 };
      const globalDay = readDaily('global');
      const ipDay = readDaily(`ip:${ipHash}`);
      const globalMonth = this.ctx.storage.sql.exec<{ request_count: number; character_count: number }>(
        'SELECT request_count, character_count FROM monthly_usage WHERE period = ?', month
      ).toArray()[0] ?? { request_count: 0, character_count: 0 };

      if (globalDay.request_count + 1 > DAILY_REQUEST_LIMIT_GLOBAL)
        return { allowed: false, reason: 'daily_global_requests', retry: 'mañana' };
      if (globalDay.character_count + characters > DAILY_CHARACTER_LIMIT_GLOBAL)
        return { allowed: false, reason: 'daily_global_characters', retry: 'mañana' };
      if (globalMonth.character_count + characters > MONTHLY_CHARACTER_LIMIT_GLOBAL)
        return { allowed: false, reason: 'monthly_global_characters', retry: 'el próximo mes' };
      if (ipDay.request_count + 1 > DAILY_REQUEST_LIMIT_PER_IP)
        return { allowed: false, reason: 'daily_ip_requests', retry: 'mañana' };
      if (ipDay.character_count + characters > DAILY_CHARACTER_LIMIT_PER_IP)
        return { allowed: false, reason: 'daily_ip_characters', retry: 'mañana' };

      this.ctx.storage.sql.exec(`
        INSERT INTO daily_usage(period, scope, request_count, character_count)
        VALUES (?, 'global', 1, ?)
        ON CONFLICT(period, scope) DO UPDATE SET
          request_count = request_count + 1,
          character_count = character_count + excluded.character_count
      `, day, characters);
      this.ctx.storage.sql.exec(`
        INSERT INTO daily_usage(period, scope, request_count, character_count)
        VALUES (?, ?, 1, ?)
        ON CONFLICT(period, scope) DO UPDATE SET
          request_count = request_count + 1,
          character_count = character_count + excluded.character_count
      `, day, `ip:${ipHash}`, characters);
      this.ctx.storage.sql.exec(`
        INSERT INTO monthly_usage(period, request_count, character_count)
        VALUES (?, 1, ?)
        ON CONFLICT(period) DO UPDATE SET
          request_count = request_count + 1,
          character_count = character_count + excluded.character_count
      `, month, characters);
      return { allowed: true };
    });

    if (!result.allowed) {
      return Response.json({
        error: 'Se alcanzó el límite de uso del servicio de voz.',
        code: result.reason,
        retry: result.retry,
      }, { status: 429 });
    }
    return Response.json({ allowed: true });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const origin = request.headers.get('Origin') ?? '';
    const allowedOrigin = env.ALLOWED_ORIGIN ?? 'https://horaciosalvatierrag-cell.github.io,http://localhost:3000';
    const headers = corsHeaders(origin, allowedOrigin);
    const isAllowedOrigin = Boolean(origin && allowedOrigin.split(',').map(value => value.trim()).includes(origin));

    if (request.method === 'OPTIONS') {
      if (!isAllowedOrigin) return Response.json({ error: 'Origen no permitido.' }, { status: 403, headers });
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== 'POST') return Response.json({ error: 'Usa POST para sintetizar voz.' }, { status: 405, headers });
    if (!isAllowedOrigin) return Response.json({ error: 'Origen no permitido.' }, { status: 403, headers });

    const clientIp = request.headers.get('CF-Connecting-IP') ?? 'local-development';
    try {
      const rateLimit = await env.SYNTHESIS_LIMITER.limit({ key: clientIp });
      if (!rateLimit.success) return Response.json({ error: 'Límite de solicitudes alcanzado. Intenta de nuevo en un minuto.' }, { status: 429, headers });
    } catch {
      return Response.json({ error: 'El control de consumo no está disponible temporalmente.' }, { status: 503, headers });
    }

    if (env.SPEECH_ENABLED === 'false') return Response.json({ error: 'El servicio de voz está pausado temporalmente.' }, { status: 503, headers });

    if (!env.AZURE_SPEECH_KEY || !env.AZURE_SPEECH_REGION) return Response.json({ error: 'El servicio de voz no está configurado.' }, { status: 503, headers });

    const contentLength = Number(request.headers.get('Content-Length') ?? 0);
    if (contentLength > MAX_BODY_BYTES) return Response.json({ error: 'La solicitud es demasiado grande.' }, { status: 413, headers });
    const parsed = await readLimitedJson(request);
    if (parsed.error === 'too-large') return Response.json({ error: 'La solicitud es demasiado grande.' }, { status: 413, headers });
    if (parsed.error || !parsed.body || typeof parsed.body !== 'object') return Response.json({ error: 'Solicitud JSON inválida.' }, { status: 400, headers });
    const body = parsed.body as { text?: unknown; gender?: unknown; rate?: unknown };

    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > MAX_TEXT_LENGTH) return Response.json({ error: `El texto debe tener entre 1 y ${MAX_TEXT_LENGTH} caracteres.` }, { status: 400, headers });

    // Apply atomic daily/monthly quotas before any billable Azure request.
    try {
      const quotaId = env.SPEECH_QUOTA.idFromName('global-speech-quota');
      const quotaStub = env.SPEECH_QUOTA.get(quotaId);
      const quotaResponse = await quotaStub.fetch('https://speech-quota.internal/consume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: clientIp, characters: [...text].length }),
      });
      if (quotaResponse.status === 429) {
        const quotaBody = await quotaResponse.json();
        return Response.json(quotaBody, { status: 429, headers });
      }
      if (!quotaResponse.ok) {
        return Response.json({ error: 'El control de cuota no está disponible. Intenta más tarde.' }, { status: 503, headers });
      }
    } catch {
      // Fail closed: never contact Azure when quota enforcement is unavailable.
      return Response.json({ error: 'El control de cuota no está disponible temporalmente.' }, { status: 503, headers });
    }

    const gender = body.gender === 'male' ? 'male' : 'female';
    const rate = typeof body.rate === 'number' ? Math.min(1.2, Math.max(0.7, body.rate)) : 1;
    const ratePercent = `${rate >= 1 ? '+' : ''}${Math.round((rate - 1) * 100)}%`;
    const region = env.AZURE_SPEECH_REGION.toLowerCase().replace(/[^a-z0-9-]/g, '');
    const ssml = `<speak version="1.0" xml:lang="en-IN"><voice name="${ALLOWED_VOICES[gender]}"><prosody rate="${ratePercent}">${xmlEscape(text)}</prosody></voice></speak>`;

    try {
      const azureResponse = await fetch(`https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`, {
        method: 'POST',
        headers: {
          'Ocp-Apim-Subscription-Key': env.AZURE_SPEECH_KEY,
          'Content-Type': 'application/ssml+xml',
          'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
          'User-Agent': 'EnglishLearningApp',
        },
        body: ssml,
      });
      if (!azureResponse.ok) {
        return Response.json({ error: `El servicio de voz respondió ${azureResponse.status}.` }, { status: 502, headers });
      }
      return new Response(azureResponse.body, { status: 200, headers: { ...headers, 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' } });
    } catch {
      return Response.json({ error: 'No fue posible conectar con el servicio de voz.' }, { status: 502, headers });
    }
  },
};
