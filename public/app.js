(() => {
  const TOKEN_KEY = 'sibia_auth_token';

  // State
  let authToken = localStorage.getItem(TOKEN_KEY) || null;
  let currentUser = null;
  let activeTransfer = null; // { file, uploadId, chunkSize, totalChunks, receivedChunks: Set, uploadedBytes, status, abortController }
  let pendingResumeUpload = null; // Used when resuming an in-progress server upload after page refresh
  let serverUploadsCache = [];
  let wcState = { uploadId: null, data: null, selectedWord: null };

  // DOM Elements
  const loginView = document.getElementById('login-view');
  const appView = document.getElementById('app-view');
  const tabUpload = document.getElementById('tab-upload');
  const tabWordcloud = document.getElementById('tab-wordcloud');
  const uploadView = document.getElementById('upload-view');
  const wordcloudView = document.getElementById('wordcloud-view');
  const loginForm = document.getElementById('login-form');
  const emailInput = document.getElementById('email');
  const passwordInput = document.getElementById('password');
  const loginError = document.getElementById('login-error');
  const userBadge = document.getElementById('user-badge');
  const logoutBtn = document.getElementById('logout-btn');

  const dropzone = document.getElementById('dropzone');
  const fileInput = document.getElementById('file-input');
  const generateArticlesBtn = document.getElementById('generate-articles-btn');
  const generateCsvBtn = document.getElementById('generate-csv-btn');
  const chunkSizeSelect = document.getElementById('chunk-size-select');
  const throttleToggle = document.getElementById('throttle-toggle');

  const activeCard = document.getElementById('active-transfer-card');
  const activeFilename = document.getElementById('active-filename');
  const activeMeta = document.getElementById('active-meta');
  const activeStatusBadge = document.getElementById('active-status-badge');
  const progressPercent = document.getElementById('progress-percent');
  const progressBytes = document.getElementById('progress-bytes');
  const progressSpeed = document.getElementById('progress-speed');
  const progressFill = document.getElementById('progress-fill');
  const chunkCountLabel = document.getElementById('chunk-count-label');
  const chunkGrid = document.getElementById('chunk-grid');

  const startResumeBtn = document.getElementById('start-resume-btn');
  const pauseBtn = document.getElementById('pause-btn');
  const dropBtn = document.getElementById('drop-btn');
  const cancelBtn = document.getElementById('cancel-btn');
  const protocolLog = document.getElementById('protocol-log');
  const clearLogBtn = document.getElementById('clear-log-btn');

  const uploadsList = document.getElementById('uploads-list');
  const refreshListBtn = document.getElementById('refresh-list-btn');

  const previewModal = document.getElementById('preview-modal');
  const modalBackdrop = document.getElementById('modal-backdrop');
  const closeModalBtn = document.getElementById('close-modal-btn');
  const previewTitle = document.getElementById('preview-title');
  const previewMeta = document.getElementById('preview-meta');
  const previewTableWrap = document.getElementById('preview-table-wrap');

  const wcSummary = document.getElementById('wc-summary');
  const wcDatasetSelect = document.getElementById('wc-dataset-select');
  const wcTitleCol = document.getElementById('wc-title-col');
  const wcContentCol = document.getElementById('wc-content-col');
  const wcKpaSelect = document.getElementById('wc-kpa-select');
  const wcTopwordsSelect = document.getElementById('wc-topwords-select');
  const wcAnalyzeBtn = document.getElementById('wc-analyze-btn');
  const wcClearFilterBtn = document.getElementById('wc-clear-filter-btn');
  const wordcloudCanvas = document.getElementById('wordcloud-canvas');
  const articlesPanelTitle = document.getElementById('articles-panel-title');
  const articlesPanelSub = document.getElementById('articles-panel-sub');
  const articlesList = document.getElementById('articles-list');

  function switchTab(tabName) {
    if (tabName === 'wordcloud') {
      tabUpload.classList.remove('active');
      tabWordcloud.classList.add('active');
      uploadView.classList.add('hidden');
      wordcloudView.classList.remove('hidden');
      populateDatasetDropdown();
    } else {
      tabWordcloud.classList.remove('active');
      tabUpload.classList.add('active');
      wordcloudView.classList.add('hidden');
      uploadView.classList.remove('hidden');
    }
  }

  tabUpload.addEventListener('click', () => switchTab('upload'));
  tabWordcloud.addEventListener('click', () => switchTab('wordcloud'));

  // Helpers
  function formatBytes(bytes) {
    if (bytes === 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
  }

  function makeFingerprint(file) {
    return `${file.name}::${file.size}::${file.lastModified}`;
  }

  async function sha256Hex(arrayBuffer) {
    if (!window.crypto || !window.crypto.subtle) return null;
    const hashBuf = await crypto.subtle.digest('SHA-256', arrayBuffer);
    return Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  function logEvent(message, level = 'info') {
    const time = new Date().toLocaleTimeString();
    const line = document.createElement('div');
    line.className = `log-line ${level}`;
    line.textContent = `[${time}] ${message}`;
    protocolLog.appendChild(line);
    protocolLog.scrollTop = protocolLog.scrollHeight;
  }

  async function apiFetch(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (authToken) {
      headers['Authorization'] = `Bearer ${authToken}`;
    }
    const res = await fetch(url, { ...options, headers });
    if (res.status === 401 && authToken) {
      handleLogoutLocal();
      throw new Error('Session expired. Please log in again.');
    }
    return res;
  }

  // Auth Flow
  function showLogin() {
    loginView.classList.remove('hidden');
    appView.classList.add('hidden');
  }

  function showApp() {
    loginView.classList.add('hidden');
    appView.classList.remove('hidden');
    userBadge.textContent = `${currentUser.name} (${currentUser.email})`;
    loadServerUploads();
  }

  function handleLogoutLocal() {
    authToken = null;
    currentUser = null;
    localStorage.removeItem(TOKEN_KEY);
    if (activeTransfer && activeTransfer.abortController) {
      activeTransfer.abortController.abort();
    }
    activeTransfer = null;
    activeCard.classList.add('hidden');
    showLogin();
  }

  document.querySelectorAll('.demo-buttons button').forEach((btn) => {
    btn.addEventListener('click', () => {
      emailInput.value = btn.dataset.email;
      passwordInput.value = btn.dataset.pass;
      loginError.classList.add('hidden');
    });
  });

  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.classList.add('hidden');
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: emailInput.value.trim(),
          password: passwordInput.value
        })
      });
      const data = await res.json();
      if (!res.ok) {
        loginError.textContent = data.error || 'Login failed.';
        loginError.classList.remove('hidden');
        return;
      }
      authToken = data.token;
      currentUser = data.user;
      localStorage.setItem(TOKEN_KEY, authToken);
      showApp();
    } catch (err) {
      loginError.textContent = err.message;
      loginError.classList.remove('hidden');
    }
  });

  logoutBtn.addEventListener('click', async () => {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore network errors on logout
    }
    handleLogoutLocal();
  });

  // Check existing session on page load
  async function initAuth() {
    if (!authToken) {
      showLogin();
      return;
    }
    try {
      const res = await apiFetch('/api/auth/me');
      if (!res.ok) {
        handleLogoutLocal();
        return;
      }
      const data = await res.json();
      currentUser = data.user;
      showApp();
    } catch {
      showLogin();
    }
  }

  // File Selection & Sample CSV Generator
  dropzone.addEventListener('click', () => {
    pendingResumeUpload = null;
    fileInput.click();
  });

  dropzone.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });

  dropzone.addEventListener('dragleave', () => {
    dropzone.classList.remove('dragover');
  });

  dropzone.addEventListener('drop', (e) => {
    e.preventDefault();
    dropzone.classList.remove('dragover');
    if (e.dataTransfer.files.length > 0) {
      pendingResumeUpload = null;
      prepareFileUpload(e.dataTransfer.files[0]);
    }
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files.length > 0) {
      const file = fileInput.files[0];
      fileInput.value = '';
      if (pendingResumeUpload) {
        const target = pendingResumeUpload;
        pendingResumeUpload = null;
        if (file.size !== target.fileSize) {
          alert(`Selected file size (${formatBytes(file.size)}) does not match server upload (${formatBytes(target.fileSize)}). Please select the exact same file.`);
          return;
        }
        prepareFileUpload(file, target);
      } else {
        prepareFileUpload(file);
      }
    }
  });

  generateArticlesBtn.addEventListener('click', () => {
    const sampleArticles = [
      ['Neural Networks Transform Medical Imaging', 'Healthcare AI', 'Dr. Anita Rao', '2026-10-12', 'Deep learning and convolutional neural networks are improving radiology diagnostics by detecting lung nodules and retinal lesions earlier than traditional screening workflows.'],
      ['Zero Trust Security in Cloud Infrastructure', 'Cybersecurity', 'Vikram Mehta', '2026-10-14', 'Modern cloud infrastructure relies on zero trust architecture, continuous identity verification, micro-segmentation, and encrypted service meshes to prevent lateral movement.'],
      ['Real-Time Fraud Detection with Streaming Analytics', 'FinTech', 'Priya Nair', '2026-10-15', 'Payment processors deploy real-time streaming analytics and anomaly detection models to block fraudulent card transactions within milliseconds without slowing checkout.'],
      ['Kubernetes Autoscaling for Microservices', 'Cloud Computing', 'Rohan Kulkarni', '2026-10-18', 'Horizontal pod autoscaling and event-driven Kubernetes workloads help engineering teams handle traffic spikes while optimizing cloud compute costs.'],
      ['Predictive Maintenance in Smart Manufacturing', 'Industrial IoT', 'Suresh Iyer', '2026-10-20', 'Vibration sensors and time-series machine learning models predict turbine and bearing failures weeks before breakdown, reducing unplanned factory downtime.'],
      ['Transformer Models for Legal Document Review', 'NLP & AI', 'Meera Joshi', '2026-10-22', 'Large language models and transformer architectures accelerate contract review by extracting indemnity clauses, compliance obligations, and risk summaries.'],
      ['Supply Chain Visibility with Digital Twins', 'Logistics', 'Arjun Verma', '2026-10-24', 'Global logistics providers build supply chain digital twins to simulate port congestion, reroute freight shipments, and minimize inventory stockouts.'],
      ['Open Banking APIs and Instant Payments', 'FinTech', 'Neha Kapoor', '2026-10-26', 'Open banking standards enable secure API integrations between retail banks and fintech apps, powering instant account-to-account payments and personal budgeting.'],
      ['Differential Privacy in Healthcare Datasets', 'Healthcare AI', 'Dr. Anita Rao', '2026-10-28', 'Hospitals share clinical research data safely using differential privacy and federated learning, protecting patient records while training diagnostic models.'],
      ['Ransomware Defense and Immutable Backups', 'Cybersecurity', 'Vikram Mehta', '2026-11-01', 'Security teams combine endpoint detection with immutable cloud backups and automated incident response playbooks to recover rapidly from ransomware attacks.'],
      ['Serverless Edge Computing for Low Latency', 'Cloud Computing', 'Rohan Kulkarni', '2026-11-03', 'Running serverless functions at edge locations reduces network latency for personalization engines, IoT telemetry ingestion, and API gateways.'],
      ['Sentiment Analysis on Customer Support Tickets', 'NLP & AI', 'Meera Joshi', '2026-11-05', 'Natural language processing pipelines score customer sentiment across support tickets and chat transcripts, routing urgent escalations to senior specialists.'],
      ['Credit Risk Scoring Using Alternative Data', 'FinTech', 'Priya Nair', '2026-11-07', 'Lenders combine cash-flow analytics and utility payment histories with gradient boosted decision trees to expand credit access for small businesses.'],
      ['Cold Chain Monitoring for Vaccine Distribution', 'Logistics', 'Arjun Verma', '2026-11-09', 'Temperature-controlled logistics rely on cellular IoT trackers and automated alerts to preserve vaccine potency across multi-stage distribution routes.'],
      ['API Security and OAuth Token Hardening', 'Cybersecurity', 'Vikram Mehta', '2026-11-11', 'Protecting REST and GraphQL APIs requires strict schema validation, short-lived OAuth tokens, rate limiting, and automated vulnerability scanning.'],
      ['Wearable ECG Sensors for Arrhythmia Alerts', 'Healthcare AI', 'Dr. Anita Rao', '2026-11-13', 'Smartwatch ECG sensors stream continuous heart rhythm telemetry to cloud cardiology platforms, flagging atrial fibrillation episodes for physician review.'],
      ['Vector Databases for Semantic Search', 'NLP & AI', 'Meera Joshi', '2026-11-15', 'Embedding models and vector databases power semantic search and retrieval-augmented generation, helping analysts query millions of enterprise documents.'],
      ['FinOps Practices to Control Cloud Spend', 'Cloud Computing', 'Rohan Kulkarni', '2026-11-17', 'FinOps teams track Kubernetes cluster utilization, spot instance savings, and storage tiering to eliminate wasted cloud infrastructure spend.'],
      ['Warehouse Robotics and Computer Vision', 'Logistics', 'Arjun Verma', '2026-11-19', 'Autonomous mobile robots guided by computer vision sort parcels and optimize warehouse picking paths during peak e-commerce fulfillment.'],
      ['Biometric Authentication in Mobile Banking', 'FinTech', 'Neha Kapoor', '2026-11-21', 'Mobile banking apps pair hardware-backed passkeys and biometric authentication with behavioral risk scoring to prevent account takeover fraud.'],
      ['Phishing Simulation and Security Awareness', 'Cybersecurity', 'Vikram Mehta', '2026-11-23', 'Enterprise security programs run continuous phishing simulations and passwordless MFA rollouts to reduce credential compromise across remote teams.'],
      ['Genomic Sequencing Pipelines in the Cloud', 'Healthcare AI', 'Dr. Anita Rao', '2026-11-25', 'Elastic cloud compute clusters process whole-genome sequencing workflows in hours, accelerating precision oncology treatment selection.'],
      ['Topic Modeling on News Archives with TF-IDF', 'NLP & AI', 'Meera Joshi', '2026-11-27', 'Data analysts apply TF-IDF weighting and topic modeling to large news archives to surface emerging industry themes and keyword clusters.'],
      ['Multi-Region Database Replication Strategies', 'Cloud Computing', 'Rohan Kulkarni', '2026-11-29', 'Distributed SQL databases use consensus replication across cloud regions to guarantee high availability and low-latency reads for global users.'],
      ['Cross-Border Settlement with ISO 20022', 'FinTech', 'Priya Nair', '2026-12-01', 'Financial institutions adopt ISO 20022 structured messaging to enrich cross-border payment compliance screening and accelerate treasury reconciliation.'],
      ['Demand Forecasting for Retail Inventory', 'Logistics', 'Arjun Verma', '2026-12-03', 'Retailers combine seasonal sales history, weather signals, and machine learning demand forecasting to balance regional warehouse inventory.'],
      ['Container Image Signing and Supply Chain Trust', 'Cybersecurity', 'Vikram Mehta', '2026-12-05', 'DevSecOps pipelines enforce cryptographic container image signing and SBOM verification before deploying microservices to production clusters.'],
      ['Clinical Trial Matching with NLP', 'Healthcare AI', 'Dr. Anita Rao', '2026-12-07', 'Natural language processing parses unstructured oncology notes to match eligible patients with active clinical trials in seconds.'],
      ['Graph Neural Networks for Fraud Rings', 'FinTech', 'Priya Nair', '2026-12-09', 'Graph neural networks analyze shared devices, bank accounts, and merchant links to uncover coordinated synthetic identity fraud rings.'],
      ['Observability for Distributed Microservices', 'Cloud Computing', 'Rohan Kulkarni', '2026-12-11', 'OpenTelemetry distributed tracing, structured logs, and Prometheus metrics give SRE teams end-to-end visibility across microservices.']
    ];

    const csvEscape = (v) => `"${String(v).replace(/"/g, '""')}"`;
    const lines = ['title,category,author,published_date,content'];
    for (const row of sampleArticles) {
      lines.push(row.map(csvEscape).join(','));
    }
    const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
    const file = new File([blob], 'sibia_articles_sample.csv', {
      type: 'text/csv',
      lastModified: 1733900000000
    });
    prepareFileUpload(file);
  });

  generateCsvBtn.addEventListener('click', () => {
    generateCsvBtn.disabled = true;
    generateCsvBtn.textContent = 'Generating 12 MB CSV...';
    setTimeout(() => {
      const header = 'transaction_id,customer_id,region,product,quantity,unit_price,total_amount,timestamp\n';
      const regions = ['North', 'South', 'East', 'West'];
      const products = ['SKU-101', 'SKU-204', 'SKU-309', 'SKU-412', 'SKU-550'];
      const rows = [];
      // ~200,000 rows ≈ 12 MB
      for (let i = 1; i <= 200000; i++) {
        const cust = 1000 + (i % 5000);
        const reg = regions[i % regions.length];
        const prod = products[i % products.length];
        const qty = (i % 9) + 1;
        const price = ((i % 45) + 10) * 1.5;
        const total = (qty * price).toFixed(2);
        rows.push(`TXN-${String(i).padStart(7, '0')},CUST-${cust},${reg},${prod},${qty},${price.toFixed(2)},${total},2026-12-01T10:${String(i % 60).padStart(2, '0')}:00Z\n`);
      }
      const blob = new Blob([header, ...rows], { type: 'text/csv' });
      const sampleFile = new File([blob], 'sibia_analytics_sample_12mb.csv', {
        type: 'text/csv',
        lastModified: 1733047200000
      });
      generateCsvBtn.disabled = false;
      generateCsvBtn.textContent = 'Generate Sample CSV (~12 MB)';
      prepareFileUpload(sampleFile);
    }, 30);
  });

  // Prepare & Initialize Upload
  async function prepareFileUpload(file, existingServerMeta = null) {
    if (activeTransfer && activeTransfer.status === 'uploading') {
      activeTransfer.abortController?.abort();
    }

    const chunkSize = existingServerMeta ? existingServerMeta.chunkSize : Number(chunkSizeSelect.value);
    const totalChunks = Math.ceil(file.size / chunkSize);

    activeTransfer = {
      file,
      uploadId: existingServerMeta ? existingServerMeta.uploadId : null,
      chunkSize,
      totalChunks,
      receivedChunks: new Set(existingServerMeta ? existingServerMeta.receivedChunks : []),
      uploadedBytes: existingServerMeta ? existingServerMeta.uploadedBytes : 0,
      status: 'ready',
      abortController: null,
      manualPause: false,
      simulatedDrop: false
    };

    protocolLog.innerHTML = '';
    activeCard.classList.remove('hidden');
    activeFilename.textContent = file.name;
    activeMeta.textContent = `Size: ${formatBytes(file.size)} | Chunk: ${formatBytes(chunkSize)} | Total Chunks: ${totalChunks}`;

    renderChunkGrid();
    updateTransferUI();

    if (existingServerMeta) {
      logEvent(`Attached local file to existing server session ${existingServerMeta.uploadId.slice(0, 8)}... (${existingServerMeta.receivedChunks.length}/${totalChunks} chunks already saved)`, 'warn');
      startOrResumeUpload();
    } else {
      await initOrCheckServerSession();
    }
  }

  async function initOrCheckServerSession() {
    if (!activeTransfer) return;
    const { file, chunkSize } = activeTransfer;
    const fingerprint = makeFingerprint(file);

    try {
      const res = await apiFetch('/api/uploads/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          filename: file.name,
          fileSize: file.size,
          chunkSize,
          fingerprint
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Failed to initialize upload.');

      const upload = data.upload;
      activeTransfer.uploadId = upload.uploadId;
      activeTransfer.receivedChunks = new Set(upload.receivedChunks);
      activeTransfer.uploadedBytes = upload.uploadedBytes;

      if (data.resumed && upload.receivedChunks.length > 0) {
        activeTransfer.status = 'interrupted';
        logEvent(
          `Found incomplete server state! Resumable from ${formatBytes(upload.uploadedBytes)} (${upload.receivedChunks.length}/${upload.totalChunks} chunks saved).`,
          'warn'
        );
      } else {
        logEvent(`Initialized upload session ${upload.uploadId.slice(0, 8)}...`, 'info');
      }

      renderChunkGrid();
      updateTransferUI();
      loadServerUploads();
    } catch (err) {
      logEvent(`Init error: ${err.message}`, 'err');
    }
  }

  async function startOrResumeUpload() {
    if (!activeTransfer) return;
    if (!activeTransfer.uploadId) {
      await initOrCheckServerSession();
      if (!activeTransfer.uploadId) return;
    }

    // Always sync with server's latest saved state before resuming
    try {
      const statusRes = await apiFetch(`/api/uploads/${activeTransfer.uploadId}/status`);
      if (statusRes.ok) {
        const statusData = await statusRes.json();
        activeTransfer.receivedChunks = new Set(statusData.upload.receivedChunks);
        activeTransfer.uploadedBytes = statusData.upload.uploadedBytes;
        renderChunkGrid();
      }
    } catch {
      // If offline, loop below will handle the failure
    }

    activeTransfer.status = 'uploading';
    activeTransfer.manualPause = false;
    activeTransfer.simulatedDrop = false;
    updateTransferUI();

    const startTime = performance.now();
    let bytesThisRun = 0;

    logEvent(
      `Starting transfer from chunk #${findNextMissingChunk()} (saved on server: ${formatBytes(activeTransfer.uploadedBytes)})`,
      'info'
    );

    for (let idx = 0; idx < activeTransfer.totalChunks; idx++) {
      if (activeTransfer.receivedChunks.has(idx)) continue;
      if (activeTransfer.manualPause || activeTransfer.simulatedDrop) break;

      const offset = idx * activeTransfer.chunkSize;
      const end = Math.min(offset + activeTransfer.chunkSize, activeTransfer.file.size);
      const blobSlice = activeTransfer.file.slice(offset, end);
      const buffer = await blobSlice.arrayBuffer();
      const checksum = await sha256Hex(buffer);

      markChunkCell(idx, 'sending');
      activeTransfer.abortController = new AbortController();

      try {
        if (throttleToggle.checked) {
          await new Promise((r) => setTimeout(r, 180));
          if (activeTransfer.manualPause || activeTransfer.simulatedDrop) {
            markChunkCell(idx, '');
            break;
          }
        }

        const headers = {
          'Content-Type': 'application/octet-stream',
          'X-Chunk-Index': String(idx),
          'X-Chunk-Offset': String(offset)
        };
        if (checksum) headers['X-Chunk-Sha256'] = checksum;

        const res = await apiFetch(`/api/uploads/${activeTransfer.uploadId}/chunk`, {
          method: 'PUT',
          headers,
          body: buffer,
          signal: activeTransfer.abortController.signal
        });

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || `Chunk ${idx} failed`);

        activeTransfer.receivedChunks = new Set(data.receivedChunks);
        activeTransfer.uploadedBytes = data.uploadedBytes;
        bytesThisRun += buffer.byteLength;

        const elapsedSec = Math.max(0.1, (performance.now() - startTime) / 1000);
        const speedBps = bytesThisRun / elapsedSec;
        progressSpeed.textContent = `${formatBytes(speedBps)}/s`;

        markChunkCell(idx, 'saved');
        updateTransferUI();
        logEvent(`PUT chunk #${idx} (${formatBytes(offset)} - ${formatBytes(end)}) saved`, 'ok');
      } catch (err) {
        markChunkCell(idx, 'failed');
        if (activeTransfer.manualPause) {
          activeTransfer.status = 'paused';
          logEvent(`Paused by user at chunk #${idx}. Server saved ${formatBytes(activeTransfer.uploadedBytes)}.`, 'warn');
        } else if (activeTransfer.simulatedDrop) {
          activeTransfer.status = 'interrupted';
          logEvent(`SIMULATED NETWORK DROP at chunk #${idx}! Server saved ${formatBytes(activeTransfer.uploadedBytes)}. Click Resume to continue.`, 'err');
        } else {
          activeTransfer.status = 'interrupted';
          logEvent(`Network/Server interruption at chunk #${idx}: ${err.message}. Click Resume when ready.`, 'err');
        }
        progressSpeed.textContent = '';
        updateTransferUI();
        loadServerUploads();
        return;
      }
    }

    if (activeTransfer.manualPause) {
      activeTransfer.status = 'paused';
      progressSpeed.textContent = '';
      updateTransferUI();
      loadServerUploads();
      return;
    }

    if (activeTransfer.simulatedDrop) {
      activeTransfer.status = 'interrupted';
      progressSpeed.textContent = '';
      updateTransferUI();
      loadServerUploads();
      return;
    }

    // All chunks uploaded -> Complete
    if (activeTransfer.receivedChunks.size === activeTransfer.totalChunks) {
      try {
        const compRes = await apiFetch(`/api/uploads/${activeTransfer.uploadId}/complete`, {
          method: 'POST'
        });
        const compData = await compRes.json();
        if (!compRes.ok) throw new Error(compData.error || 'Failed to finalize upload.');

        activeTransfer.status = 'completed';
        progressSpeed.textContent = '';
        logEvent(`COMPLETED! File assembled & verified. SHA-256: ${compData.upload.sha256}`, 'ok');
        updateTransferUI();
        loadServerUploads();
      } catch (err) {
        activeTransfer.status = 'interrupted';
        logEvent(`Finalize error: ${err.message}`, 'err');
        updateTransferUI();
      }
    }
  }

  function findNextMissingChunk() {
    if (!activeTransfer) return 0;
    for (let i = 0; i < activeTransfer.totalChunks; i++) {
      if (!activeTransfer.receivedChunks.has(i)) return i;
    }
    return activeTransfer.totalChunks;
  }

  // Controls
  startResumeBtn.addEventListener('click', () => startOrResumeUpload());

  pauseBtn.addEventListener('click', () => {
    if (!activeTransfer || activeTransfer.status !== 'uploading') return;
    activeTransfer.manualPause = true;
    activeTransfer.abortController?.abort();
  });

  dropBtn.addEventListener('click', () => {
    if (!activeTransfer || activeTransfer.status !== 'uploading') return;
    activeTransfer.simulatedDrop = true;
    activeTransfer.abortController?.abort();
  });

  cancelBtn.addEventListener('click', async () => {
    if (!activeTransfer) return;
    activeTransfer.manualPause = true;
    activeTransfer.abortController?.abort();
    if (activeTransfer.uploadId && activeTransfer.status !== 'completed') {
      try {
        await apiFetch(`/api/uploads/${activeTransfer.uploadId}`, { method: 'DELETE' });
      } catch {
        // ignore
      }
    }
    activeTransfer = null;
    activeCard.classList.add('hidden');
    loadServerUploads();
  });

  clearLogBtn.addEventListener('click', () => {
    protocolLog.innerHTML = '';
  });

  // UI Renderers
  function renderChunkGrid() {
    chunkGrid.innerHTML = '';
    if (!activeTransfer) return;
    for (let i = 0; i < activeTransfer.totalChunks; i++) {
      const cell = document.createElement('div');
      cell.className = 'chunk-cell';
      cell.id = `chunk-cell-${i}`;
      cell.title = `Chunk #${i}`;
      if (activeTransfer.receivedChunks.has(i)) {
        cell.classList.add('saved');
      }
      chunkGrid.appendChild(cell);
    }
  }

  function markChunkCell(idx, stateClass) {
    const cell = document.getElementById(`chunk-cell-${idx}`);
    if (!cell) return;
    cell.classList.remove('sending', 'saved', 'failed');
    if (stateClass) cell.classList.add(stateClass);
  }

  function updateTransferUI() {
    if (!activeTransfer) return;
    const { uploadedBytes, file, receivedChunks, totalChunks, status } = activeTransfer;
    const pct = file.size > 0 ? Math.min(100, (uploadedBytes / file.size) * 100) : 0;

    progressPercent.textContent = `${pct.toFixed(1)}%`;
    progressBytes.textContent = `${formatBytes(uploadedBytes)} / ${formatBytes(file.size)}`;
    progressFill.style.width = `${pct}%`;
    chunkCountLabel.textContent = `${receivedChunks.size} / ${totalChunks} chunks`;

    progressFill.classList.remove('completed', 'interrupted');
    activeStatusBadge.className = 'badge';

    if (status === 'ready') {
      activeStatusBadge.classList.add('badge-info');
      activeStatusBadge.textContent = 'Ready';
      startResumeBtn.textContent = 'Start Upload';
      startResumeBtn.classList.remove('hidden');
      pauseBtn.classList.add('hidden');
      dropBtn.classList.add('hidden');
    } else if (status === 'uploading') {
      activeStatusBadge.classList.add('badge-info');
      activeStatusBadge.textContent = 'Uploading...';
      startResumeBtn.classList.add('hidden');
      pauseBtn.classList.remove('hidden');
      dropBtn.classList.remove('hidden');
    } else if (status === 'paused') {
      progressFill.classList.add('interrupted');
      activeStatusBadge.classList.add('badge-warning');
      activeStatusBadge.textContent = 'Paused';
      startResumeBtn.textContent = 'Resume Upload';
      startResumeBtn.classList.remove('hidden');
      pauseBtn.classList.add('hidden');
      dropBtn.classList.add('hidden');
    } else if (status === 'interrupted') {
      progressFill.classList.add('interrupted');
      activeStatusBadge.classList.add('badge-danger');
      activeStatusBadge.textContent = 'Interrupted';
      startResumeBtn.textContent = 'Resume from Last Saved State';
      startResumeBtn.classList.remove('hidden');
      pauseBtn.classList.add('hidden');
      dropBtn.classList.add('hidden');
    } else if (status === 'completed') {
      progressFill.classList.add('completed');
      activeStatusBadge.classList.add('badge-success');
      activeStatusBadge.textContent = 'Completed';
      startResumeBtn.classList.add('hidden');
      pauseBtn.classList.add('hidden');
      dropBtn.classList.add('hidden');
    }
  }

  // Server Upload History
  refreshListBtn.addEventListener('click', loadServerUploads);

  async function loadServerUploads() {
    try {
      const res = await apiFetch('/api/uploads');
      if (!res.ok) return;
      const data = await res.json();
      serverUploadsCache = data.uploads || [];
      renderServerUploads(serverUploadsCache);
      populateDatasetDropdown();
    } catch {
      // ignore if offline
    }
  }

  function renderServerUploads(uploads) {
    uploadsList.innerHTML = '';
    if (uploads.length === 0) {
      uploadsList.innerHTML = '<p class="muted-text">No uploads on server yet.</p>';
      return;
    }

    for (const u of uploads) {
      const pct = u.fileSize > 0 ? ((u.uploadedBytes / u.fileSize) * 100).toFixed(1) : '0.0';
      const item = document.createElement('div');
      item.className = 'upload-item';

      const badgeClass = u.status === 'completed' ? 'badge-success' : 'badge-warning';
      const badgeLabel = u.status === 'completed' ? 'Completed' : `Incomplete (${pct}%)`;

      item.innerHTML = `
        <div class="upload-item-top">
          <span class="upload-item-name">${escapeHtml(u.filename)}</span>
          <span class="badge ${badgeClass}">${badgeLabel}</span>
        </div>
        <div class="upload-item-meta mono">
          ${formatBytes(u.uploadedBytes)} / ${formatBytes(u.fileSize)} • ${u.receivedChunks.length}/${u.totalChunks} chunks
        </div>
        <div class="upload-item-actions"></div>
      `;

      const actions = item.querySelector('.upload-item-actions');

      if (u.status === 'in_progress') {
        const resumeBtn = document.createElement('button');
        resumeBtn.className = 'btn btn-primary btn-xs';
        resumeBtn.textContent = 'Resume';
        resumeBtn.addEventListener('click', () => {
          if (activeTransfer && activeTransfer.uploadId === u.uploadId && activeTransfer.file) {
            startOrResumeUpload();
          } else {
            pendingResumeUpload = u;
            fileInput.click();
          }
        });
        actions.appendChild(resumeBtn);
      } else if (u.status === 'completed') {
        if (u.filename.toLowerCase().endsWith('.csv')) {
          const wcBtn = document.createElement('button');
          wcBtn.className = 'btn btn-primary btn-xs';
          wcBtn.textContent = 'Analyze & Word Cloud';
          wcBtn.addEventListener('click', () => {
            switchTab('wordcloud');
            loadWordCloudAnalysis(u.uploadId);
          });
          actions.appendChild(wcBtn);

          const previewBtn = document.createElement('button');
          previewBtn.className = 'btn btn-secondary btn-xs';
          previewBtn.textContent = 'Preview CSV';
          previewBtn.addEventListener('click', () => openCsvPreview(u.uploadId));
          actions.appendChild(previewBtn);
        }

        const dlBtn = document.createElement('button');
        dlBtn.className = 'btn btn-ghost btn-xs';
        dlBtn.textContent = 'Download';
        dlBtn.addEventListener('click', () => downloadCompleted(u.uploadId, u.filename));
        actions.appendChild(dlBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.className = 'btn btn-ghost btn-xs';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        await apiFetch(`/api/uploads/${u.uploadId}`, { method: 'DELETE' });
        if (activeTransfer && activeTransfer.uploadId === u.uploadId) {
          activeTransfer = null;
          activeCard.classList.add('hidden');
        }
        loadServerUploads();
      });
      actions.appendChild(delBtn);

      uploadsList.appendChild(item);
    }
  }

  async function downloadCompleted(uploadId, filename) {
    const res = await apiFetch(`/api/uploads/${uploadId}/download`);
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  async function openCsvPreview(uploadId) {
    previewTitle.textContent = 'Loading CSV preview...';
    previewMeta.textContent = '';
    previewTableWrap.innerHTML = '';
    previewModal.classList.remove('hidden');

    try {
      const res = await apiFetch(`/api/uploads/${uploadId}/preview`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Preview failed');

      previewTitle.textContent = data.filename;
      previewMeta.textContent = `Rows: ${data.totalRows.toLocaleString()} | Size: ${formatBytes(data.fileSize)} | SHA-256: ${data.sha256}`;

      const table = document.createElement('table');
      const thead = document.createElement('thead');
      const headRow = document.createElement('tr');
      for (const h of data.headers) {
        const th = document.createElement('th');
        th.textContent = h;
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = document.createElement('tbody');
      for (const row of data.rows) {
        const tr = document.createElement('tr');
        for (const cell of row) {
          const td = document.createElement('td');
          td.textContent = cell;
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      table.appendChild(tbody);
      previewTableWrap.appendChild(table);
    } catch (err) {
      previewTitle.textContent = 'Preview Error';
      previewTableWrap.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
    }
  }

  closeModalBtn.addEventListener('click', () => previewModal.classList.add('hidden'));
  modalBackdrop.addEventListener('click', () => previewModal.classList.add('hidden'));

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // --- Word Cloud & Article Explorer ---
  function populateDatasetDropdown() {
    const completedCsvs = serverUploadsCache.filter(
      (u) => u.status === 'completed' && u.filename.toLowerCase().endsWith('.csv')
    );
    const prev = wcDatasetSelect.value || wcState.uploadId;
    wcDatasetSelect.innerHTML = '';

    if (completedCsvs.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No completed CSVs yet';
      wcDatasetSelect.appendChild(opt);
      return;
    }

    for (const u of completedCsvs) {
      const opt = document.createElement('option');
      opt.value = u.uploadId;
      opt.textContent = `${u.filename} (${formatBytes(u.fileSize)})`;
      wcDatasetSelect.appendChild(opt);
    }

    if (prev && completedCsvs.some((u) => u.uploadId === prev)) {
      wcDatasetSelect.value = prev;
    } else if (!wcState.uploadId && completedCsvs.length > 0) {
      wcDatasetSelect.value = completedCsvs[0].uploadId;
    }
  }

  wcDatasetSelect.addEventListener('change', () => {
    if (wcDatasetSelect.value) {
      wcTitleCol.innerHTML = '';
      wcContentCol.innerHTML = '';
      loadWordCloudAnalysis(wcDatasetSelect.value);
    }
  });

  wcAnalyzeBtn.addEventListener('click', () => {
    const targetId = wcDatasetSelect.value || wcState.uploadId;
    if (!targetId) return;
    loadWordCloudAnalysis(targetId, {
      titleCol: wcTitleCol.value,
      contentCol: wcContentCol.value
    });
  });

  wcClearFilterBtn.addEventListener('click', () => {
    wcState.selectedWord = null;
    wcClearFilterBtn.classList.add('hidden');
    renderWordCloud();
    renderArticles();
  });

  async function loadWordCloudAnalysis(uploadId, colOverrides = {}) {
    if (!uploadId) return;
    wcState.uploadId = uploadId;
    wcState.selectedWord = null;
    wcDatasetSelect.value = uploadId;
    wcClearFilterBtn.classList.add('hidden');
    wordcloudCanvas.innerHTML = '<p class="muted-text">Extracting TF-IDF keywords and building word cloud...</p>';
    articlesList.innerHTML = '';

    const params = new URLSearchParams({
      topWords: wcTopwordsSelect.value,
      keywordsPerArticle: wcKpaSelect.value
    });
    if (colOverrides.titleCol) params.set('titleCol', colOverrides.titleCol);
    if (colOverrides.contentCol) params.set('contentCol', colOverrides.contentCol);

    try {
      const res = await apiFetch(`/api/uploads/${uploadId}/wordcloud?${params.toString()}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Analysis failed.');

      wcState.data = data;
      wcSummary.textContent = data.truncated
        ? `Analyzed first ${data.totalArticles} rows from ${data.filename} (large file capped for fast word cloud).`
        : `Analyzed ${data.totalArticles} articles from ${data.filename} using TF-IDF weighting.`;

      // Populate column selectors
      wcTitleCol.innerHTML = '';
      wcContentCol.innerHTML = '';
      for (const col of data.columns) {
        const optT = document.createElement('option');
        optT.value = col;
        optT.textContent = col;
        wcTitleCol.appendChild(optT);

        const optC = document.createElement('option');
        optC.value = col;
        optC.textContent = col;
        wcContentCol.appendChild(optC);
      }
      if (data.selectedTitleCol) wcTitleCol.value = data.selectedTitleCol;
      if (data.selectedContentCol) wcContentCol.value = data.selectedContentCol;

      renderWordCloud();
      renderArticles();
    } catch (err) {
      wordcloudCanvas.innerHTML = `<p class="error-text">${escapeHtml(err.message)}</p>`;
    }
  }

  function selectKeyword(word) {
    wcState.selectedWord = wcState.selectedWord === word ? null : word;
    if (wcState.selectedWord) {
      wcClearFilterBtn.classList.remove('hidden');
    } else {
      wcClearFilterBtn.classList.add('hidden');
    }
    renderWordCloud();
    renderArticles();
  }

  function renderWordCloud() {
    wordcloudCanvas.innerHTML = '';
    const data = wcState.data;
    if (!data || !data.wordCloud || data.wordCloud.length === 0) {
      wordcloudCanvas.innerHTML = '<p class="muted-text">No keywords extracted from this file.</p>';
      return;
    }

    const scores = data.wordCloud.map((w) => w.score);
    const minScore = Math.min(...scores);
    const maxScore = Math.max(...scores);
    const span = Math.max(0.0001, maxScore - minScore);

    // Deterministic visual shuffle so high-value words sit naturally across the cloud
    const displayWords = [...data.wordCloud].sort((a, b) => a.word.localeCompare(b.word));

    for (const item of displayWords) {
      const ratio = (item.score - minScore) / span;
      const fontSize = (0.88 + ratio * 1.4).toFixed(2);
      const tier = ratio > 0.7 ? 'wc-tier-1' : ratio > 0.45 ? 'wc-tier-2' : ratio > 0.2 ? 'wc-tier-3' : 'wc-tier-4';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `wc-word ${tier}`;
      if (wcState.selectedWord === item.word) {
        btn.classList.add('active');
      }
      btn.style.fontSize = `${fontSize}rem`;
      btn.textContent = item.word;
      btn.title = `${item.word} — ${item.articleCount} article(s) | TF-IDF score: ${item.score}`;
      btn.addEventListener('click', () => selectKeyword(item.word));
      wordcloudCanvas.appendChild(btn);
    }
  }

  function highlightText(text, keyword) {
    const safe = escapeHtml(text);
    if (!keyword) return safe;
    const escapedKw = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`\\b(${escapedKw}[a-z0-9-]*)`, 'gi');
    return safe.replace(regex, '<mark class="hl">$1</mark>');
  }

  function renderArticles() {
    articlesList.innerHTML = '';
    const data = wcState.data;
    if (!data || !data.articles) return;

    const kw = wcState.selectedWord;
    let matched = [];

    if (!kw) {
      matched = data.articles.map((a) => ({ article: a, relevance: null }));
      articlesPanelTitle.textContent = `All Articles (${matched.length})`;
      articlesPanelSub.textContent = 'Click any keyword in the Word Cloud to filter matching articles.';
    } else {
      const kwLower = kw.toLowerCase();
      const kwRegex = new RegExp(`\\b${kwLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i');
      for (const a of data.articles) {
        const extractedHit = a.keywords.find((k) => k.word === kwLower);
        const textHit = kwRegex.test(a.title) || kwRegex.test(a.content);
        if (extractedHit || textHit) {
          matched.push({
            article: a,
            relevance: extractedHit ? extractedHit.score : 0.001
          });
        }
      }
      matched.sort((x, y) => y.relevance - x.relevance);
      articlesPanelTitle.textContent = `Articles matching "${kw}" (${matched.length})`;
      articlesPanelSub.textContent = 'Sorted by TF-IDF keyword relevance to each article.';
    }

    if (matched.length === 0) {
      articlesList.innerHTML = '<p class="muted-text">No articles matched this keyword.</p>';
      return;
    }

    const displayList = matched.slice(0, 100);
    for (const { article, relevance } of displayList) {
      const card = document.createElement('article');
      card.className = 'article-card';

      const metaBadges = Object.entries(article.meta || {})
        .slice(0, 4)
        .map(([k, v]) => `<span class="badge badge-neutral">${escapeHtml(k)}: ${escapeHtml(v)}</span>`)
        .join('');

      const relBadge = relevance !== null
        ? `<span class="badge badge-info mono">Relevance: ${relevance.toFixed(3)}</span>`
        : '';

      card.innerHTML = `
        <div class="article-card-header">
          <h4 class="article-title">${highlightText(article.title, kw)}</h4>
          ${relBadge}
        </div>
        ${metaBadges ? `<div class="article-meta-row">${metaBadges}</div>` : ''}
        <p class="article-body">${highlightText(article.content, kw)}</p>
        <div class="article-keywords"></div>
      `;

      const kwContainer = card.querySelector('.article-keywords');
      for (const k of article.keywords) {
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'kw-pill';
        if (kw === k.word) pill.classList.add('active');
        pill.textContent = `${k.word} (${k.score.toFixed(2)})`;
        pill.addEventListener('click', () => selectKeyword(k.word));
        kwContainer.appendChild(pill);
      }

      articlesList.appendChild(card);
    }
  }

  initAuth();
})();
