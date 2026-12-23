// Per-tenant Sarvam / Bakbak keys. No saved key = the .env key, as before.
import crypto from 'crypto';
import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';

const secretKey = () => {
  const s = process.env.KEY_ENCRYPTION_SECRET;
  if (!s) throw new ApiError(500, 'KEY_ENCRYPTION_SECRET is not set');
  return crypto.createHash('sha256').update(s).digest();
};
const encrypt = (text) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
};
const decrypt = (value) => {
  const b = Buffer.from(value, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', secretKey(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
};

// row = OutreachTenantKey or null. undefined makes each service use its .env default.
export const keysFrom = (row) => ({
  sarvam: row?.sarvamKey ? decrypt(row.sarvamKey) : undefined,
  bakbak: row?.bakbakKey ? decrypt(row.bakbakKey) : undefined,
});
const findRow = (tenantId) => prisma.outreachTenantKey.findUnique({ where: { tenantId } });
export const getTenantKeys = async (tenantId) => keysFrom(await findRow(tenantId));

// Never returns a full key
export const keyStatus = async (tenantId) => {
  const keys = await getTenantKeys(tenantId);
  const one = (k) => ({ custom: !!k, last4: k ? k.slice(-4) : null });
  return { sarvam: one(keys.sarvam), bakbak: one(keys.bakbak) };
};

// A missing field is left unchanged; "" or null removes the tenant's key
export const saveTenantKeys = async (tenantId, body = {}) => {
  const data = {};
  for (const [field, column] of [['sarvamKey', 'sarvamKey'], ['bakbakKey', 'bakbakKey']]) {
    if (body[field] === undefined) continue;
    const v = String(body[field] ?? '').trim();
    if (v && (v.length < 8 || v.length > 300 || /\s/.test(v))) throw new ApiError(400, `${field} does not look like an API key`);
    data[column] = v ? encrypt(v) : null;
  }
  await prisma.outreachTenantKey.upsert({ where: { tenantId }, update: data, create: { tenantId, ...data } });
  // a new or removed key may mean a different account: forget this tenant's old balance
  const changed = Object.keys(data).map((column) => column.replace('Key', ''));
  await prisma.outreachBalanceCheckpoint.deleteMany({ where: { tenantId, provider: { in: changed } } });
  return keyStatus(tenantId);
};
