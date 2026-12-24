/**
 * RFC-4180 CSV parser & TF-IDF keyword extraction engine for article analysis.
 */

const STOPWORDS = new Set([
  'a', 'about', 'above', 'after', 'again', 'against', 'all', 'also', 'am', 'an', 'and',
  'any', 'are', 'as', 'at', 'be', 'because', 'been', 'before', 'being', 'below',
  'between', 'both', 'but', 'by', 'can', 'could', 'did', 'do', 'does', 'doing',
  'down', 'during', 'each', 'few', 'for', 'from', 'further', 'had', 'has', 'have',
  'having', 'he', 'her', 'here', 'hers', 'herself', 'him', 'himself', 'his', 'how',
  'i', 'if', 'in', 'into', 'is', 'it', 'its', 'itself', 'just', 'like', 'may',
  'me', 'more', 'most', 'my', 'myself', 'new', 'no', 'nor', 'not', 'now', 'of',
  'off', 'on', 'once', 'only', 'or', 'other', 'our', 'ours', 'ourselves', 'out',
  'over', 'own', 'said', 'same', 'she', 'should', 'so', 'some', 'such', 'than',
  'that', 'the', 'their', 'theirs', 'them', 'themselves', 'then', 'there', 'these',
  'they', 'this', 'those', 'through', 'to', 'too', 'under', 'until', 'up', 'use',
  'used', 'using', 'very', 'was', 'we', 'were', 'what', 'when', 'where', 'which',
  'while', 'who', 'whom', 'why', 'will', 'with', 'would', 'you', 'your', 'yours',
  'yourself', 'yourselves', 'one', 'two', 'three', 'many', 'much', 'well', 'even',
  'make', 'made', 'get', 'got', 'help', 'helps', 'way', 'ways', 'across', 'including',
  'based', 'around', 'often', 'every', 'without', 'within', 'among', 'however', 'since'
]);

/**
 * Parses CSV text handling quoted fields, embedded commas, newlines, and escaped quotes.
 */
function parseCsv(text, maxRecords = Infinity) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell.trim());
        cell = '';
      } else if (ch === '\r' && next === '\n') {
        row.push(cell.trim());
        if (row.some((c) => c !== '')) rows.push(row);
        row = [];
        cell = '';
        i++;
        if (rows.length - 1 >= maxRecords) break;
      } else if (ch === '\n' || ch === '\r') {
        row.push(cell.trim());
        if (row.some((c) => c !== '')) rows.push(row);
        row = [];
        cell = '';
        if (rows.length - 1 >= maxRecords) break;
      } else {
        cell += ch;
      }
    }
  }

  if ((cell.length > 0 || row.length > 0) && rows.length - 1 < maxRecords) {
    row.push(cell.trim());
    if (row.some((c) => c !== '')) rows.push(row);
  }

  if (rows.length === 0) return { headers: [], records: [] };
  const headers = rows[0];
  const records = rows.slice(1).map((r) => {
    const obj = {};
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = r[i] ?? '';
    }
    return obj;
  });

  return { headers, records };
}

function tokenize(text) {
  if (!text) return [];
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map((w) => w.replace(/^-+|-+$/g, ''))
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !STOPWORDS.has(w));
}

function detectColumns(headers, records, preferredTitle, preferredContent) {
  const lowerMap = new Map(headers.map((h) => [h.toLowerCase(), h]));

  let titleCol = preferredTitle && headers.includes(preferredTitle) ? preferredTitle : null;
  if (!titleCol) {
    for (const candidate of ['title', 'headline', 'subject', 'article_title', 'name', 'topic']) {
      if (lowerMap.has(candidate)) {
        titleCol = lowerMap.get(candidate);
        break;
      }
    }
  }

  let contentCol = preferredContent && headers.includes(preferredContent) ? preferredContent : null;
  if (!contentCol) {
    for (const candidate of ['content', 'article', 'body', 'text', 'description', 'summary', 'abstract']) {
      if (lowerMap.has(candidate)) {
        contentCol = lowerMap.get(candidate);
        break;
      }
    }
  }

  // Fallback: pick column with longest average text length
  if (!contentCol && headers.length > 0) {
    let bestCol = headers[0];
    let bestAvg = -1;
    const sample = records.slice(0, 50);
    for (const h of headers) {
      if (h === titleCol) continue;
      const avg = sample.reduce((sum, r) => sum + String(r[h] || '').length, 0) / Math.max(1, sample.length);
      if (avg > bestAvg) {
        bestAvg = avg;
        bestCol = h;
      }
    }
    contentCol = bestCol;
  }

  if (!titleCol) titleCol = headers[0] || '';
  return { titleCol, contentCol };
}

/**
 * Extracts TF-IDF keywords per article and builds a clickable word cloud.
 */
function analyzeArticlesCsv(csvText, options = {}) {
  const topWords = Math.min(150, Math.max(10, Number(options.topWords) || 60));
  const keywordsPerArticle = Math.min(20, Math.max(3, Number(options.keywordsPerArticle) || 8));
  const maxArticles = Math.min(1000, Math.max(10, Number(options.maxArticles) || 500));

  const { headers, records } = parseCsv(csvText, maxArticles + 1);
  const truncated = records.length > maxArticles;
  const activeRecords = truncated ? records.slice(0, maxArticles) : records;
  if (headers.length === 0 || activeRecords.length === 0) {
    return {
      columns: headers,
      selectedTitleCol: '',
      selectedContentCol: '',
      totalArticles: 0,
      truncated: false,
      wordCloud: [],
      articles: []
    };
  }

  const { titleCol, contentCol } = detectColumns(
    headers,
    activeRecords,
    options.titleCol,
    options.contentCol
  );

  // Build per-document term counts (title words get 2x weight for higher relevance)
  const docTermCounts = [];
  const docFreq = new Map();

  for (const rec of activeRecords) {
    const titleTokens = titleCol && titleCol !== contentCol ? tokenize(rec[titleCol]) : [];
    const contentTokens = tokenize(rec[contentCol]);

    const counts = new Map();
    for (const w of titleTokens) {
      counts.set(w, (counts.get(w) || 0) + 2);
    }
    for (const w of contentTokens) {
      counts.set(w, (counts.get(w) || 0) + 1);
    }

    docTermCounts.push(counts);
    for (const term of counts.keys()) {
      docFreq.set(term, (docFreq.get(term) || 0) + 1);
    }
  }

  const totalDocs = activeRecords.length;
  const globalWordStats = new Map(); // word -> { scoreSum, articleCount }
  const articles = [];

  for (let i = 0; i < totalDocs; i++) {
    const rec = activeRecords[i];
    const counts = docTermCounts[i];
    const totalTerms = Array.from(counts.values()).reduce((a, b) => a + b, 0) || 1;

    const scored = [];
    for (const [term, count] of counts.entries()) {
      const tf = count / totalTerms;
      const df = docFreq.get(term) || 1;
      const idf = Math.log((totalDocs + 1) / (df + 1)) + 1;
      const tfidf = tf * idf;
      scored.push({ word: term, score: tfidf });
    }

    scored.sort((a, b) => b.score - a.score);
    const topKeywords = scored.slice(0, keywordsPerArticle).map((k) => ({
      word: k.word,
      score: Number(k.score.toFixed(4))
    }));

    for (const kw of topKeywords) {
      const prev = globalWordStats.get(kw.word) || { scoreSum: 0, articleCount: 0 };
      prev.scoreSum += kw.score;
      prev.articleCount += 1;
      globalWordStats.set(kw.word, prev);
    }

    // Collect remaining metadata columns (e.g. category, author, date)
    const meta = {};
    for (const h of headers) {
      if (h !== titleCol && h !== contentCol && rec[h]) {
        meta[h] = rec[h];
      }
    }

    articles.push({
      id: i + 1,
      title: rec[titleCol] || `Article #${i + 1}`,
      content: rec[contentCol] || '',
      meta,
      keywords: topKeywords
    });
  }

  const wordCloud = Array.from(globalWordStats.entries())
    .map(([word, stats]) => ({
      word,
      score: Number(stats.scoreSum.toFixed(4)),
      articleCount: stats.articleCount
    }))
    .sort((a, b) => b.score - a.score || b.articleCount - a.articleCount)
    .slice(0, topWords);

  return {
    columns: headers,
    selectedTitleCol: titleCol,
    selectedContentCol: contentCol,
    totalArticles: articles.length,
    truncated,
    wordCloud,
    articles
  };
}

module.exports = {
  parseCsv,
  analyzeArticlesCsv
};
