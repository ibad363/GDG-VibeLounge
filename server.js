const express = require('express');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { analyzeArticlesCsv } = require('./nlp');

const app = express();
const PORT = process.env.PORT || 3000;

// Persistent storage directories (use os.tmpdir() in serverless/Cloud Functions)
const IS_CLOUD = Boolean(process.env.K_SERVICE || process.env.FUNCTION_TARGET || process.env.FIREBASE_CONFIG);
const STORAGE_DIR = IS_CLOUD
  ? path.join(os.tmpdir(), 'sibia-storage')
  : path.join(__dirname, 'storage');
const TEMP_DIR = path.join(STORAGE_DIR, 'temp');
const COMPLETED_DIR = path.join(STORAGE_DIR, 'completed');
const METADATA_DIR = path.join(STORAGE_DIR, 'metadata');
const SESSIONS_FILE = path.join(STORAGE_DIR, 'sessions.json');

for (const dir of [STORAGE_DIR, TEMP_DIR, COMPLETED_DIR, METADATA_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

// Common demo credentials for evaluation
const DEMO_USERS = [
  { email: 'demo@sibia.com', password: 'sibia123', name: 'SIBIA Demo User', role: 'Analyst' },
  { email: 'admin@sibia.com', password: 'admin123', name: 'SIBIA Admin', role: 'Administrator' }
];

// Load persisted sessions so logins survive server restarts during interruption tests
let sessions = new Map();
try {
  if (fs.existsSync(SESSIONS_FILE)) {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    sessions = new Map(Object.entries(raw));
  }
} catch {
  sessions = new Map();
}

function saveSessions() {
  const obj = Object.fromEntries(sessions.entries());
  fs.writeFileSync(SESSIONS_FILE, JSON.stringify(obj, null, 2));
}

// Per-upload write lock to prevent metadata race conditions on concurrent requests
const uploadLocks = new Map();
async function withUploadLock(uploadId, fn) {
  const prev = uploadLocks.get(uploadId) || Promise.resolve();
  let release;
  const next = new Promise((resolve) => { release = resolve; });
  uploadLocks.set(uploadId, prev.then(() => next));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (uploadLocks.get(uploadId) === next) {
      uploadLocks.delete(uploadId);
    }
  }
}

function sanitizeFilename(name) {
  return path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
}

function getMetadataPath(uploadId) {
  return path.join(METADATA_DIR, `${uploadId}.json`);
}

function getTempPath(uploadId) {
  return path.join(TEMP_DIR, `${uploadId}.part`);
}

async function readMetadata(uploadId) {
  const metaPath = getMetadataPath(uploadId);
  const raw = await fsp.readFile(metaPath, 'utf8');
  return JSON.parse(raw);
}

async function writeMetadata(meta) {
  meta.updatedAt = new Date().toISOString();
  const metaPath = getMetadataPath(meta.uploadId);
  await fsp.writeFile(metaPath, JSON.stringify(meta, null, 2));
}

async function listAllMetadata() {
  const files = await fsp.readdir(METADATA_DIR);
  const items = [];
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const raw = await fsp.readFile(path.join(METADATA_DIR, file), 'utf8');
      items.push(JSON.parse(raw));
    } catch {
      // Skip corrupted metadata files
    }
  }
  return items;
}

function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// Middleware
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Auth middleware
function requireAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  if (!token || !sessions.has(token)) {
    return res.status(401).json({ error: 'Unauthorized. Please log in.' });
  }
  req.user = sessions.get(token);
  req.token = token;
  next();
}

// --- Auth Routes ---
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const user = DEMO_USERS.find(
    (u) => u.email.toLowerCase() === String(email || '').trim().toLowerCase() && u.password === password
  );
  if (!user) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }
  const token = crypto.randomBytes(24).toString('hex');
  const sessionUser = { email: user.email, name: user.name, role: user.role };
  sessions.set(token, sessionUser);
  saveSessions();
  res.json({ token, user: sessionUser });
});

app.post('/api/auth/logout', requireAuth, (req, res) => {
  sessions.delete(req.token);
  saveSessions();
  res.json({ ok: true });
});

app.get('/api/auth/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// --- Upload Routes ---
app.get('/api/uploads', requireAuth, async (req, res) => {
  try {
    const all = await listAllMetadata();
    const userUploads = all
      .filter((m) => m.userEmail === req.user.email)
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
    res.json({ uploads: userUploads });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Initialize or resume an upload by file fingerprint
app.post('/api/uploads/init', requireAuth, async (req, res) => {
  try {
    const { filename, fileSize, chunkSize, fingerprint } = req.body || {};
    if (!filename || typeof fileSize !== 'number' || fileSize <= 0 || typeof chunkSize !== 'number' || chunkSize <= 0) {
      return res.status(400).json({ error: 'Invalid filename, fileSize, or chunkSize.' });
    }

    const all = await listAllMetadata();
    const existing = all.find(
      (m) =>
        m.userEmail === req.user.email &&
        m.status === 'in_progress' &&
        m.fingerprint === fingerprint &&
        m.fileSize === fileSize &&
        m.chunkSize === chunkSize &&
        fs.existsSync(getTempPath(m.uploadId))
    );

    if (existing) {
      return res.json({
        resumed: true,
        upload: existing
      });
    }

    const uploadId = crypto.randomUUID();
    const totalChunks = Math.ceil(fileSize / chunkSize);
    const safeFilename = sanitizeFilename(filename);

    // Create empty .part file
    await fsp.writeFile(getTempPath(uploadId), Buffer.alloc(0));

    const meta = {
      uploadId,
      userEmail: req.user.email,
      filename,
      safeFilename,
      fileSize,
      chunkSize,
      totalChunks,
      fingerprint: fingerprint || `${filename}-${fileSize}`,
      receivedChunks: [],
      uploadedBytes: 0,
      status: 'in_progress',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      completedPath: null,
      sha256: null
    };

    await writeMetadata(meta);
    res.status(201).json({ resumed: false, upload: meta });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload a single binary chunk at its exact byte offset
app.put(
  '/api/uploads/:uploadId/chunk',
  requireAuth,
  express.raw({ type: 'application/octet-stream', limit: '10mb' }),
  async (req, res) => {
    const { uploadId } = req.params;
    const chunkIndex = Number(req.headers['x-chunk-index']);
    const chunkOffset = Number(req.headers['x-chunk-offset']);
    const expectedSha = req.headers['x-chunk-sha256'];

    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
      return res.status(400).json({ error: 'Empty chunk payload.' });
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || !Number.isInteger(chunkOffset) || chunkOffset < 0) {
      return res.status(400).json({ error: 'Invalid X-Chunk-Index or X-Chunk-Offset header.' });
    }

    if (expectedSha) {
      const actualSha = crypto.createHash('sha256').update(req.body).digest('hex');
      if (actualSha !== expectedSha) {
        return res.status(422).json({ error: 'Chunk checksum mismatch.' });
      }
    }

    try {
      const result = await withUploadLock(uploadId, async () => {
        const meta = await readMetadata(uploadId);
        if (meta.userEmail !== req.user.email) {
          return { status: 403, body: { error: 'Forbidden.' } };
        }
        if (meta.status === 'completed') {
          return { status: 409, body: { error: 'Upload already completed.' } };
        }
        if (chunkIndex >= meta.totalChunks) {
          return { status: 400, body: { error: 'Chunk index out of bounds.' } };
        }

        const tempPath = getTempPath(uploadId);
        const handle = await fsp.open(tempPath, fs.existsSync(tempPath) ? 'r+' : 'w+');
        try {
          await handle.write(req.body, 0, req.body.length, chunkOffset);
        } finally {
          await handle.close();
        }

        if (!meta.receivedChunks.includes(chunkIndex)) {
          meta.receivedChunks.push(chunkIndex);
          meta.receivedChunks.sort((a, b) => a - b);
        }

        // Calculate exact uploaded bytes from unique received chunks
        let totalReceivedBytes = 0;
        for (const idx of meta.receivedChunks) {
          const isLast = idx === meta.totalChunks - 1;
          const size = isLast
            ? meta.fileSize - idx * meta.chunkSize
            : meta.chunkSize;
          totalReceivedBytes += size;
        }
        meta.uploadedBytes = Math.min(totalReceivedBytes, meta.fileSize);

        await writeMetadata(meta);
        return {
          status: 200,
          body: {
            uploadId: meta.uploadId,
            chunkIndex,
            uploadedBytes: meta.uploadedBytes,
            totalBytes: meta.fileSize,
            receivedChunks: meta.receivedChunks
          }
        };
      });

      res.status(result.status).json(result.body);
    } catch (err) {
      if (err.code === 'ENOENT') {
        return res.status(404).json({ error: 'Upload session not found.' });
      }
      res.status(500).json({ error: err.message });
    }
  }
);

app.get('/api/uploads/:uploadId/status', requireAuth, async (req, res) => {
  try {
    const meta = await readMetadata(req.params.uploadId);
    if (meta.userEmail !== req.user.email) {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    res.json({ upload: meta });
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.status(404).json({ error: 'Upload not found.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/uploads/:uploadId/complete', requireAuth, async (req, res) => {
  const { uploadId } = req.params;
  try {
    const result = await withUploadLock(uploadId, async () => {
      const meta = await readMetadata(uploadId);
      if (meta.userEmail !== req.user.email) {
        return { status: 403, body: { error: 'Forbidden.' } };
      }
      if (meta.status === 'completed') {
        return { status: 200, body: { upload: meta } };
      }
      if (meta.receivedChunks.length < meta.totalChunks || meta.uploadedBytes < meta.fileSize) {
        return {
          status: 400,
          body: {
            error: `Upload incomplete (${meta.receivedChunks.length}/${meta.totalChunks} chunks received).`
          }
        };
      }

      const tempPath = getTempPath(uploadId);
      const finalFilename = `${uploadId}_${meta.safeFilename}`;
      const finalPath = path.join(COMPLETED_DIR, finalFilename);

      await fsp.rename(tempPath, finalPath);
      const sha256 = await computeFileSha256(finalPath);

      meta.status = 'completed';
      meta.completedPath = finalFilename;
      meta.sha256 = sha256;
      await writeMetadata(meta);

      return { status: 200, body: { upload: meta } };
    });

    res.status(result.status).json(result.body);
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.status(404).json({ error: 'Upload not found.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Preview first few rows & row count of an uploaded CSV
app.get('/api/uploads/:uploadId/preview', requireAuth, async (req, res) => {
  try {
    const meta = await readMetadata(req.params.uploadId);
    if (meta.userEmail !== req.user.email) {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    if (meta.status !== 'completed' || !meta.completedPath) {
      return res.status(400).json({ error: 'Upload is not completed yet.' });
    }

    const filePath = path.join(COMPLETED_DIR, meta.completedPath);
    const sampleLines = [];
    let totalRows = 0;

    await new Promise((resolve, reject) => {
      let leftover = '';
      const stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
      stream.on('data', (chunk) => {
        const parts = (leftover + chunk).split(/\r?\n/);
        leftover = parts.pop() || '';
        for (const line of parts) {
          if (line.trim() === '') continue;
          totalRows++;
          if (sampleLines.length < 11) {
            sampleLines.push(line);
          }
        }
      });
      stream.on('end', () => {
        if (leftover.trim() !== '') {
          totalRows++;
          if (sampleLines.length < 11) {
            sampleLines.push(leftover);
          }
        }
        resolve();
      });
      stream.on('error', reject);
    });

    const parseCsvLine = (line) => line.split(',').map((cell) => cell.trim().replace(/^"|"$/g, ''));
    const headers = sampleLines.length > 0 ? parseCsvLine(sampleLines[0]) : [];
    const rows = sampleLines.slice(1).map(parseCsvLine);

    res.json({
      filename: meta.filename,
      fileSize: meta.fileSize,
      sha256: meta.sha256,
      totalRows: Math.max(0, totalRows - 1),
      headers,
      rows
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Extract TF-IDF keywords from CSV articles and build clickable word cloud data
app.get('/api/uploads/:uploadId/wordcloud', requireAuth, async (req, res) => {
  try {
    const meta = await readMetadata(req.params.uploadId);
    if (meta.userEmail !== req.user.email) {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    if (meta.status !== 'completed' || !meta.completedPath) {
      return res.status(400).json({ error: 'Upload is not completed yet.' });
    }
    if (meta.fileSize > 25 * 1024 * 1024) {
      return res.status(400).json({ error: 'File exceeds 25 MB limit for in-memory article keyword analysis.' });
    }

    const filePath = path.join(COMPLETED_DIR, meta.completedPath);
    const csvText = await fsp.readFile(filePath, 'utf8');
    const analysis = analyzeArticlesCsv(csvText, {
      topWords: req.query.topWords,
      keywordsPerArticle: req.query.keywordsPerArticle,
      titleCol: req.query.titleCol,
      contentCol: req.query.contentCol
    });

    res.json({
      uploadId: meta.uploadId,
      filename: meta.filename,
      ...analysis
    });
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.status(404).json({ error: 'Upload not found.' });
    }
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/uploads/:uploadId/download', requireAuth, async (req, res) => {
  try {
    const meta = await readMetadata(req.params.uploadId);
    if (meta.userEmail !== req.user.email) {
      return res.status(403).json({ error: 'Forbidden.' });
    }
    if (meta.status !== 'completed' || !meta.completedPath) {
      return res.status(400).json({ error: 'Upload not completed.' });
    }
    const filePath = path.join(COMPLETED_DIR, meta.completedPath);
    res.download(filePath, meta.filename);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.delete('/api/uploads/:uploadId', requireAuth, async (req, res) => {
  const { uploadId } = req.params;
  try {
    const meta = await readMetadata(uploadId);
    if (meta.userEmail !== req.user.email) {
      return res.status(403).json({ error: 'Forbidden.' });
    }

    const tempPath = getTempPath(uploadId);
    if (fs.existsSync(tempPath)) await fsp.unlink(tempPath);

    if (meta.completedPath) {
      const compPath = path.join(COMPLETED_DIR, meta.completedPath);
      if (fs.existsSync(compPath)) await fsp.unlink(compPath);
    }

    await fsp.unlink(getMetadataPath(uploadId));
    res.json({ ok: true });
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.status(404).json({ error: 'Upload not found.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Ensure unknown /api routes always return JSON instead of HTML 404 pages
app.use('/api', (req, res) => {
  res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.originalUrl}` });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`SIBIA Resumable Upload Server running at http://localhost:${PORT}`);
  });
}

module.exports = app;
