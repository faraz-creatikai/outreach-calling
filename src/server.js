import 'dotenv/config';
import http from 'http';
import { URL } from 'url';
import { WebSocketServer } from 'ws';
import app from './app.js';
import prisma from './config/prisma.js';
import { initCallSocket } from './ws/call.socket.js';
import { initPlivoSocket } from './ws/plivo.socket.js';

const PORT = process.env.PORT || 4010;

const server = http.createServer(app);

// Two standalone WebSocket servers (noServer: true prevents path collision on one HTTP server)
const browserWss = new WebSocketServer({ noServer: true });
const plivoWss = new WebSocketServer({ noServer: true });

initCallSocket(browserWss);
initPlivoSocket(plivoWss);

// Route WebSocket upgrade requests by path
server.on('upgrade', (request, socket, head) => {
  const { pathname } = new URL(request.url, `http://${request.headers.host}`);

  if (pathname === '/ws/call') {
    browserWss.handleUpgrade(request, socket, head, (ws) => {
      browserWss.emit('connection', ws, request);
    });
  } else if (pathname === '/ws/plivo') {
    plivoWss.handleUpgrade(request, socket, head, (ws) => {
      plivoWss.emit('connection', ws, request);
    });
  } else {
    socket.destroy();
  }
});

server.listen(PORT, () => {
  console.log(`Outreach calling server listening on port ${PORT}`);
});

// Graceful shutdown for PM2 restarts
const shutdown = async () => {
  console.log('Shutting down outreach-calling server...');
  browserWss.close();
  plivoWss.close();
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);