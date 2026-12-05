const express = require('express');
const fs = require('fs');
const path = require('path');
const os = require('os');

const app = express();
app.use(express.json({ limit: '1mb' }));

const PORT = parseInt(process.env.PORT, 10) || 8000;

// ============ 持久化存储（多路径兜底 + 自动迁移） ============
// 云函数环境 /tmp 是短命容器级存储，容器冷启动就会清空。
// 启动时按优先级探测多个候选路径，选第一个可写的；并把旧 /tmp 里的文件迁移过去。
let SETTINGS_PATH = '';
let STORAGE_BACKEND = '';

function probeWritableDir(dir) {
  try {
    if (!dir) return false;
    fs.mkdirSync(dir, { recursive: true });
    const probeFile = path.join(dir, '.write_test_' + Date.now() + '.tmp');
    fs.writeFileSync(probeFile, 'ok', 'utf-8');
    fs.unlinkSync(probeFile);
    return true;
  } catch (e) {
    return false;
  }
}

function determineStoragePath() {
  const CANDIDATES = [
    { dir: process.env.MAOYAN_DATA_DIR,            label: 'env:MAOYAN_DATA_DIR' },
    { dir: '/data/maoyan',                          label: '/data/maoyan' },
    { dir: '/persistent/maoyan',                    label: '/persistent/maoyan' },
    { dir: '/var/task/data',                        label: '/var/task/data' },
    { dir: path.join(process.cwd(), 'maoyan-data'), label: 'cwd/maoyan-data' },
    { dir: path.join(os.homedir(), '.maoyan'),      label: 'home/.maoyan' },
    { dir: path.join(process.env.TMPDIR || os.tmpdir(), 'maoyan-persistent'), label: 'tmp/maoyan-persistent' },
    { dir: process.env.TMPDIR || os.tmpdir(),       label: 'tmp (fallback)' }
  ];
  for (const c of CANDIDATES) {
    if (probeWritableDir(c.dir)) { STORAGE_BACKEND = c.label; return path.join(c.dir, 'maoyan-settings.json'); }
  }
  STORAGE_BACKEND = 'tmp-final-fallback';
  return path.join(os.tmpdir(), 'maoyan-settings.json');
}

function migrateOldSettings() {
  const oldPath = path.join(process.env.TMPDIR || os.tmpdir(), 'maoyan-settings.json');
  if (oldPath !== SETTINGS_PATH && fs.existsSync(oldPath) && !fs.existsSync(SETTINGS_PATH)) {
    try {
      const content = fs.readFileSync(oldPath, 'utf-8');
      fs.writeFileSync(SETTINGS_PATH, content, 'utf-8');
      console.log('📦 已从旧路径迁移配置: ' + oldPath + ' → ' + SETTINGS_PATH);
    } catch (e) { console.warn('⚠️ 迁移旧配置失败: ' + e.message); }
  }
}

SETTINGS_PATH = determineStoragePath();
migrateOldSettings();
console.log('💾 配置持久化路径: ' + SETTINGS_PATH + ' (backend=' + STORAGE_BACKEND + ')');

// ============ 默认配置 ============
// profiles: 多个猫眼接口参数配置，每个配置可以是不同影院 / 不同 ci / 不同 mtgsig
const DEFAULT_REQUEST_PARAMS = {
  cinemaId: '1529',
  ci: '59',
  userid: '',
  channelId: '4',
  yodaReady: 'h5',
  csecplatform: '4',
  csecversion: '4.3.0',
  mtgsig: '{"a1":"1.2","a2":1796437197410,"a3":"1796370307656UWAWGAOfd79fef3d01d5e9aadc18ccd4d0c95073660","a5":"JxEW1rjqfStxgKtuyRze/X31xfnLqmm8mN5Z6+DP0LJ1g4YdBd9VE8kcLa6RP382BKNJ5AumsgRH6/XLUOHPMbjsfW==","a6":"hs1.63AW2AMNKu0v8Rf8jrxB8TCjjOBobfAfq9nBshdHvP0pmttbl7g18WlJukTudsGJJB++smdhfaZb+R26+kfdn6uuP+rm5JjGdMpfPR0Z1RQ0QKBTM4hfMLvpYBwx3EJCn","a8":"add0106a24ae0ef731882eef5db73895","a9":"4.3.0,9,2","a10":"c7","x0":4,"d1":"6165c55b91d9d707752b4b15f0bc125e"}'
};

const DEFAULT_SETTINGS = {
  profiles: [
    { name: '默认万达1529', requestParams: { ...DEFAULT_REQUEST_PARAMS } }
  ],
  activeProfileName: '默认万达1529',
  checkInterval: 120,
  maxPushCount: 3,
  webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=29723177-a1ae-4271-8ff6-795ce45e86ec',
  movies: []
};

// ============ 配置持久化 ============
let settings = loadSettings();

function normalizeRequestParams(raw) {
  const p = raw || {};
  return {
    cinemaId: String(p.cinemaId ?? ''),
    ci: String(p.ci ?? ''),
    userid: String(p.userid ?? ''),
    channelId: String(p.channelId ?? ''),
    yodaReady: String(p.yodaReady ?? ''),
    csecplatform: String(p.csecplatform ?? ''),
    csecversion: String(p.csecversion ?? ''),
    mtgsig: String(p.mtgsig ?? '')
  };
}

function normalizeProfiles(rawList) {
  if (!Array.isArray(rawList) || !rawList.length) return [{ name: '默认', requestParams: { ...DEFAULT_REQUEST_PARAMS } }];
  return rawList
    .filter(pf => pf && typeof pf === 'object' && pf.name && pf.name.trim())
    .map(pf => ({ name: String(pf.name).trim(), requestParams: normalizeRequestParams(pf.requestParams) }));
}

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_PATH)) {
      const raw = fs.readFileSync(SETTINGS_PATH, 'utf-8');
      const saved = JSON.parse(raw);

      // 迁移旧版本: 直接 requestParams 没有 profiles
      let profiles;
      let activeProfileName;
      if (Array.isArray(saved.profiles) && saved.profiles.length && saved.profiles.some(p => p && p.name)) {
        profiles = normalizeProfiles(saved.profiles);
        activeProfileName = saved.activeProfileName || profiles[0].name;
        if (!profiles.find(p => p.name === activeProfileName)) activeProfileName = profiles[0].name;
      } else if (saved.requestParams && typeof saved.requestParams === 'object') {
        profiles = [{ name: '默认万达1529', requestParams: normalizeRequestParams(saved.requestParams) }];
        activeProfileName = '默认万达1529';
      } else {
        profiles = [{ name: '默认万达1529', requestParams: { ...DEFAULT_REQUEST_PARAMS } }];
        activeProfileName = '默认万达1529';
      }

      const movies = (Array.isArray(saved.movies) && saved.movies.length > 0
        ? saved.movies
        : DEFAULT_SETTINGS.movies
      ).filter(m => m && (m.nm || m.id)).map(m => ({
        id: String(m.id || ''),
        nm: String(m.nm || '').trim(),
        dt: String(m.dt || '').trim(),
        tm: String(m.tm || '').trim(),
        mode: m.mode === 'schedule' ? 'schedule' : 'ticket'
      }));

      return {
        profiles,
        activeProfileName,
        checkInterval: typeof saved.checkInterval === 'number' ? saved.checkInterval : DEFAULT_SETTINGS.checkInterval,
        maxPushCount: typeof saved.maxPushCount === 'number' ? saved.maxPushCount : DEFAULT_SETTINGS.maxPushCount,
        webhookUrl: saved.webhookUrl || DEFAULT_SETTINGS.webhookUrl,
        movies
      };
    }
  } catch (e) {
    console.error('加载配置失败，使用默认:', e.message);
  }
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf-8');
  } catch (e) {
    console.error('保存配置失败:', e.message);
  }
}

// 当前激活 profile 的请求参数（所有猫眼 API 调用统一走这个）
function getActiveRequestParams() {
  const p = settings.profiles.find(pf => pf.name === settings.activeProfileName);
  return p ? p.requestParams : settings.profiles[0].requestParams;
}

// ============ 构建请求 URL ============
function buildApiUrl() {
  const p = getActiveRequestParams();
  const params = new URLSearchParams({
    cinemaId: p.cinemaId,
    ci: p.ci,
    userid: p.userid || '',
    channelId: p.channelId,
    yodaReady: p.yodaReady,
    csecplatform: p.csecplatform,
    csecversion: p.csecversion,
    mtgsig: p.mtgsig
  });
  return `https://m.maoyan.com/mtrade/cinema/cinema/shows.json?${params.toString()}`;
}

// ============ 状态存储 ============
let monitorState = {
  lastCheck: null,
  checkCount: 0,
  pushCount: 0,
  movieStatuses: []
};
const pushCounter = new Map();
const pushHistory = [];
const MAX_HISTORY = 50;

// ============ 请求猫眼接口 ============
async function fetchMaoyanData() {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(buildApiUrl(), {
      headers: {
        'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 14_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        'Referer': 'https://m.maoyan.com/'
      },
      signal: controller.signal
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json();
  } finally {
    clearTimeout(timeoutId);
  }
}

// ============ 在 API 中查找目标场次 ============
function matchTargetInApi(apiData, target) {
  const movies = apiData?.data?.movies;
  if (!Array.isArray(movies)) return null;

  let targetMovie = null;
  for (const m of movies) {
    if (!m) continue;
    if (target.nm && m.nm === target.nm) { targetMovie = m; break; }
  }
  if (!targetMovie && target.id) {
    for (const m of movies) {
      if (m && String(m.id) === String(target.id)) { targetMovie = m; break; }
    }
  }
  if (!targetMovie) return null;

  const shows = Array.isArray(targetMovie.shows) ? targetMovie.shows : [];
  for (const show of shows) {
    if (!show) continue;
    const showDt = show.showDate || show.dt;
    if (target.dt && showDt && showDt !== target.dt) continue;
    const plist = Array.isArray(show.plist) ? show.plist : [];
    for (const pl of plist) {
      if (!pl) continue;
      if (target.tm && pl.tm !== target.tm) continue;
      if (target.dt && pl.dt && pl.dt !== target.dt) continue;
      return { pl, movie: targetMovie, showDt };
    }
  }
  return null;
}

// ============ 推送企业微信 ============
async function pushWechat(title, content) {
  const body = {
    msgtype: 'markdown',
    markdown: {
      content: `## ${title}\n${content}\n> 检测时间: ${new Date().toLocaleString('zh-CN')}`
    }
  };
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(settings.webhookUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: controller.signal
    });
    return response.json();
  } finally { clearTimeout(timeoutId); }
}

// ============ 核心检查 ============
async function checkAndPush() {
  monitorState.checkCount++;
  monitorState.lastCheck = new Date().toISOString();

  try {
    const apiData = await fetchMaoyanData();
    const movieStatuses = [];

    for (const target of settings.movies) {
      const mode = target.mode || 'ticket';
      const match = matchTargetInApi(apiData, target);

      const status = {
        config: target, mode, found: !!match,
        ticketStatus: match?.pl?.ticketStatus ?? null,
        actualId: match?.pl?.id || '',
        actualNm: match?.movie?.nm || '',
        dt: match?.pl?.dt || target.dt,
        tm: match?.pl?.tm || target.tm,
        pushedCount: 0, shouldPush: false, pushReason: null
      };

      const counterKey = `${target.nm}-${target.dt}-${target.tm}-${mode}`;
      const pushedCount = pushCounter.get(counterKey) || 0;
      status.pushedCount = pushedCount;

      if (mode === 'schedule') {
        status.shouldPush = !!match;
        status.pushReason = match ? '排片已上线' : '等待排片';
      } else {
        status.shouldPush = !!(match && match.pl.ticketStatus === 0);
        status.pushReason = match
          ? (match.pl.ticketStatus === 0 ? '可购票' : (match.pl.ticketStatus === 1 ? '已售罄' : '状态未知'))
          : '场次未返回';
      }

      if (status.shouldPush && pushedCount < settings.maxPushCount) {
        try {
          const title = mode === 'schedule' ? '🎬 排片已上线提醒' : '🎬 余票可购提醒';
          const statusText = mode === 'schedule' ? '排片已上线，可购票 ✅' : '可购票 ✅';
          const pushResult = await pushWechat(title,
            `- **模式**: ${mode === 'schedule' ? '排片提醒' : '余票提醒'}\n` +
            `- **影片**: ${match?.movie?.nm || target.nm}\n` +
            `- **日期**: ${match?.pl?.dt || target.dt}\n` +
            `- **时间**: ${match?.pl?.tm || target.tm}\n` +
            `- **场次ID**: ${match?.pl?.id || target.id || '-'}\n` +
            `- **状态**: ${statusText}`
          );
          const newCount = pushedCount + 1;
          pushCounter.set(counterKey, newCount);
          monitorState.pushCount++;
          pushHistory.unshift({
            time: new Date().toISOString(), movie: match?.movie?.nm || target.nm, mode,
            dt: match?.pl?.dt || target.dt, tm: match?.pl?.tm || target.tm,
            movieId: match?.pl?.id || target.id || '', pushNo: newCount, reason: status.pushReason, response: pushResult
          });
          if (pushHistory.length > MAX_HISTORY) pushHistory.length = MAX_HISTORY;
        } catch (pushErr) { status.pushError = pushErr.message; }
      }
      movieStatuses.push(status);
    }
    monitorState.movieStatuses = movieStatuses;
    monitorState.error = null;
  } catch (err) {
    monitorState.error = err.message;
  }
}

// ============ 定时任务管理 ============
let timerHandle = null;
function startTimer() {
  stopTimer();
  const intervalMs = Math.max(10, settings.checkInterval) * 1000;
  timerHandle = setInterval(checkAndPush, intervalMs);
  console.log(`定时任务已启动: 每 ${settings.checkInterval} 秒检查一次，当前配置: ${settings.activeProfileName}`);
}
function stopTimer() { if (timerHandle) { clearInterval(timerHandle); timerHandle = null; } }

checkAndPush();
startTimer();

// ============ 路由 ============
app.use(express.static(path.join(__dirname, 'public')));

// 猫眼浏览缓存
let browseCache = { data: null, time: 0 };
const BROWSE_TTL = 30 * 1000;
async function getBrowseData() {
  const now = Date.now();
  if (browseCache.data && (now - browseCache.time) < BROWSE_TTL) return browseCache.data;
  const data = await fetchMaoyanData();
  browseCache = { data, time: now };
  return data;
}

function normalizeMovies(apiData) {
  const rawMovies = apiData?.data?.movies;
  if (!Array.isArray(rawMovies)) return [];
  const result = [];
  for (const m of rawMovies) {
    if (!m) continue;
    const showsByDate = {}; const allTimes = []; let totalPlist = 0;
    const shows = Array.isArray(m.shows) ? m.shows : [];
    for (const show of shows) {
      if (!show) continue;
      const showDt = show.showDate || show.dt || '未知日期';
      const plist = Array.isArray(show.plist) ? show.plist : [];
      for (const pl of plist) {
        if (!pl) continue;
        const dt = pl.dt || showDt;
        if (!showsByDate[dt]) showsByDate[dt] = [];
        showsByDate[dt].push({ id: pl.id, tm: pl.tm, ticketStatus: pl.ticketStatus, hallName: pl.hallName || '', price: pl.price || null });
        if (pl.tm) allTimes.push(pl.tm);
        totalPlist++;
      }
    }
    result.push({
      id: m.id, nm: m.nm || '(未知影片)', score: m.score || '', length: m.length || '',
      movieType: m.movieType || '', cover: m.cover || '', director: m.director || '',
      dayShowCount: m.dayShowCount || 0, totalPlist, showDates: Object.keys(showsByDate), showsByDate, allTimes
    });
  }
  return result;
}

app.get('/api/status', (req, res) => {
  res.json({
    ...monitorState, movies: settings.movies,
    history: pushHistory.slice(0, 10),
    activeProfileName: settings.activeProfileName,
    settings: { checkInterval: settings.checkInterval, maxPushCount: settings.maxPushCount }
  });
});

app.get('/api/check', async (req, res) => {
  await checkAndPush();
  res.json({ ...monitorState, movies: settings.movies, history: pushHistory.slice(0, 10) });
});

// ============ Profiles 管理 ============
app.get('/api/profiles', (req, res) => {
  res.json({
    activeProfileName: settings.activeProfileName,
    profiles: settings.profiles,
    webhookUrl: settings.webhookUrl
  });
});

app.post('/api/profiles', (req, res) => {
  const body = req.body || {};
  const newProfiles = normalizeProfiles(body.profiles);
  if (!newProfiles.length) {
    return res.status(400).json({ ok: false, error: '至少保留一个配置' });
  }
  settings.profiles = newProfiles;
  if (body.activeProfileName && newProfiles.find(p => p.name === body.activeProfileName)) {
    settings.activeProfileName = body.activeProfileName;
  } else if (!newProfiles.find(p => p.name === settings.activeProfileName)) {
    settings.activeProfileName = newProfiles[0].name;
  }
  if (typeof body.webhookUrl === 'string' && body.webhookUrl.trim()) {
    settings.webhookUrl = body.webhookUrl.trim();
  }
  saveSettings();
  res.json({ ok: true, activeProfileName: settings.activeProfileName, profiles: settings.profiles });
});

app.post('/api/profiles/activate', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ ok: false, error: 'name 必填' });
  if (!settings.profiles.find(p => p.name === name)) return res.status(404).json({ ok: false, error: '配置不存在' });
  settings.activeProfileName = name;
  browseCache = { data: null, time: 0 }; // 切配置后清缓存
  saveSettings();
  res.json({ ok: true, activeProfileName: settings.activeProfileName });
});

// ============ 兼容旧 /api/settings（直接保存） ============
app.get('/api/settings', (req, res) => res.json({ ...settings, requestParams: getActiveRequestParams() }));

app.post('/api/settings', (req, res) => {
  const body = req.body || {};
  // 如果带 profiles 就整体保存 profiles
  if (body.profiles && Array.isArray(body.profiles)) {
    const newProfiles = normalizeProfiles(body.profiles);
    if (newProfiles.length) {
      settings.profiles = newProfiles;
      if (body.activeProfileName && newProfiles.find(p => p.name === body.activeProfileName)) {
        settings.activeProfileName = body.activeProfileName;
      } else if (!newProfiles.find(p => p.name === settings.activeProfileName)) {
        settings.activeProfileName = newProfiles[0].name;
      }
    }
  }
  // 否则旧用法：直接改当前 active profile 的 requestParams
  if (body.requestParams && typeof body.requestParams === 'object') {
    const active = settings.profiles.find(p => p.name === settings.activeProfileName);
    if (active) {
      active.requestParams = normalizeRequestParams({ ...active.requestParams, ...body.requestParams });
    }
  }
  if (typeof body.maxPushCount === 'number' && body.maxPushCount >= 1) settings.maxPushCount = Math.floor(body.maxPushCount);
  if (typeof body.checkInterval === 'number' && body.checkInterval >= 10) {
    settings.checkInterval = Math.floor(body.checkInterval);
    startTimer();
  }
  if (typeof body.webhookUrl === 'string' && body.webhookUrl.trim()) settings.webhookUrl = body.webhookUrl.trim();
  if (Array.isArray(body.movies)) {
    settings.movies = body.movies.filter(m => m && typeof m === 'object').map(m => ({
      id: String(m.id || ''), nm: String(m.nm || '').trim(),
      dt: String(m.dt || '').trim(), tm: String(m.tm || '').trim(),
      mode: m.mode === 'schedule' ? 'schedule' : 'ticket'
    })).filter(m => m.nm || m.id);
    pushCounter.clear();
  }
  saveSettings();
  res.json({ ok: true, activeProfileName: settings.activeProfileName });
});

app.post('/api/settings/reset', (req, res) => {
  settings = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  pushCounter.clear(); pushHistory.length = 0;
  monitorState.pushCount = 0; browseCache = { data: null, time: 0 };
  saveSettings(); startTimer();
  res.json({ ok: true });
});

app.post('/api/settings/reset-counter', (req, res) => {
  pushCounter.clear(); monitorState.pushCount = 0;
  res.json({ ok: true });
});

// ============ 影院排片浏览 ============
app.get('/api/movies', async (req, res) => {
  try {
    const apiData = await getBrowseData();
    const rawCinema = apiData?.data?.cinema;
    res.json({
      ok: true, activeProfileName: settings.activeProfileName,
      cinema: { nm: rawCinema?.nm || '', id: rawCinema?.id || getActiveRequestParams().cinemaId },
      generatedAt: new Date().toISOString(), movies: normalizeMovies(apiData)
    });
  } catch (err) {
    res.status(502).json({ ok: false, error: err.message });
  }
});

app.post('/api/movies/add', (req, res) => {
  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items : [];
  let added = 0, skipped = 0;
  for (const item of items) {
    const nm = String(item.nm || '').trim();
    const dt = String(item.dt || '').trim();
    const tm = String(item.tm || '').trim();
    const id = String(item.id || '').trim();
    const mode = item.mode === 'schedule' ? 'schedule' : 'ticket';
    if (!nm || !dt || !tm) { skipped++; continue; }
    const exists = settings.movies.some(m => m.nm === nm && m.dt === dt && m.tm === tm && m.mode === mode);
    if (exists) { skipped++; continue; }
    settings.movies.push({ id, nm, dt, tm, mode });
    added++;
  }
  if (added > 0) saveSettings();
  res.json({ ok: true, added, skipped, total: settings.movies.length });
});

app.post('/api/movies/remove', (req, res) => {
  const body = req.body || {};
  const idx = typeof body.index === 'number' ? body.index : -1;
  if (idx >= 0 && idx < settings.movies.length) {
    settings.movies.splice(idx, 1); saveSettings();
    res.json({ ok: true, total: settings.movies.length });
  } else res.status(400).json({ ok: false, error: 'index 无效' });
});

app.get('/health', (req, res) => res.json({
  ok: true,
  activeProfileName: settings.activeProfileName,
  storageBackend: STORAGE_BACKEND,
  storagePath: SETTINGS_PATH,
  uptime: process.uptime()
}));

app.listen(PORT, '0.0.0.0', () => console.log(`服务启动成功，端口: ${PORT}，当前配置: ${settings.activeProfileName}`));
