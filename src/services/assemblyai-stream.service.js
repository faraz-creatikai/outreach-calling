import WebSocket from 'ws';
import { EventEmitter } from 'events';

// ============================================================================
// ASSEMBLYAI REAL-TIME STT  (AssemblyAI-STT-3.7-Realtime-Agent)
//
// One WebSocket session per phone call. Plivo's 8 kHz 16-bit PCM goes in
// UNTOUCHED (no AGC, no upsampling - AssemblyAI advises against upsampling
// phone audio). The model does its own entity-aware turn detection, so we just
// react to its events:
//
//   'ready'          session opened (Begin received)
//   'speech_started' caller started talking  -> use for barge-in
//   'partial'        { order, text, ... }    live, may still change
//   'final'          { order, text, ... }    finished + formatted turn -> send to LLM
//   'failed'         { reason, fatal }       could not (re)connect - call is deaf
//
// Docs used (checked on 2026-12-07):
//   /docs/streaming/select-the-speech-model
//   /docs/streaming/message-sequence
//   /docs/streaming/turn-detection
//   /docs/streaming/getting-started/optimizing-accuracy-and-latency
//   /docs/streaming/prompting-and-keyterms
//   /docs/streaming/multilingual-transcription
//   /docs/streaming/voice-focus
//   /docs/streaming/common-session-errors-and-closures
//   /docs/streaming/api-spec/streaming-websocket
// ============================================================================

const WS_URL = process.env.ASSEMBLYAI_WS_URL || 'wss://streaming.assemblyai.com/v3/ws';
const DEFAULT_MODEL = 'assemblyai-stt-3-7-realtime-agent';

const SAMPLE_RATE = 8000; // Plivo <Stream contentType="audio/x-l16;rate=8000">
const CHUNK_MS = 50; // docs: 50-100ms recommended, hard limits 20-1000ms
const CHUNK_BYTES = (SAMPLE_RATE * 2 * CHUNK_MS) / 1000; // 800 bytes
const MIN_FLUSH_BYTES = (SAMPLE_RATE * 2 * 20) / 1000; // 320 bytes = 20ms (API minimum)
const MAX_QUEUE_CHUNKS = 60; // ~3s of audio buffered while (re)connecting
const MAX_RECONNECTS = 6;
const MAX_CONTEXT_CHARS = 1750; // API limit for prompt / agent_context

// ---------------------------------------------------------------------------
// env helpers (read lazily so dotenv has always run)
// ---------------------------------------------------------------------------
const envStr = (k, d = '') => {
  const v = process.env[k];
  return v === undefined || v === '' ? d : String(v).trim();
};
const envNum = (k) => {
  const v = process.env[k];
  if (v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const clean = (s, max = 80) =>
  String(s || '')
    .replace(/[\r\n\t"]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

// ---------------------------------------------------------------------------
// Contextual prompt (docs: "scenario"/"detailed" level = biggest accuracy win:
// -10% WER scenario, -21% WER + ~-49% name errors with specifics).
// Describe the audio; do NOT give instructions. Max 1750 chars.
// ---------------------------------------------------------------------------
export const buildSttPrompt = ({ language, tenantName, recipientName } = {}) => {
  const parts = [];
  const tenant = clean(tenantName);
  const who = clean(recipientName);

  parts.push(
    `Outbound phone call${tenant ? ` for ${tenant}` : ''} between an automated calling agent and ${who ? `a customer named ${who}` : 'a customer'
    }.`
  );
  parts.push(
    language === 'en'
      ? 'Conversation in English.'
      : 'Multilingual conversation in English and Hindi. Frequent short phone responses include ji, haan, achha, theek hai, sahi hai, bilkul, nahi, ruko, boliye, bataiye.'
  );

  const extra = clean(envStr('ASSEMBLYAI_PROMPT_EXTRA'), 600);
  if (extra) parts.push(extra);

  return parts.join(' ').slice(0, MAX_CONTEXT_CHARS);
};

// Optional explicit vocabulary (docs: start with NONE; add only words the model
// consistently gets wrong. Max 100 terms, each <= 50 chars, exact spelling).
const DEFAULT_KEYTERMS = [
  'ji', 'ji haan', 'haan', 'achha', 'accha', 'theek hai', 'sahi hai', 'bilkul',
  'zaroor', 'boliye', 'bataiye', 'samjha', 'nahi', 'nahin', 'ruko', 'baad mein',
  'busy hoon', 'interested nahi', 'galat', 'rehne do',
];

const getKeyterms = () => {
  const fromEnv = envStr('ASSEMBLYAI_KEYTERMS')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t && t.length <= 50);
  return [...new Set([...DEFAULT_KEYTERMS, ...fromEnv])].slice(0, 100);
};

// ---------------------------------------------------------------------------
// Cost (AssemblyAI bills STREAMING on total WebSocket SESSION DURATION)
// ---------------------------------------------------------------------------
export const estimateSttCostInr = (sessionSeconds) => {
  const usdPerHour = envNum('ASSEMBLYAI_USD_PER_HOUR') ?? 0.45; // verify on your pricing page
  const usdToInr = envNum('USD_TO_INR') ?? 88;
  return (Math.max(0, sessionSeconds) / 3600) * usdPerHour * usdToInr;
};

// ============================================================================
export class AssemblyAIStreamingSession extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.callId
   * @param {string[]|null} o.languageCodes  e.g. ['en']; null/[] = native code-switching (Hinglish)
   * @param {string} o.prompt                contextual prompt (describes the audio)
   * @param {string} o.agentContext          agent's opening greeting (seeds first user turn)
   */
  constructor({ callId, languageCodes = null, prompt = '', agentContext = '' }) {
    super();
    this.callId = callId;
    this.languageCodes = Array.isArray(languageCodes) && languageCodes.length ? languageCodes : null;
    this.prompt = prompt;
    this.agentContext = String(agentContext || '').slice(-MAX_CONTEXT_CHARS);

    this.model = envStr('ASSEMBLYAI_STT_MODEL', DEFAULT_MODEL);
    this.debug = envStr('STT_DEBUG') === 'true';

    this.ws = null;
    this.ready = false;
    this.everReady = false;
    this.terminating = false;
    this.failedEmitted = false;

    this.level = 0; // 0 = full config, 1 = lean config (degraded fallback)
    this.attempts = 0;
    this.reconnectTimer = null;
    this.lastError = null; // last server `Error` frame
    this.fatal = false;

    this.carry = Buffer.alloc(0);
    this.queue = [];
    this.pumping = false;

    this.sessionId = null;
    this.startedAt = Date.now();
    this.termSummary = null;
    this._resolveTerm = null;
    this._termPromise = null;
    this._termTimer = null;
  }

  log(...a) {
    console.log(`[AssemblyAI][${this.callId}]`, ...a);
  }
  err(...a) {
    console.error(`[AssemblyAI][${this.callId}]`, ...a);
  }

  // ---------------------------------------------------------------- connect
  start() {
    if (!process.env.ASSEMBLYAI_API_KEY) {
      this.err('ASSEMBLYAI_API_KEY is not set');
      this._fail('missing API key', true);
      return;
    }
    this._connect();
  }

  _params() {
    const p = new URLSearchParams();
    p.set('speech_model', this.model);
    p.set('encoding', 'pcm_s16le');
    p.set('sample_rate', String(SAMPLE_RATE));

    // Turn-detection preset. `balanced` is the documented choice for voice agents.
    // (min_latency / max_accuracy also available; `manual` not used.)
    p.set('mode', envStr('ASSEMBLYAI_MODE', 'balanced'));

    if (this.level === 0) {
      // One known language => single-element list (most reliable). Hinglish => omit and let the
      // model code-switch natively (docs: several codes can make speech come out in the wrong language).
      if (this.languageCodes) p.set('language_codes', JSON.stringify(this.languageCodes));
      if (this.prompt) p.set('prompt', this.prompt);

      const keyterms = getKeyterms();
      if (keyterms.length) p.set('keyterms_prompt', JSON.stringify(keyterms));

      // Seeds the first user turn with what the agent just asked (e.g. the greeting)
      if (this.agentContext) p.set('agent_context', this.agentContext);

      // Isolates the primary voice, suppresses background noise (handsets => near-field)
      const vf = envStr('ASSEMBLYAI_VOICE_FOCUS', 'near-field');
      if (vf && vf !== 'off') {
        p.set('voice_focus', vf);
        const vft = envNum('ASSEMBLYAI_VOICE_FOCUS_THRESHOLD') ?? 0.45;
        p.set('voice_focus_threshold', String(vft));
      }

      // Optional overrides. Left unset => the mode preset's documented defaults apply.
      const overrides = {
        min_turn_silence: envNum('ASSEMBLYAI_MIN_TURN_SILENCE_MS'),
        max_turn_silence: envNum('ASSEMBLYAI_MAX_TURN_SILENCE_MS'),
        vad_threshold: envNum('ASSEMBLYAI_VAD_THRESHOLD'),
        interruption_delay: envNum('ASSEMBLYAI_INTERRUPTION_DELAY_MS'),
      };
      for (const [k, v] of Object.entries(overrides)) if (v !== null) p.set(k, String(v));
    }

    if (this.debug) p.set('session_heartbeat', 'true');
    return p;
  }

  _connect() {
    if (this.terminating || this.failedEmitted) return;

    const url = `${WS_URL}?${this._params().toString()}`;
    const ws = new WebSocket(url, {
      headers: { Authorization: process.env.ASSEMBLYAI_API_KEY }, // raw key, NO "Bearer"
      handshakeTimeout: 8000,
    });
    this.ws = ws;
    this.ready = false;
    this.lastError = null;

    ws.on('message', (data, isBinary) => {
      if (ws !== this.ws || isBinary) return;
      this._onMessage(data.toString());
    });
    ws.on('error', (e) => {
      if (ws !== this.ws) return;
      const msg = e?.message || String(e);
      this.err('socket error:', msg);
      // HTTP-level rejections during the upgrade (bad key / retired endpoint) never succeed on retry
      if (/\b(401|403|410)\b/.test(msg)) this.fatal = true;
    });
    ws.on('close', (code, reason) => {
      if (ws !== this.ws) return;
      this._onClose(code, reason?.toString() || '');
    });
  }

  // ---------------------------------------------------------------- inbound
  _onMessage(raw) {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }

    switch (m.type) {
      case 'Begin': {
        this.sessionId = m.id;
        this.ready = true;
        this.everReady = true;
        this.attempts = 0;

        const cfg = m.configuration || {};
        // Docs: unknown/misspelled params are IGNORED, so always verify what the server applied.
        this.log(
          `session ${m.id} began | model=${cfg.model} mode=${cfg.mode} voice_focus=${cfg.voice_focus} level=${this.level}`
        );
        if (cfg.model && cfg.model !== this.model) {
          this.err(`!! requested model "${this.model}" but server applied "${cfg.model}"`);
        }
        this.emit('ready', { sessionId: m.id, configuration: cfg });
        this._pump();
        break;
      }

      case 'SpeechStarted':
        this.emit('speech_started', { timestamp: m.timestamp, confidence: m.confidence });
        break;

      case 'Turn': {
        const words = Array.isArray(m.words) ? m.words : [];
        const confs = words.map((w) => w.confidence).filter((c) => typeof c === 'number');
        const turn = {
          order: m.turn_order,
          text: String(m.transcript || '').trim(),
          words,
          avgConfidence: confs.length ? confs.reduce((a, b) => a + b, 0) / confs.length : null,
          languageCode: m.language_code || null,
        };
        // A turn is complete when BOTH flags are true (docs, message-sequence "Ordering guarantees")
        if (m.end_of_turn === true && m.turn_is_formatted === true) this.emit('final', turn);
        else this.emit('partial', turn);
        break;
      }

      case 'Heartbeat':
        if (this.debug) this.log(`heartbeat realtime_factor=${m.realtime_factor} speech_p=${m.max_speech_probability}`);
        break;

      case 'Termination':
        this.termSummary = {
          sessionSeconds: m.session_duration_seconds,
          audioSeconds: m.audio_duration_seconds,
        };
        this.log(`terminated | audio=${m.audio_duration_seconds}s session(billed)=${m.session_duration_seconds}s`);
        this._finishTerminate();
        break;

      case 'Error':
        this.lastError = { code: m.error_code, error: m.error };
        this.err(`server error ${m.error_code}: ${m.error}`);
        break;

      default:
        if (this.debug) this.log('msg', m.type);
    }
  }

  _onClose(code, reason) {
    this.ready = false;

    if (this.terminating) {
      this._finishTerminate();
      return;
    }

    const errText = this.lastError?.error || reason || '';
    this.err(`closed code=${code} ${errText}`);

    // 1008 = auth / billing / rate limit. Only the rate limit is transient, and it is per-MINUTE,
    // so retrying inside a live call is pointless. Everything else needs a human to fix it.
    if (code === 1008 || this.fatal) {
      this._fail(errText || `closed ${code}`, true);
      return;
    }

    // Never got a Begin with the full parameter set => some optional param may have been rejected.
    // Retry ONCE with the lean config so a bad optional setting can't take every call down.
    if (!this.everReady && this.level === 0) {
      this.level = 1;
      this.err('DEGRADED: retrying with lean config (no prompt / agent_context / voice_focus / keyterms)');
      this._connect();
      return;
    }

    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (this.terminating || this.failedEmitted) return;
    this.attempts += 1;
    if (this.attempts > MAX_RECONNECTS) {
      this._fail('reconnect attempts exhausted', false);
      return;
    }
    const delay = Math.min(4000, 200 * 2 ** (this.attempts - 1));
    this.log(`reconnecting in ${delay}ms (attempt ${this.attempts}/${MAX_RECONNECTS})`);
    this.reconnectTimer = setTimeout(() => this._connect(), delay);
  }

  _fail(reason, fatal) {
    if (this.failedEmitted) return;
    this.failedEmitted = true;
    clearTimeout(this.reconnectTimer);
    this.err(`FAILED: ${reason}`);
    this.emit('failed', { reason, fatal });
  }

  // ---------------------------------------------------------------- outbound
  /** Feed raw 8 kHz s16le mono PCM of any frame size. We re-chunk to 50 ms for the API. */
  sendAudio(buf) {
    if (this.terminating || this.failedEmitted || !buf || !buf.length) return;

    this.carry = this.carry.length ? Buffer.concat([this.carry, buf]) : buf;
    while (this.carry.length >= CHUNK_BYTES) {
      this.queue.push(this.carry.subarray(0, CHUNK_BYTES));
      this.carry = this.carry.subarray(CHUNK_BYTES);
    }
    // while disconnected keep only the most recent ~3s
    if (this.queue.length > MAX_QUEUE_CHUNKS) this.queue.splice(0, this.queue.length - MAX_QUEUE_CHUNKS);
    this._pump();
  }

  _pump() {
    if (this.pumping) return;
    this.pumping = true;
    const step = () => {
      if (!this.ready || this.ws?.readyState !== WebSocket.OPEN) {
        this.pumping = false;
        return;
      }
      const chunk = this.queue.shift();
      if (!chunk) {
        this.pumping = false;
        return;
      }
      try {
        this.ws.send(chunk, { binary: true });
      } catch (e) {
        this.err('send failed:', e.message);
        this.pumping = false;
        return;
      }
      // Live audio arrives ~every 50ms and is sent immediately. After a reconnect the backlog is
      // drained slightly faster than real time (API throttles at ~1.25x) instead of in a tight loop.
      if (this.queue.length) setTimeout(step, 35);
      else this.pumping = false;
    };
    step();
  }

  _sendJson(obj) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  /** Tell the model what the agent just said so the NEXT caller turn is transcribed in context. */
  updateAgentContext(text) {
    const t = String(text || '').trim();
    if (!t) return;
    // keep the END of long replies - that is where the question the caller answers lives
    this.agentContext = t.length > MAX_CONTEXT_CHARS ? t.slice(-MAX_CONTEXT_CHARS) : t;
    if (this.ready && this.level === 0 && !this.terminating) {
      this._sendJson({ type: 'UpdateConfiguration', agent_context: this.agentContext });
    }
    // if not ready, the reconnect URL carries the latest agentContext
  }

  /** Change settings mid-call, e.g. { min_turn_silence: 1000 } while the caller reads out a number. */
  updateConfiguration(fields) {
    if (this.ready && !this.terminating) this._sendJson({ type: 'UpdateConfiguration', ...fields });
  }

  // ---------------------------------------------------------------- shutdown
  /**
   * Graceful end. Docs: after `Terminate`, KEEP READING until `Termination` - the last (formatted)
   * final turn for audio already sent arrives before it, and closing early discards it.
   * Also stops billing (billed on session duration).
   */
  terminate(timeoutMs = 4000) {
    if (this._termPromise) return this._termPromise;
    this.terminating = true;
    clearTimeout(this.reconnectTimer);

    this._termPromise = new Promise((resolve) => {
      this._resolveTerm = resolve;
      const ws = this.ws;

      if (!ws || ws.readyState !== WebSocket.OPEN || !this.ready) {
        try {
          ws?.terminate();
        } catch {
          /* ignore */
        }
        this._finishTerminate();
        return;
      }

      try {
        while (this.queue.length) ws.send(this.queue.shift(), { binary: true });
        if (this.carry.length >= MIN_FLUSH_BYTES) ws.send(this.carry, { binary: true }); // API min 20ms
        this.carry = Buffer.alloc(0);
        ws.send(JSON.stringify({ type: 'Terminate' }));
      } catch (e) {
        this.err('terminate send failed:', e.message);
        this._finishTerminate();
        return;
      }

      this._termTimer = setTimeout(() => {
        this.err('Termination not received in time - closing');
        this._finishTerminate();
      }, timeoutMs);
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
    resolve(
      this.termSummary || {
        sessionSeconds: Math.max(1, Math.round((Date.now() - this.startedAt) / 1000)),
        audioSeconds: null,
      }
    );
  }
}