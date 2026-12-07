import ApiError from '../utils/ApiError.js';

const PLIVO_AUTH_ID = process.env.PLIVO_AUTH_ID;
const PLIVO_AUTH_TOKEN = process.env.PLIVO_AUTH_TOKEN;
const PLIVO_CALLER_ID = process.env.PLIVO_CALLER_ID;
const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL;

const getAuthHeader = () => {
  if (!PLIVO_AUTH_ID || !PLIVO_AUTH_TOKEN || !PLIVO_CALLER_ID || !PUBLIC_BASE_URL) {
    throw new ApiError(500, 'Plivo credentials or PUBLIC_BASE_URL not configured');
  }
  const token = Buffer.from(`${PLIVO_AUTH_ID}:${PLIVO_AUTH_TOKEN}`).toString('base64');
  return `Basic ${token}`;
};

export const placePlivoOutboundCall = async ({ callId, toPhone }) => {
  const cleanTo = String(toPhone).replace(/[\s()-]/g, '');
  const answerUrl = `${PUBLIC_BASE_URL}/api/plivo/answer?callId=${callId}`;
  const hangupUrl = `${PUBLIC_BASE_URL}/api/plivo/hangup?callId=${callId}`;

  const response = await fetch(
    `https://api.plivo.com/v1/Account/${PLIVO_AUTH_ID}/Call/`,
    {
      method: 'POST',
      headers: {
        Authorization: getAuthHeader(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: PLIVO_CALLER_ID,
        to: cleanTo,
        answer_url: answerUrl,
        answer_method: 'POST',
        hangup_url: hangupUrl,
        hangup_method: 'POST',
        ring_timeout: 35,
      }),
    }
  );

  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    console.error('[Plivo Outbound Error]:', response.status, data);
    throw new ApiError(502, data.error || 'Failed to initiate Plivo phone call');
  }

  return {
    requestUuid: Array.isArray(data.request_uuid) ? data.request_uuid[0] : data.request_uuid,
  };
};

// Plivo-side noise suppression can swallow soft speakers; off by default (we do our own adaptive VAD + gain).
const NOISE_CANCELLATION = process.env.PLIVO_NOISE_CANCELLATION === 'true' ? 'true' : 'false';

export const buildPlivoStreamXml = ({ callId }) => {
  const wsUrl = PUBLIC_BASE_URL.replace(/^http/, 'ws') + `/ws/plivo?callId=${callId}`;
  const recUrl = `${PUBLIC_BASE_URL}/api/plivo/recording?callId=${callId}`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Record recordSession="true" fileFormat="mp3" recordChannelType="stereo" maxLength="3600" redirect="false" action="${recUrl}" method="POST" callbackUrl="${recUrl}" callbackMethod="POST" />
  <Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-l16;rate=8000" noiseCancellation="${NOISE_CANCELLATION}">
    ${wsUrl}
  </Stream>
</Response>`;
};
