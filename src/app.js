import express from 'express';
import cors from 'cors';
import agentRoutes from './routes/agent.routes.js';
import callRoutes from './routes/call.routes.js';
import plivoRoutes from './routes/plivo.routes.js';
import tenantRoutes from './routes/tenant.routes.js';
import authRoutes from './routes/auth.routes.js';
import incomingForwardRoutes from './routes/incoming.routes.js';
import usageRoutes from './routes/usage.routes.js';
import keyRoutes from './routes/keys.routes.js';
import ApiError from './utils/ApiError.js';
import { errorHandler } from './middlewares/errorHandler.js';

import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, '..', 'public');



const app = express();

const ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((origin) => origin.trim())
  : '*';

app.use(
  cors({
    origin: ALLOWED_ORIGINS,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
    credentials: true,
  })
);
app.use(express.json());


// Serve static UI assets (style.css, etc.)
app.use(express.static(publicDir));

app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

app.use(express.urlencoded({ extended: true }));

app.use('/api/incoming-forward', incomingForwardRoutes);
app.use('/api/plivo', plivoRoutes);

// Clean UI routes
app.get('/favicon.ico', (_req, res) => res.status(204).end());
app.get('/', (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));
app.get('/tenants', (_req, res) => res.sendFile(path.join(publicDir, 'tenants.html')));
app.get('/test-call', (_req, res) => res.sendFile(path.join(publicDir, 'test-call.html')));
app.get('/agents', (_req, res) => res.sendFile(path.join(publicDir, 'agents.html')));

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'outreach-calling' });
});


app.use('/api/auth', authRoutes);
app.use('/api/tenants', tenantRoutes);
app.use('/api/agents', agentRoutes);
app.use('/api/calls', callRoutes);
app.use('/api/usage', usageRoutes);
app.use('/api/keys', keyRoutes);

// 404 handler routed through global errorHandler
app.use((req, _res, next) => {
  next(new ApiError(404, `Endpoint not found: ${req.method} ${req.originalUrl}`));
});

app.use(errorHandler);

export default app;