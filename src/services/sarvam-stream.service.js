import WebSocket from 'ws';
import { EventEmitter } from 'events';
import { rates } from '../config/pricing.js';

// ============================================================================
// SARVAM SAARAS V4 REAL-TIME STT  (wss://api.sarvam.ai/speech-to-text-realtime/ws)
//
// Same interface and events as AssemblyAIStreamingSession, so plivo.socket.js
// can use either one:
//   'ready' | 'speech_started' | 'partial' | 'final' | 'failed'
//
// Differences from AssemblyAI:
//   - no confidence scores (hasConfidence = false)
//   - no agent_context: updateAgentContext() does nothing
//   - billed on audio seconds sent
// ============================================================================

const DEFAULT_WS_URL = 'wss://api.sarvam.ai/speech-to-text-realtime/ws';
const SAMPLE_RATE = 8000; // Plivo 8 kHz s16le mono, sent without resampling
const BYTES_PER_SEC = SAMPLE_RATE * 2;
const CHUNK_BYTES = (BYTES_PER_SEC * 50) / 1000; // 50ms
const MAX_QUEUE_CHUNKS = 60; // ~3s kept while (re)connecting
const MAX_RECONNECTS = 6;

const envStr = (k, d = '') => {
  const v = process.env[k];
  return v === undefined || v === '' ? d : String(v).trim();
};
const envNum = (k, d) => {
  const n = Number(envStr(k, String(d)));
  return Number.isFinite(n) ? n : d;
};

export const estimateSarvamSttCostInr = (audioSeconds) =>
  (Math.max(0, audioSeconds) / 3600) * rates.sttInrPerHour();

export class SarvamStreamingSession extends EventEmitter {
  constructor({ callId, languageCode = 'hi-IN', keyterms = [], apiKey = process.env.SARVAM_API_KEY }) {
    super();
    this.apiKey = apiKey;
    this.callId = callId;
    this.languageCode = languageCode;
    this.keyterms = [...new Set(keyterms.map((t) => String(t || '').trim()).filter((t) => t && t.length <= 64))].slice(0, 50);
    this.model = envStr('SARVAM_STREAM_MODEL', 'saaras:v4');
    this.debug = envStr('STT_DEBUG') === 'true';
    this.hasConfidence = false;

    this.ws = null;
    this.ready = false;
    this.everReady = false;
    this.lean = false; // true = retry without optional settings
    this.terminating = false;
    this.failedEmitted = false;
    this.attempts = 0;
    this.reconnectTimer = null;
    this.fatal = false;

    this.carry = Buffer.alloc(0);
    this.queue = [];
    this.pumping = false;
    this.bytesSent = 0;

    this._termPromise = null;
    this._resolveTerm = null;
    this._termTimer = null;
  }

  log(...a) {
    console.log(`[Sarvam STT][${this.callId}]`, ...a);
  }
  err(...a) {
    console.error(`[Sarvam STT][${this.callId}]`, ...a);
  }

  start() {
    if (!this.apiKey) {
      this._fail('missing SARVAM_API_KEY', true);
      return;
    }
    this._connect();
  }

  _url() {
    const p = new URLSearchParams({
      model: this.model,
      language_code: this.languageCode,
      // codemix: Hindi in Devanagari, English words in Latin (applies to finals; partials are plain transcription)
      mode: envStr('SARVAM_STT_MODE', 'codemix'),
      stream_type: envStr('SARVAM_STREAM_TYPE', 'fast'),
      encoding: 'linear16',
      sample_rate: String(SAMPLE_RATE),
      endpointing: 'vad',
    });
    if (!this.lean) {
      p.set('silence_duration_ms', String(envNum('SARVAM_SILENCE_MS', 600)));
      p.set('min_speech_duration_ms', String(envNum('SARVAM_MIN_SPEECH_MS', 200)));
      p.set('threshold', String(envNum('SARVAM_VAD_THRESHOLD', 0.3)));
      if (this.keyterms.length) p.set('keyterms', JSON.stringify(this.keyterms));
    }
    return `${envStr('SARVAM_STT_WS_URL', DEFAULT_WS_URL)}?${p.toString()}`;
  }

  _connect() {
    if (this.terminating || this.failedEmitted) return;

    const ws = new WebSocket(this._url(), {
      headers: { 'api-subscription-key': this.apiKey },
      handshakeTimeout: 8000,
    });
    this.ws = ws;
    this.ready = false;

    ws.on('message', (data, isBinary) => {
      if (ws !== this.ws || isBinary) return;
      this._onMessage(data.toString());
    });
    ws.on('error', (e) => {
      if (ws !== this.ws) return;
      this.err('socket error:', e.message);
      if (/\b(401|403)\b/.test(e.message)) this.fatal = true;
    });
    ws.on('close', (code, reason) => {
      if (ws !== this.ws) return;
      this._onClose(code, reason?.toString() || '');
    });
  }

  _onMessage(raw) {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }

    const turn = () => ({
      order: m.utterance_idx,
      text: String(m.text || '').trim(),
      words: [],
      avgConfidence: null,
      languageCode: m.language || null,
    });

    switch (m.event) {
      case 'session.begin':
        this.ready = true;
        this.everReady = true;
        this.attempts = 0;
        this.log(`session began (${m.request_id}) model=${m.config?.model} lang=${m.config?.language_code} lean=${this.lean}`);
        this.emit('ready', { sessionId: m.request_id, configuration: m.config });
        this._pump();
        break;
      case 'vad.speech_start':
        this.emit('speech_started', { confidence: m.confidence });
        break;
      case 'transcript.partial':
        this.emit('partial', turn());
        break;
      case 'transcript.final':
        this.emit('final', turn());
        break;
      case 'session.end':
        this.log(`session ended | audio=${m.audio_duration_s}s`);
        this._finishTerminate();
        break;
      case 'error':
        this.err(`server error ${m.code} (fatal=${m.is_fatal}): ${m.message}`);
        if (m.code === 'invalid_subscription_key') this.fatal = true;
        break;
      default:
        if (this.debug) this.log('msg', m.event);
    }
  }

  _onClose(code, reason) {
    this.ready = false;
    if (this.terminating) {
      this._finishTerminate();
      return;
    }
    this.err(`closed code=${code} ${reason}`);

    // 1003 = bad key / quota / rate limit: retrying inside a live call will not help
    if (code === 1003 || this.fatal) {
      this._fail(reason || `closed ${code}`, true);
      return;
    }
    // Never connected: an optional setting may have been rejected, so retry once without them
    if (!this.everReady && !this.lean) {
      this.lean = true;
      this.err('DEGRADED: retrying without keyterms / VAD overrides');
      this._connect();
      return;
    }

    this.attempts += 1;
    if (this.attempts > MAX_RECONNECTS) {
      this._fail('reconnect attempts exhausted', false);
      return;
    }
    const delay = Math.min(4000, 200 * 2 ** (this.attempts - 1));
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }

  _fail(reason, fatal) {
    if (this.failedEmitted) return;
    this.failedEmitted = true;
    clearTimeout(this.reconnectTimer);
    this.err(`FAILED: ${reason}`);
    this.emit('failed', { reason, fatal });
  }

  _send(chunk) {
    this.ws.send(chunk, { binary: true });
    this.bytesSent += chunk.length;
  }

  sendAudio(buf) {
    if (this.terminating || this.failedEmitted || !buf?.length) return;
    this.carry = this.carry.length ? Buffer.concat([this.carry, buf]) : buf;
    while (this.carry.length >= CHUNK_BYTES) {
      this.queue.push(this.carry.subarray(0, CHUNK_BYTES));
      this.carry = this.carry.subarray(CHUNK_BYTES);
    }
    if (this.queue.length > MAX_QUEUE_CHUNKS) this.queue.splice(0, this.queue.length - MAX_QUEUE_CHUNKS);
    this._pump();
  }

  _pump() {
    if (this.pumping) return;
    this.pumping = true;
    const step = () => {
      const chunk = this.ready && this.ws?.readyState === WebSocket.OPEN ? this.queue.shift() : null;
      if (!chunk) {
        this.pumping = false;
        return;
      }
      try {
        this._send(chunk);
      } catch (e) {
        this.err('send failed:', e.message);
        this.pumping = false;
        return;
      }
      if (this.queue.length) setTimeout(step, 35);
      else this.pumping = false;
    };
    step();
  }

  updateAgentContext() {} // not supported by Sarvam

  updateConfiguration(fields) {
    if (this.ready && !this.terminating) this.ws.send(JSON.stringify({ event: 'config.update', ...fields }));
  }

  /** Send "end", wait for the last transcript and session.end, then close. */
  terminate(timeoutMs = 4000) {
    if (this._termPromise) return this._termPromise;
    this.terminating = true;
    clearTimeout(this.reconnectTimer);

    this._termPromise = new Promise((resolve) => {
      this._resolveTerm = resolve;
      if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) {
        try {
          this.ws?.terminate();
        } catch {
          /* ignore */
        }
        this._finishTerminate();
        return;
      }
      try {
        while (this.queue.length) this._send(this.queue.shift());
        if (this.carry.length) this._send(this.carry);
        this.carry = Buffer.alloc(0);
        this.ws.send(JSON.stringify({ event: 'end' }));
      } catch (e) {
        this.err('end failed:', e.message);
        this._finishTerminate();
        return;
      }
      this._termTimer = setTimeout(() => this._finishTerminate(), timeoutMs);
    });
    return this._termPromise;
  }

  _finishTerminate() {
    clearTimeout(this._termTimer);
    if (!this._resolveTerm) return;
    const resolve = this._resolveTerm;
    this._resolveTerm = null;
    try {
      if (this.ws && this.ws.readyState !== WebSocket.CLOSED) this.ws.close();
    } catch {
      /* ignore */
    }
    // sessionSeconds = billable audio seconds (same field plivo.socket.js already reads)
    const seconds = this.bytesSent / BYTES_PER_SEC;
    resolve({ sessionSeconds: seconds, audioSeconds: seconds });
  }
}