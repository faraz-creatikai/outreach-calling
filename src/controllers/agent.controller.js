import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';
import { listVoices, resolveValidVoiceId } from '../services/tts.service.js';

export const listAgentVoices = async (_req, res, next) => {
  try {
    const voices = await listVoices();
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

    const validVoiceId = await resolveValidVoiceId(ttsVoiceId);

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

    const { name, language, systemPrompt, greetingMessage, llmModel, ttsVoiceId, isActive } =
      req.body;

    const validVoiceId =
      ttsVoiceId !== undefined ? await resolveValidVoiceId(ttsVoiceId) : undefined;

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