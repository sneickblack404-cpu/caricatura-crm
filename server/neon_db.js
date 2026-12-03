import pg from 'pg';

const NEON_URL = process.env.DATABASE_URL || 'postgresql://neondb_owner:npg_8AlNmJZMk1EQ@ep-raspy-sunset-b4y0ftbc-pooler.c-6.us-east-2.aws.neon.tech/neondb?sslmode=require';

let pool = null;
let lastKnownNeonSalesCount = 0;
let lastSnapshotDate = '';

export function getNeonPool() {
  if (!pool && NEON_URL) {
    pool = new pg.Pool({
      connectionString: NEON_URL,
      ssl: { rejectUnauthorized: false },
      max: 10,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 15000
    });
    pool.on('error', (err) => {
      console.error('[Neon PostgreSQL] Erro no Pool:', err.message);
    });
  }
  return pool;
}

function getBrazilDateStr(d = new Date()) {
  return new Intl.DateTimeFormat('fr-CA', { timeZone: 'America/Sao_Paulo' }).format(d);
}

export function setLastKnownNeonSalesCount(count) {
  if (typeof count === 'number' && count >= 0) {
    lastKnownNeonSalesCount = count;
  }
}

export async function initNeonDb() {
  const p = getNeonPool();
  if (!p) return false;
  const client = await p.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS crm_app_data (
        key VARCHAR(50) PRIMARY KEY,
        data JSONB NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    console.log('[Neon PostgreSQL] Conectado e tabelas verificadas com sucesso!');
    return true;
  } finally {
    client.release();
  }
}

export async function loadNeonDb() {
  const p = getNeonPool();
  if (!p) return null;
  const res = await p.query("SELECT data FROM crm_app_data WHERE key = 'main' LIMIT 1;");
  if (res.rows.length > 0 && res.rows[0].data) {
    const loaded = res.rows[0].data;
    lastKnownNeonSalesCount = Array.isArray(loaded.sales) ? loaded.sales.length : 0;
    console.log(`[Neon PostgreSQL] Dados carregados do Neon (${lastKnownNeonSalesCount} vendas).`);
    return loaded;
  }
  return null;
}

export async function saveNeonDailySnapshot(data) {
  const p = getNeonPool();
  if (!p || !data) return;

  const todayStr = getBrazilDateStr();
  if (lastSnapshotDate === todayStr) return;

  const snapshotKey = `backup_${todayStr}`;
  try {
    const jsonStr = JSON.stringify(data);
    await p.query(`
      INSERT INTO crm_app_data (key, data, updated_at)
      VALUES ($1, $2, NOW())
      ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW();
    `, [snapshotKey, jsonStr]);

    // Mantém somente os últimos 30 snapshots diários para economizar espaço
    await p.query(`
      DELETE FROM crm_app_data
      WHERE key LIKE 'backup_%'
        AND key NOT IN (
          SELECT key FROM crm_app_data
          WHERE key LIKE 'backup_%'
          ORDER BY key DESC
          LIMIT 30
        );
    `);
    lastSnapshotDate = todayStr;
    console.log(`[Neon Backup] Snapshot diário salvo: ${snapshotKey} (${data.sales?.length || 0} vendas).`);
  } catch (err) {
    console.error('[Neon Backup] Erro ao salvar snapshot diário:', err.message);
  }
}

let isSaving = false;
let pendingSavePayload = null;

export async function saveNeonDb(data, options = {}) {
  const p = getNeonPool();
  if (!p || !data) return;

  const incomingCount = Array.isArray(data.sales) ? data.sales.length : 0;

  // Trava anti-apagão: nunca sobrescreve o Neon com uma queda brusca de vendas sem autorização explícita
  if (!options.allowShrink && lastKnownNeonSalesCount > 0 && incomingCount < lastKnownNeonSalesCount - 5) {
    console.error(
      `[Neon Guard] BLOQUEADO! Tentativa de salvar ${incomingCount} vendas quando o Neon possui ${lastKnownNeonSalesCount} vendas.`
    );
    return;
  }

  if (isSaving) {
    pendingSavePayload = { data, options };
    return;
  }

  isSaving = true;
  try {
    const jsonStr = JSON.stringify(data);
    await p.query(`
      INSERT INTO crm_app_data (key, data, updated_at)
      VALUES ('main', $1, NOW())
      ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW();
    `, [jsonStr]);
    lastKnownNeonSalesCount = incomingCount;

    // Garante snapshot diário atualizado dentro do próprio Neon
    saveNeonDailySnapshot(data).catch(() => {});
  } catch (err) {
    console.error('[Neon PostgreSQL] Erro ao salvar estado:', err.message);
  } finally {
    isSaving = false;
    if (pendingSavePayload) {
      const next = pendingSavePayload;
      pendingSavePayload = null;
      saveNeonDb(next.data, next.options);
    }
  }
}
