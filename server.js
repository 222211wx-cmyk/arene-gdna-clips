const express = require('express');
const cors = require('cors');
const path = require('path');
const app = express();

app.use(cors());
app.use(express.json());

// 1. HEALTH - خاص يبقى هو الأول، قبل أي حاجة أخرى
app.get('/health', (req, res) => {
  res.json({
    ok: true,
    r2: !!process.env.R2_ENDPOINT,
    db: !!process.env.DATABASE_URL,
    time: new Date().toISOString()
  });
});

// 2. API ديالك - من بعد
app.get('/api/ping', (req, res) => {
  res.json({ ok: true, msg: 'Qaisypro Ready' });
});

// 3. Clips - غير من بعد، باش ما يغطيش على /health
app.use(express.static(path.join(__dirname, 'dist')));

app.get('*', (req, res) => {
  // إلا الرابط بدا بـ /api ولا /health، ما ترجعش Clips
  if (req.path.startsWith('/api') || req.path.startsWith('/health')) {
    return res.status(404).json({ ok: false, error: 'not found' });
  }
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

const PORT = process.env.PORT || 8080;
app.listen(PORT, () => {
  console.log(`listening on ${PORT}, R2 ${process.env.R2_ENDPOINT ? 'OK' : 'NOT configured'}`);
  console.log(`[db] ${process.env.DATABASE_URL ? 'OK' : 'DATABASE_URL not set'}`);
});
