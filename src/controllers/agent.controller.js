import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';
import { getTenantKeys } from '../services/tenantKeys.service.js';
import { listVoices, resolveValidVoiceId } from '../services/tts.service.js';
import { cleanLeadFields } from '../services/leadContext.service.js';

// ---- optional call-control fields (blank / null = off) ----
const blank = (v) => v === undefined || v === null || String(v).trim() === '';

const cleanSeconds = (v, label, min) => {
  if (blank(v)) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new ApiError(400, `${label} must be a whole number of seconds (minimum ${min})`);
  return n;
};

const cleanPhone = (v) => {
  if (blank(v)) return null;
  const n = String(v).replace(/[\s()-]/g, '');
  if (!/^\+?\d{8,15}$/.test(n)) {
    throw new ApiError(400, 'transferNumber must be a valid phone number with country code, e.g. +919876543210');
  }
  return n;
};

// Merge what the client sent with what is already stored, then validate the combination.
const resolveCallControl = (body, existing = {}) => {
  const pick = (key, clean) => (body[key] !== undefined ? clean(body[key]) : existing[key] ?? null);
  const out = {
    maxCallDurationSec: pick('maxCallDurationSec', (v) => cleanSeconds(v, 'maxCallDurationSec', 10)),
    transferNumber: pick('transferNumber', cleanPhone),
    transferAfterSec: pick('transferAfterSec', (v) => cleanSeconds(v, 'transferAfterSec', 5)),
  };
  if (out.transferAfterSec !== null && !out.transferNumber) {
    throw new ApiError(400, 'transferAfterSec needs a transferNumber');
  }
  if (out.transferAfterSec !== null && out.maxCallDurationSec !== null && out.transferAfterSec >= out.maxCallDurationSec) {
    throw new ApiError(400, 'transferAfterSec must be smaller than maxCallDurationSec, otherwise the call is cut before it transfers');
  }
  return out;
};

export const listAgentVoices = async (req, res, next) => {
  try {
    const voices = await listVoices((await getTenantKeys(req.tenant.id)).bakbak);
    res.json({ success: true, data: voices });
  } catch (err) {
    next(err);
  }
};

export const createAgent = async (req, res, next) => {
  try {
    const {
      createdByAdminId,
      createdByAdminName,
      name,
      language,
      systemPrompt,
      greetingMessage,
      llmModel,
      ttsVoiceId,
    } = req.body;

    if (!createdByAdminId || !name || !systemPrompt) {
      throw new ApiError(400, 'createdByAdminId, name, and systemPrompt are required');
    }

    const validVoiceId = await resolveValidVoiceId(ttsVoiceId, (await getTenantKeys(req.tenant.id)).bakbak);
    const callControl = resolveCallControl(req.body);

    const agent = await prisma.outreachVoiceAgent.create({
      data: {
        tenantId: req.tenant.id,
        createdByAdminId: String(createdByAdminId),
        createdByAdminName: createdByAdminName || null,
        name: name.trim(),
        language: language || 'hinglish',
        systemPrompt: systemPrompt.trim(),
        greetingMessage: greetingMessage?.trim() || null,
        llmModel: llmModel || 'sarvam-105b-conversations',
        ttsVoiceId: validVoiceId,
        leadFields: cleanLeadFields(req.body.leadFields),
        ...callControl,
      },
    });

    res.status(201).json({ success: true, data: agent });
  } catch (err) {
    next(err);
  }
};

export const listAgents = async (req, res, next) => {
  try {
    const { createdByAdminId, activeOnly } = req.query;

    const agents = await prisma.outreachVoiceAgent.findMany({
      where: {
        tenantId: req.tenant.id,
        ...(createdByAdminId && { createdByAdminId: String(createdByAdminId) }),
        ...(activeOnly === 'true' && { isActive: true }),
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json({ success: true, data: agents });
  } catch (err) {
    next(err);
  }
};

export const updateAgent = async (req, res, next) => {
  try {
    const existing = await prisma.outreachVoiceAgent.findFirst({
      where: { id: req.params.id, tenantId: req.tenant.id },
    });
    if (!existing) {
      throw new ApiError(404, 'Voice agent not found');
    }

    const { name, language, systemPrompt, greetingMessage, llmModel, ttsVoiceId, isActive, leadFields } =
      req.body;

    const validVoiceId =
      ttsVoiceId !== undefined ? await resolveValidVoiceId(ttsVoiceId, (await getTenantKeys(req.tenant.id)).bakbak) : undefined;
    const callControl = resolveCallControl(req.body, existing);

    const agent = await prisma.outreachVoiceAgent.update({
      where: { id: existing.id },
      data: {
        ...(name !== undefined && { name: name.trim() }),
        ...(language !== undefined && { language }),
        ...(systemPrompt !== undefined && { systemPrompt: systemPrompt.trim() }),
        ...(greetingMessage !== undefined && { greetingMessage: greetingMessage?.trim() || null }),
        ...(llmModel !== undefined && { llmModel: llmModel || 'sarvam-105b-conversations' }),
        ...(validVoiceId !== undefined && { ttsVoiceId: validVoiceId }),
        ...(isActive !== undefined && { isActive: Boolean(isActive) }),
        ...(leadFields !== undefined && { leadFields: cleanLeadFields(leadFields) }),
        ...callControl,
      },
    });

    res.json({ success: true, data: agent });
  } catch (err) {
    next(err);
  }
};

export const deleteAgent = async (req, res, next) => {
  try {
    const existing = await prisma.outreachVoiceAgent.findFirst({
      where: { id: req.params.id, tenantId: req.tenant.id },
    });
    if (!existing) {
      throw new ApiError(404, 'Voice agent not found');
    }

    await prisma.outreachVoiceAgent.delete({ where: { id: existing.id } });
    res.json({ success: true, message: 'Voice agent deleted' });
  } catch (err) {
    next(err);
  }
};