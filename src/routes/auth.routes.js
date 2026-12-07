import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import prisma from '../config/prisma.js';
import ApiError from '../utils/ApiError.js';
import { tenantAuth } from '../middlewares/tenantAuth.js';

const router = Router();

const signToken = (admin) =>
  jwt.sign(
    { id: admin.id, email: admin.email, name: admin.name },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );

// 1. Check if initial admin account exists (useful for frontend redirect to /setup vs /login)
router.get('/status', async (_req, res, next) => {
  try {
    const count = await prisma.outreachAdmin.count();
    res.json({ success: true, hasAdmin: count > 0 });
  } catch (err) {
    next(err);
  }
});

// 2. One-time initial admin registration (locks automatically after 1st admin is created)
router.post('/setup', async (req, res, next) => {
  try {
    const existingCount = await prisma.outreachAdmin.count();
    if (existingCount > 0) {
      throw new ApiError(403, 'Admin account already initialized. Please log in.');
    }

    const { name, email, password } = req.body;
    if (!name || !email || !password || password.length < 6) {
      throw new ApiError(400, 'Name, email, and a password of at least 6 characters are required');
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const admin = await prisma.outreachAdmin.create({
      data: {
        name: name.trim(),
        email: email.trim().toLowerCase(),
        password: hashedPassword,
      },
    });

    const token = signToken(admin);

    res.status(201).json({
      success: true,
      token,
      admin: { id: admin.id, name: admin.name, email: admin.email },
    });
  } catch (err) {
    next(err);
  }
});

// 3. Admin Login
router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      throw new ApiError(400, 'Email and password are required');
    }

    const admin = await prisma.outreachAdmin.findUnique({
      where: { email: email.trim().toLowerCase() },
    });

    if (!admin || !(await bcrypt.compare(password, admin.password))) {
      throw new ApiError(401, 'Invalid email or password');
    }

    if (!admin.isActive) {
      throw new ApiError(403, 'Admin account is disabled');
    }

    const token = signToken(admin);

    res.json({
      success: true,
      token,
      admin: { id: admin.id, name: admin.name, email: admin.email },
    });
  } catch (err) {
    next(err);
  }
});

// 4. Verify current JWT session
router.get('/me', tenantAuth({ adminOnly: true }), (req, res) => {
  res.json({ success: true, admin: req.admin });
});

export default router;