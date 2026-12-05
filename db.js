/**
 * 持久化存储模块 —— 双后端自动切换
 *
 * 优先级：Redis > sql.js（本地文件）
 *
 * 配置 Redis（任一方式）:
 *   - REDIS_URL=redis://:password@host:port/db  (完整 URL)
 *   - REDIS_HOST=xxx  REDIS_PORT=6379  REDIS_PASSWORD=xxx  REDIS_DB=0
 *   - REDIS_PREFIX=maoyan  (可选 key 前缀)
 *
 * 如果未配置 Redis 或连接失败，自动降级到 sql.js (本地 SQLite 文件)。
 * 启动时若 Redis 为空，会尝试从本地 sql.js 文件自动迁移。
 */

// ===================== 依赖 =====================
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createClient } = require('redis');
const initSqlJs = require('sql.js');

// ===================== 状态 =====================
let backendType = 'redis';  // 'redis' | 'sqlite'
let redisClient = null;
let SQL = null;
let sqliteDb = null;
let DB_PATH = '';
let STORAGE_BACKEND = '';

const KEY_PREFIX = (process.env.REDIS_PREFIX || 'maoyan').replace(/:$/, '');
const K_CONFIG   = `${KEY_PREFIX}:config`;
const K_HISTORY  = `${KEY_PREFIX}:push_history`;

// ===================== sql.js 工具 =====================
function probeWritableDir(dir) {
  try {
    if (!dir) return false;
    fs.mkdirSync(dir, { recursive: true });
    const probeFile = path.join(dir, '.write_test_' + Date.now() + '.tmp');
    fs.writeFileSync(probeFile, 'ok', 'utf-8');
    fs.unlinkSync(probeFile);
    return true;
  } catch { return false; }
}

function determineSqlitePath() {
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
    if (probeWritableDir(c.dir)) {
      STORAGE_BACKEND = c.label;
      return path.join(c.dir, 'maoyan.db');
    }
  }
  STORAGE_BACKEND = 'tmp-final-fallback';
  return path.join(os.tmpdir(), 'maoyan.db');
}

function sqlitePersist() {
  try {
    const data = sqliteDb.export();
    fs.writeFileSync(DB_PATH, Buffer.from(data));
  } catch (e) { console.error('sql.js persist 失败:', e.message); }
}

function sqliteInitSql() {
  return `
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY, value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS push_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      time TEXT NOT NULL, movie TEXT, mode TEXT, dt TEXT, tm TEXT,
      movie_id TEXT, push_no INTEGER, reason TEXT, response TEXT
    );
  `;
}

async function sqliteInit() {
  SQL = await initSqlJs();
  DB_PATH = determineSqlitePath();
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

  if (fs.existsSync(DB_PATH)) {
    const buf = fs.readFileSync(DB_PATH);
    sqliteDb = new SQL.Database(buf);
  } else {
    sqliteDb = new SQL.Database();
  }
  sqliteDb.exec(sqliteInitSql());
  sqlitePersist();
}

// ===================== Redis 客户端创建 =====================
function createRedisClient() {
  const url = process.env.REDIS_URL;
  const opts = url
    ? { url }
    : {
        socket: {
          host: process.env.REDIS_HOST,
          port: parseInt(process.env.REDIS_PORT, 10) || 6379,
        },
        password: process.env.REDIS_PASSWORD || undefined,
        database: parseInt(process.env.REDIS_DB, 10) || 0,
      };

  return createClient({
    ...opts,
    socket: {
      ...(opts.socket || {}),
      reconnectStrategy: (retries) => Math.min(retries * 200, 3000),
    },
  });
}

// ===================== 后端选择 =====================
async function tryRedis() {
  const configured = !!(process.env.REDIS_URL || process.env.REDIS_HOST);
  if (!configured) return null;

  try {
    redisClient = createRedisClient();
    redisClient.on('error', (err) => console.warn('[redis] error:', err.message));
    await redisClient.connect();
    await redisClient.ping();
    return true;
  } catch (e) {
    console.warn('⚠️ Redis 连接失败，降级到 sql.js: ' + e.message);
    if (redisClient) {
      try { await redisClient.quit(); } catch {}
      redisClient = null;
    }
    return null;
  }
}

// 若 Redis 为空，尝试从本地 sql.js 文件迁移
async function tryMigrateToRedis() {
  // 找 sql.js 路径候选
  const candidates = [
    path.join(process.env.MAOYAN_DATA_DIR || '', 'maoyan.db'),
    path.join(process.cwd(), 'maoyan-data', 'maoyan.db'),
    path.join(os.homedir(), '.maoyan', 'maoyan.db'),
    path.join(process.env.TMPDIR || os.tmpdir(), 'maoyan-persistent', 'maoyan.db'),
    path.join(process.env.TMPDIR || os.tmpdir(), 'maoyan.db'),
  ];

  for (const p of candidates) {
    if (p && fs.existsSync(p) && fs.statSync(p).size > 0) {
      try {
        const SQLMod = await initSqlJs();
        const buf = fs.readFileSync(p);
        const tmpDb = new SQLMod.Database(buf);

        // 读 config
        const cfgRow = tmpDb.exec("SELECT value FROM kv WHERE key = 'config'");
        if (cfgRow.length && cfgRow[0].values.length) {
          await redisClient.set(K_CONFIG, cfgRow[0].values[0][0]);
          console.log('📦 已从 sql.js 迁移 config → Redis');
        }

        // 读 push_history
        const histRows = tmpDb.exec("SELECT time, movie, mode, dt, tm, movie_id, push_no, reason, response FROM push_history ORDER BY time DESC LIMIT 50");
        if (histRows.length && histRows[0].values.length) {
          const items = histRows[0].values.map((row) => JSON.stringify({
            time: row[0], movie: row[1], mode: row[2], dt: row[3], tm: row[4],
            movieId: row[5], pushNo: row[6], reason: row[7], response: row[8] ? JSON.parse(row[8]) : null
          }));
          if (items.length) {
            await redisClient.lPush(K_HISTORY, items);
            console.log('📦 已从 sql.js 迁移 ' + items.length + ' 条 push_history → Redis');
          }
        }
        tmpDb.close();
        return true;
      } catch (e) {
        console.warn('⚠️ 迁移 sql.js → Redis 失败: ' + e.message);
      }
    }
  }
  return false;
}

// ===================== 初始化入口 =====================
async function init() {
  const redisOk = await tryRedis();

  if (redisOk) {
    backendType = 'redis';
    STORAGE_BACKEND = 'redis';
    const hasConfig = await redisClient.exists(K_CONFIG);
    if (!hasConfig) await tryMigrateToRedis();
    console.log('💾 存储后端: Redis (keys: ' + K_CONFIG + ', ' + K_HISTORY + ')');
  } else {
    backendType = 'sqlite';
    await sqliteInit();
    console.log('💾 存储后端: sql.js → ' + DB_PATH + ' (backend=' + STORAGE_BACKEND + ')');
  }
}

// ===================== 公共 API (全部 async) =====================

async function getConfig() {
  try {
    if (backendType === 'redis') {
      const raw = await redisClient.get(K_CONFIG);
      return raw ? JSON.parse(raw) : null;
    }
    // sql.js
    const stmt = sqliteDb.prepare("SELECT value FROM kv WHERE key = 'config'");
    stmt.step();
    const row = stmt.getAsObject();
    stmt.free();
    return row.value ? JSON.parse(row.value) : null;
  } catch (e) {
    console.error('读取配置失败:', e.message);
    return null;
  }
}

async function setConfig(obj) {
  try {
    const json = JSON.stringify(obj);
    if (backendType === 'redis') {
      await redisClient.set(K_CONFIG, json);
    } else {
      sqliteDb.run(
        "INSERT INTO kv (key, value, updated_at) VALUES ('config', ?, datetime('now')) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        [json]
      );
      sqlitePersist();
    }
    return true;
  } catch (e) {
    console.error('保存配置失败:', e.message);
    return false;
  }
}

async function insertPushHistory(records, MAX = 50) {
  try {
    if (backendType === 'redis') {
      for (const r of records) {
        const item = JSON.stringify({
          time: r.time, movie: r.movie, mode: r.mode, dt: r.dt, tm: r.tm,
          movieId: r.movieId || '', pushNo: r.pushNo || 0, reason: r.reason || '',
          response: r.response || null
        });
        await redisClient.lPush(K_HISTORY, item);
      }
      if (MAX > 0) await redisClient.lTrim(K_HISTORY, 0, MAX - 1);
    } else {
      const tx = sqliteDb.transaction((items) => {
        for (const r of items) {
          sqliteDb.run(
            "INSERT INTO push_history (time, movie, mode, dt, tm, movie_id, push_no, reason, response) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            [r.time, r.movie, r.mode, r.dt, r.tm, r.movieId || '', r.pushNo || 0, r.reason || '',
             r.response ? JSON.stringify(r.response) : null]
          );
        }
        if (MAX > 0) {
          sqliteDb.run("DELETE FROM push_history WHERE id NOT IN (SELECT id FROM push_history ORDER BY time DESC LIMIT ?)", [MAX]);
        }
      });
      tx(records);
      sqlitePersist();
    }
  } catch (e) {
    console.error('写入推送历史失败:', e.message);
  }
}

async function getPushHistory(limit = 10) {
  try {
    if (backendType === 'redis') {
      const raw = await redisClient.lRange(K_HISTORY, 0, limit - 1);
      return raw.map((s) => {
        try { return JSON.parse(s); } catch { return null; }
      }).filter(Boolean);
    }
    // sql.js
    const stmt = sqliteDb.prepare('SELECT time, movie, mode, dt, tm, movie_id, push_no, reason, response FROM push_history ORDER BY time DESC LIMIT ?');
    stmt.bind([limit]);
    const results = [];
    while (stmt.step()) {
      const row = stmt.getAsObject();
      if (row.response) {
        try { row.response = JSON.parse(row.response); } catch {}
      }
      results.push(row);
    }
    stmt.free();
    return results;
  } catch (e) {
    console.error('读取推送历史失败:', e.message);
    return [];
  }
}

async function clearPushHistory() {
  try {
    if (backendType === 'redis') {
      await redisClient.del(K_HISTORY);
    } else {
      sqliteDb.run('DELETE FROM push_history');
      sqlitePersist();
    }
  } catch (e) {
    console.error('清空推送历史失败:', e.message);
  }
}

function getStorageInfo() {
  if (backendType === 'redis') {
    return { backend: 'redis', path: 'redis://' + (process.env.REDIS_HOST || process.env.REDIS_URL || 'configured'), keys: [K_CONFIG, K_HISTORY] };
  }
  return { backend: 'sql.js', path: DB_PATH };
}

module.exports = {
  init,
  getConfig,
  setConfig,
  insertPushHistory,
  getPushHistory,
  clearPushHistory,
  getStorageInfo,
};
