// Is there a person on the line? Two independent checks:
//   1. classifyLine(text)    - recorded messages (voicemail / unreachable / on hold), from the transcript
//   2. createToneDetector()  - ringing / busy tones, from the raw audio (a ring has no words, so STT never reports it)

// NOTE: every pattern must sound like a RECORDING. Single words such as "busy", "switched off" or "hold" are things
// real customers say ("main busy hoon", "mera phone switched off tha"), so they are never matched on their own.
const SUBJECT = "(?:person|number|subscriber|customer|party|user|mobile)(?: that)? you(?: are| have|'re|'ve)?[^.?!]{0,30}?(?:call|reach|dial|trying)\\w*";
const HI_SUBJECT = '(?:जिस|जिन) ?(?:नंबर|नम्बर|व्यक्ति|उपभोक्ता|ग्राहक|सब्सक्राइबर)';
const ROMAN_SUBJECT = '(?:jis|jin) (?:number|vyakti|upbhokta|grahak|subscriber)';

const PATTERNS = {
  // phone call-screening assistants: they ask who is calling, then ring the person
  screening: [
    'record(?:ed)? your name', '(?:say|state|tell me) your name and', 'your name and (?:the )?reason for (?:your )?call',
    'see if (?:this|the) person is available', '(?:using|use) (?:a )?(?:call )?screening', 'screening (?:service|assistant)',
    'अपना नाम (?:और|तथा) (?:कॉल|call) (?:करने )?(?:का|की) (?:कारण|वजह)', 'apna naam (?:aur|or) (?:call|calling) (?:karne )?(?:ka|ki) (?:reason|wajah|karan)',
  ],
  // checked first: "your call is on hold" must pause the call, not end it
  hold: [
    '(?:your )?call (?:is|has been)(?: put| placed| kept)? on hold',
    '(?:put|placed|kept) (?:your|the) call on hold',
    '(?:stay|remain) on the line', 'please (?:continue to )?hold (?:the line|on the line|while)',
    'call is (?:being )?(?:forwarded|transferred)(?! to (?:the )?voice)', 'forwarding your call(?! to (?:the )?voice)',
    'call (?:को )?होल्ड (?:पर|में)', 'कॉल (?:को )?होल्ड (?:पर|में)', 'लाइन पर (?:बने|बनी) रह', '(?:please|kindly) (?:wait|hold)(?![\\p{L}])', 'कृपया (?:प्रतीक्षा|इंतज़ार|इंतजार) कर',
    'कॉल (?:फ़ॉरवर्ड|फॉरवर्ड|ट्रांसफर) (?:की|किया) जा रह',
    'call (?:ko )?hold (?:par|pe) (?:hai|rakha|rakhi)', 'line par (?:bane|bani) rah',
  ],
  voicemail: [
    '(?:forwarded|transferred|redirected|sent) to (?:the |a )?voice ?(?:mail|message)', 'voice ?mail ?box',
    "(?:you(?: have|'ve)? reached|welcome to)[^.?!]{0,30}voice ?mail",
    '(?:please|kindly) (?:leave|record) (?:a|your) (?:voice )?message', '(?:leave|record) your (?:voice )?message', 'after the (?:tone|beep)', 'at the (?:tone|beep)',
    'record your (?:name|message)', 'when you (?:are|have) finished recording',
    'वॉ?इस ?मेल', '(?:अपना )?(?:संदेश|मैसेज) (?:रिकॉर्ड कर|छोड़ें|छोड़िए|छोड़ें)', 'बीप (?:के|की आवाज़? के) बाद',
    'beep ke baad', 'apna (?:message|sandesh) record',
  ],
  unavailable: [
    `${SUBJECT}[^.?!]{0,30}?(?:is|are) (?:currently |presently )?(?:busy|not (?:reachable|available|answering|responding)|switched off|unavailable|out of)`,
    `${SUBJECT}[^.?!]{0,30}?(?:cannot|can't) (?:be reached|take)`,
    '(?:is|are) (?:currently |presently )?(?:not reachable|out of (?:coverage|network))',
    'the number you (?:have )?dialed', 'call cannot be completed', 'please try again (?:after some time|later)',
    `${HI_SUBJECT}[\\s\\S]{0,60}?(?:व्यस्त|बंद|स्विच|पहुँच|पहुंच|उपलब्ध नहीं|उत्तर नहीं|जवाब नहीं)`,
    'पहुँच से बाहर', 'पहुंच से बाहर', 'कृपया (?:कुछ (?:देर|समय) बाद|बाद में) (?:प्रयास|कोशिश) कर',
    `${ROMAN_SUBJECT}[\\s\\S]{0,60}?(?:vyast|band|switch|pahunch|uplabdh nahi|jawab nahi)`,
  ],
};

const COMPILED = Object.entries(PATTERNS).map(([kind, list]) => [kind, new RegExp(list.join('|'), 'iu')]);

// 'screening' | 'hold' | 'voicemail' | 'unavailable' | null
export const classifyLine = (text) => {
  const t = String(text || '').normalize('NFC').replace(/[’]/g, "'").replace(/[,;:]/g, ' ').replace(/\s+/g, ' ');
  return COMPILED.find(([, re]) => re.test(t))?.[0] || null;
};

// ----------------------------------------------------------------------------
// TONE DETECTOR (8 kHz, 16-bit mono PCM)
// Indian ringback/busy (400 Hz, modulated), UK (400+450), EU (425), US (440+480) all sit inside 350-500 Hz.
// A tone puts nearly ALL of its energy there; speech spreads it over many harmonics.
// Ringing is confirmed by one long tone, or several separate bursts close together.
// Not detected: musical caller tunes / hold music (no fixed frequency).
// ----------------------------------------------------------------------------
const WIN = 320; // 40 ms
const BINS = [14, 15, 16, 17, 18, 19, 20].map((k) => 2 * Math.cos((2 * Math.PI * k) / WIN)); // 350..500 Hz
const PURITY = 0.82;
const MIN_RMS = 180; // about -45 dBFS
const LONG_RUN = 23; // windows: 0.92 s of unbroken tone
const BURST_RUN = 7; // 0.28 s
const BURSTS_NEEDED = 3;
const MEMORY = 200; // 8 s

export const createToneDetector = () => {
  const buf = new Float64Array(WIN);
  let fill = 0;
  let clock = 0; // windows processed
  let run = 0;
  let bursts = []; // { end, len }

  const isToneWindow = () => {
    let total = 0;
    for (let i = 0; i < WIN; i++) total += buf[i] * buf[i];
    if (Math.sqrt(total / WIN) < MIN_RMS) return false;
    let band = 0;
    for (const c of BINS) {
      let s1 = 0;
      let s2 = 0;
      for (let i = 0; i < WIN; i++) {
        const s0 = buf[i] + c * s1 - s2;
        s2 = s1;
        s1 = s0;
      }
      band += s1 * s1 + s2 * s2 - c * s1 * s2;
    }
    return (2 * band) / (WIN * total) >= PURITY;
  };

  // Feed every inbound frame. Returns true while the line is confirmed to be ringing.
  return (pcm) => {
    let ringing = false;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
      buf[fill++] = pcm.readInt16LE(i);
      if (fill < WIN) continue;
      fill = 0;
      clock += 1;
      if (isToneWindow()) {
        run += 1;
        const earlier = bursts.filter((b) => clock - b.end <= MEMORY);
        if (run >= LONG_RUN || (run >= BURST_RUN && earlier.length >= BURSTS_NEEDED - 1)) ringing = true;
      } else {
        if (run >= BURST_RUN) bursts.push({ end: clock - 1, len: run });
        run = 0;
        bursts = bursts.filter((b) => clock - b.end <= MEMORY);
      }
    }
    return ringing;
  };
};

// Second check, by meaning, for wordings no phrase list covers
export const LINE_JUDGE_PROMPT = `You label one utterance heard on an outbound phone call, transcribed by speech-to-text (any language, may contain errors).
SCREENER: an automated assistant asking the caller to give their name or reason for calling.
MACHINE: any other automated or recorded speech: voicemail greeting (also a personal one in the owner's own voice), network announcement, hold or please-wait message, IVR menu, caller tune or song lyrics.
HUMAN: a real person talking to the caller now. If unsure, answer HUMAN.
Answer with exactly one word: HUMAN, SCREENER or MACHINE.`;