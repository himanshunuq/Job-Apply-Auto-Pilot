const path = require('path');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const { LinkedInOutreachBot } = require('./engine/linkedin-outreach-bot');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(cors({
  origin: (origin, cb) => {
    if (!origin || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) {
      return cb(null, true);
    }
    return cb(new Error('CORS blocked'));
  }
}));
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, 'public')));

const clients = new Set();
function broadcast(payload) {
  const msg = JSON.stringify(payload);
  for (const ws of clients) {
    if (ws.readyState === 1) {
      ws.send(msg);
    }
  }
}

const bot = new LinkedInOutreachBot(__dirname, broadcast);

wss.on('connection', (ws) => {
  clients.add(ws);
  ws.send(JSON.stringify({
    type: 'status',
    state: bot.state,
    sentToday: bot.getSentTodayCount(),
    dailyLimit: bot.config.gmail?.dailyLimit || 25
  }));
  ws.on('close', () => clients.delete(ws));
});

function sanitizeConfig(cfg) {
  const clone = JSON.parse(JSON.stringify(cfg));
  if (clone.ai?.apiKey) {
    clone.ai.apiKey = clone.ai.apiKey.slice(0, 6) + '***';
  }
  return clone;
}

app.get('/api/status', async (req, res) => {
  const chromeOpen = await bot.isDebugPortOpen();
  res.json({
    chromeOpen,
    chromePort: bot.config.chrome?.port || 9223,
    resumeFound: Boolean(bot.resolveResumePath()),
    state: bot.state,
    sentToday: bot.getSentTodayCount(),
    dailyLimit: bot.config.gmail?.dailyLimit || 25
  });
});

app.get('/api/config', (req, res) => {
  res.json(sanitizeConfig(bot.loadConfig()));
});

app.post('/api/config', (req, res) => {
  const current = bot.loadConfig();
  const body = req.body || {};
  const merged = {
    ...current,
    linkedin: { ...current.linkedin, ...(body.linkedin || {}) },
    gmail: { ...current.gmail, ...(body.gmail || {}) }
  };
  bot.saveConfig(merged);
  res.json(sanitizeConfig(merged));
});

app.get('/api/records', (req, res) => {
  res.json(bot.loadData().records || []);
});

app.post('/api/chrome/launch', async (req, res) => {
  try {
    const result = await bot.launchChrome();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
});

app.post('/api/start', async (req, res) => {
  const result = await bot.start();
  res.json(result);
});

app.post('/api/pause', (req, res) => {
  bot.pause();
  res.json({ success: true });
});

app.post('/api/resume', (req, res) => {
  bot.resume();
  res.json({ success: true });
});

app.post('/api/stop', (req, res) => {
  bot.stop();
  res.json({ success: true });
});

const HOST = bot.config.server?.host || '127.0.0.1';
const PORT = bot.config.server?.port || 3001;

server.listen(PORT, HOST, () => {
  console.log('======================================================');
  console.log('  LinkedIn Outreach & Gmail Cold-Email Agent');
  console.log(`  Dashboard: http://${HOST}:${PORT}`);
  console.log(`  Chrome CDP Port: ${bot.config.chrome?.port || 9223}`);
  console.log('======================================================');
});
