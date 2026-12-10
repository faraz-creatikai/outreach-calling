import ApiError from './ApiError.js';

export const last10 = (v) => String(v ?? '').replace(/\D/g, '').slice(-10);

// Blank => null (feature off). Otherwise must be a valid number and not our own calling number.
export const cleanForwardNumber = (v) => {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = String(v).replace(/[\s()-]/g, '');
  if (!/^\+?\d{8,15}$/.test(n)) {
    throw new ApiError(400, 'Forward number must be a valid phone number with country code, e.g. +919876543210');
  }
  const ours = last10(process.env.PLIVO_CALLER_ID);
  if (ours && last10(n) === ours) {
    throw new ApiError(400, 'Forward number cannot be the calling number itself (it would loop)');
  }
  return n;
};