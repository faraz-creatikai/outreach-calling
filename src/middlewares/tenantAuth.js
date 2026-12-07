import jwt from 'jsonwebtoken';
import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';

export const tenantAuth = ({ adminOnly = false } = {}) => {
  return async (req, _res, next) => {
    try {
      // Mode 1: Admin Dashboard UI (JWT Bearer Token)
      if (adminOnly) {
        const authHeader = req.headers.authorization;
        if (!authHeader?.startsWith('Bearer ')) {
          throw new ApiError(401, 'Authentication token required');
        }

        const token = authHeader.split(' ')[1];
        let decoded;
        try {
          decoded = jwt.verify(token, process.env.JWT_SECRET);
        } catch {
          throw new ApiError(401, 'Invalid or expired session token');
        }

        const admin = await prisma.outreachAdmin.findUnique({
          where: { id: decoded.id },
          select: { id: true, name: true, email: true, isActive: true },
        });

        if (!admin || !admin.isActive) {
          throw new ApiError(401, 'Admin account not found or disabled');
        }

        req.admin = admin;
        return next();
      }

      // Mode 2: CRM Backend Requests (x-api-key)
      const apiKey = req.headers['x-api-key'];
      if (!apiKey) {
        throw new ApiError(401, 'Missing x-api-key header');
      }

      const tenant = await prisma.outreachTenant.findUnique({
        where: { apiKey },
      });

      if (!tenant) {
        throw new ApiError(401, 'Invalid API key');
      }

      if (!tenant.isActive) {
        throw new ApiError(403, 'Tenant account is disabled');
      }

      req.tenant = tenant;
      next();
    } catch (err) {
      next(err);
    }
  };
};