import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { saveNeonDb, loadNeonDb, initNeonDb, saveNeonDailySnapshot } from './neon_db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'crm_data.json');
const IS_VERCEL = Boolean(process.env.VERCEL);

if (!IS_VERCEL && !fs.existsSync(DATA_DIR)) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (err) {
    console.warn('[DB] Aviso ao criar pasta data local:', err.message);
  }
}

export const DEFAULT_DATA = {
  settings: {
    businessName: 'X1 CRM Caricaturas',
    defaultCommissionRate: 20, // 20% para todos
    gatewayFees: {
      pix: 0.99,
      cartao_vista: 3.49,
      cartao_parcelado: 6.99,
      boleto: 2.50
    },
    defaultArtCost: 20,
    facebookAds: {
      connected: false,
      accountId: '',
      accessToken: '',
      dailySpendManual: 50.00, // Gasto padrão diário se não usar API
      mode: 'manual' // 'manual' ou 'api'
    }
  },
  adSpends: [
    // Histórico de gastos diários de tráfego pago
  ],
  whatsapps: [
    {
      id: 'wpp-1',
      name: '+55 27 99245-6099',
      number: '5527992456099',
      color: '#10B981',
      description: 'Linha WhatsApp +55 27 99245-6099',
      active: true,
      createdAt: new Date().toISOString()
    },
    {
      id: 'wpp-2',
      name: '+55 27 99256-4791',
      number: '5527992564791',
      color: '#3B82F6',
      description: 'Linha WhatsApp +55 27 99256-4791',
      active: true,
      createdAt: new Date().toISOString()
    },
    {
      id: 'wpp-3',
      name: 'Tráfego Direto',
      number: '',
      color: '#F59E0B',
      description: 'Venda de Tráfego Direto (Sem WhatsApp)',
      active: true,
      createdAt: new Date().toISOString()
    }
  ],
  users: [
    {
      id: 'user-gustavo',
      username: 'gustavo',
      password: '33734023',
      name: 'Gustavo Henrick',
      title: 'CEO',
      role: 'admin',
      avatar: 'G',
      color: '#f5b800',
      themeColor: 'amarelo',
      commissionRate: 20,
      dailyGoal: 160.00, // Meta diária de R$ 160,00!
      monthlyGoal: 4800.00,
      active: true
    },
    {
      id: 'user-luis',
      username: 'luis',
      password: '20272028',
      name: 'Luis Henrique',
      title: 'Atendente',
      role: 'attendant',
      avatar: 'L',
      color: '#10B981',
      themeColor: 'verde',
      phone: '',
      commissionRate: 20,
      dailyGoal: 160.00, // Meta diária de R$ 160,00!
      monthlyGoal: 4800.00,
      sessionVersion: 2,
      active: true
    },
    {
      id: 'user-david',
      username: 'david',
      password: '12131415',
      name: 'David Marques',
      title: 'Atendente',
      role: 'attendant',
      avatar: 'D',
      color: '#3B82F6',
      themeColor: 'azul',
      phone: '',
      commissionRate: 20,
      dailyGoal: 160.00, // Meta diária de R$ 160,00!
      monthlyGoal: 4800.00,
      sessionVersion: 2,
      active: true
    },
    {
      id: 'user-guilherme',
      username: 'guilherme',
      password: '01020304',
      name: 'Guilherme Teixeira',
      title: 'Atendente',
      role: 'attendant',
      avatar: 'G',
      color: '#EC4899',
      themeColor: 'rosa',
      phone: '',
      commissionRate: 20,
      dailyGoal: 160.00, // Meta diária de R$ 160,00!
      monthlyGoal: 15000.00,
      sessionVersion: 2,
      active: true
    },
    {
      id: 'user-pedro',
      username: 'pedro',
      password: '1234pedro',
      name: 'Pedro Oliveira',
      title: 'Atendente',
      role: 'attendant',
      avatar: 'P',
      color: '#8B5CF6',
      themeColor: 'azul',
      phone: '',
      commissionRate: 20,
      dailyGoal: 160.00,
      monthlyGoal: 15000.00,
      sessionVersion: 2,
      active: true
    },
    {
      id: 'user-waslan',
      username: 'waslan',
      password: 'noah1234',
      name: 'Waslan Noah',
      title: 'Atendente',
      role: 'attendant',
      avatar: 'W',
      color: '#14B8A6',
      themeColor: 'verde',
      phone: '',
      commissionRate: 20,
      dailyGoal: 160.00,
      monthlyGoal: 15000.00,
      sessionVersion: 2,
      active: true
    }
  ],
  sales: [],
  followUps: []
};

let cachedDb = null;

// Carregar ou inicializar banco (com cache em memória RAM para respostas instantâneas)
export function getDb() {
  if (cachedDb) {
    return cachedDb;
  }
  try {
    if (!fs.existsSync(DB_FILE)) {
      fs.writeFileSync(DB_FILE, JSON.stringify(DEFAULT_DATA, null, 2), 'utf-8');
      cachedDb = JSON.parse(JSON.stringify(DEFAULT_DATA));
      return cachedDb;
    }
    const content = fs.readFileSync(DB_FILE, 'utf-8');
    const parsed = JSON.parse(content);
    // Garantir que campos novos existam
    if (!parsed.adSpends) parsed.adSpends = [];
    if (!parsed.settings) parsed.settings = JSON.parse(JSON.stringify(DEFAULT_DATA.settings));
    if (!parsed.settings.facebookAds) {
      parsed.settings.facebookAds = JSON.parse(JSON.stringify(DEFAULT_DATA.settings.facebookAds));
    }
    cachedDb = parsed;
    return cachedDb;
  } catch (err) {
    console.error('Erro ao ler DB:', err);
    return DEFAULT_DATA;
  }
}

let cloudReady = false;
let neonSynced = false;
let lastNeonLoadAt = 0;
let initPromise = null;
let pendingSaveCount = 0;
let pendingNeonSave = Promise.resolve();

export function isCloudReady() {
  return cloudReady;
}

export function hasPendingSave() {
  return pendingSaveCount > 0;
}

export async function flushPendingSave() {
  await pendingNeonSave;
}

function writeLocalDbAtomic(data) {
  cachedDb = data;
  if (IS_VERCEL) return;
  try {
    const tempFile = `${DB_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf-8');
    fs.renameSync(tempFile, DB_FILE);
  } catch (err) {
    console.warn('[DB] Aviso ao gravar arquivo local:', err.message);
  }
}

// Salvar dados atomicamente
export function saveDb(data, options = {}) {
  try {
    writeLocalDbAtomic(data);
    // Só persiste na nuvem se a inicialização do Neon já foi concluída com sucesso!
    // Isso impede que um restart sobrescreva o Neon com o arquivo local antigo.
    if (cloudReady && neonSynced) {
      pendingSaveCount += 1;
      const savePromise = Promise.resolve(saveNeonDb(data, options))
        .catch((err) => {
          console.error('[DB] Erro ao persistir no Neon:', err?.message || err);
        })
        .finally(() => {
          pendingSaveCount = Math.max(0, pendingSaveCount - 1);
        });
      pendingNeonSave = savePromise;
      lastNeonLoadAt = Date.now();
      if (!IS_VERCEL) {
        queueCloudSync(data); // Mantém backup secundário no GitHub (se token configurado)
      }
    } else {
      console.warn('[DB Guard] Gravação na nuvem ignorada: Neon ainda não foi sincronizado no boot.');
    }
    return true;
  } catch (err) {
    console.error('Erro ao salvar DB:', err);
    return false;
  }
}

export function generateId(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).substring(2, 7)}`;
}

// ==========================================
// Cloud Backup & Auto-Sync (GitHub Storage)
// ==========================================
const GITHUB_REPO = 'sneickblack404-cpu/caricatura-crm';
const GITHUB_BRANCH = 'crm-data';
const GITHUB_TOKEN = process.env.GITHUB_TOKEN || '';

let syncTimeout = null;

export async function pushToGitHubCloud(data) {
  if (!GITHUB_TOKEN) return;
  try {
    const contentStr = JSON.stringify(data, null, 2);
    const b64 = Buffer.from(contentStr).toString('base64');
    
    // Obter o SHA atual do arquivo no branch crm-data
    const getRes = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/server/data/crm_data.json?ref=${GITHUB_BRANCH}`, {
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'User-Agent': 'Caricatura-CRM'
      }
    });
    
    let sha = '';
    if (getRes.ok) {
      const fileData = await getRes.json();
      sha = fileData.sha;
    }
    
    const putRes = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/contents/server/data/crm_data.json`, {
      method: 'PUT',
      headers: {
        'Authorization': `token ${GITHUB_TOKEN}`,
        'User-Agent': 'Caricatura-CRM',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        message: `Auto-backup CRM data: ${data.sales?.length || 0} sales`,
        content: b64,
        sha: sha || undefined,
        branch: GITHUB_BRANCH
      })
    });
    
    if (putRes.ok) {
      console.log(`[Cloud Backup] Sincronizado com sucesso na nuvem (${data.sales?.length || 0} vendas)`);
    } else {
      const errTxt = await putRes.text();
      console.error('[Cloud Backup] Erro ao sincronizar:', errTxt);
    }
  } catch (err) {
    console.error('[Cloud Backup] Falha de conexão:', err.message);
  }
}

export function queueCloudSync(data) {
  if (!GITHUB_TOKEN) return;
  if (syncTimeout) clearTimeout(syncTimeout);
  syncTimeout = setTimeout(() => {
    pushToGitHubCloud(data);
  }, 4000);
}

function ensureTeamUsers(db) {
  if (!Array.isArray(db.users)) db.users = [];
  let changed = false;

  // Renomeia apenas o nome de exibição do Guilherme para "Guilherme Teixeira"
  const guilherme = db.users.find(u => u.id === 'user-guilherme' || u.username === 'guilherme');
  if (guilherme && guilherme.name === 'Guilherme') {
    guilherme.name = 'Guilherme Teixeira';
    changed = true;
  }

  // Garante o novo atendente Pedro Oliveira sem alterar vendas ou histórico
  if (!db.users.some(u => u.id === 'user-pedro' || u.username === 'pedro')) {
    db.users.push({
      id: 'user-pedro',
      username: 'pedro',
      password: '1234pedro',
      name: 'Pedro Oliveira',
      title: 'Atendente',
      role: 'attendant',
      avatar: 'P',
      color: '#8B5CF6',
      themeColor: 'azul',
      phone: '',
      commissionRate: 20,
      dailyGoal: 160.00,
      monthlyGoal: 15000.00,
      sessionVersion: 2,
      active: true
    });
    changed = true;
  }

  // Garante o novo atendente Waslan Noah sem alterar vendas ou histórico
  if (!db.users.some(u => u.id === 'user-waslan' || u.username === 'waslan')) {
    db.users.push({
      id: 'user-waslan',
      username: 'waslan',
      password: 'noah1234',
      name: 'Waslan Noah',
      title: 'Atendente',
      role: 'attendant',
      avatar: 'W',
      color: '#14B8A6',
      themeColor: 'verde',
      phone: '',
      commissionRate: 20,
      dailyGoal: 160.00,
      monthlyGoal: 15000.00,
      sessionVersion: 2,
      active: true
    });
    changed = true;
  }

  return changed;
}

function normalizeLoadedDb(neonDb) {
  if (!Array.isArray(neonDb.sales)) neonDb.sales = [];
  if (!Array.isArray(neonDb.adSpends)) neonDb.adSpends = [];
  if (!Array.isArray(neonDb.expenses)) neonDb.expenses = [];
  if (!Array.isArray(neonDb.followUps)) neonDb.followUps = [];
  if (!neonDb.settings) neonDb.settings = JSON.parse(JSON.stringify(DEFAULT_DATA.settings));
  if (!neonDb.settings.facebookAds) neonDb.settings.facebookAds = JSON.parse(JSON.stringify(DEFAULT_DATA.settings.facebookAds));
  const usersChanged = ensureTeamUsers(neonDb);
  neonDb.sales.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  return usersChanged;
}

export async function ensureFreshCloudDb(forceReload = false) {
  if (!neonSynced) {
    if (!initPromise) {
      initPromise = initCloudDb().finally(() => {
        initPromise = null;
      });
    }
    await initPromise;
    if (!neonSynced && IS_VERCEL) {
      throw new Error('Falha ao sincronizar com o banco Neon.');
    }
    return;
  }

  if (!IS_VERCEL) return;

  // Em ambiente serverless (Vercel), recarrega do Neon em toda mutação (POST/PUT/DELETE)
  // ou quando o cache em RAM tem mais de 1.5s, evitando dados desatualizados entre instâncias.
  if (forceReload || Date.now() - lastNeonLoadAt > 1500) {
    if (pendingSaveCount > 0) {
      await flushPendingSave();
    }
    const neonDb = await loadNeonDb();
    if (neonDb && typeof neonDb === 'object') {
      normalizeLoadedDb(neonDb);
      cachedDb = neonDb;
      lastNeonLoadAt = Date.now();
    }
  }
}

export async function initCloudDb() {
  // 1. Inicializar e restaurar 100% do estado a partir do Neon PostgreSQL (Fonte Única da Verdade)
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await initNeonDb();
      const neonDb = await loadNeonDb();
      if (neonDb && typeof neonDb === 'object') {
        const usersChanged = normalizeLoadedDb(neonDb);
        writeLocalDbAtomic(neonDb);
        neonSynced = true;
        cloudReady = true;
        lastNeonLoadAt = Date.now();
        console.log(`[Neon PostgreSQL] Estado restaurado como fonte principal (${neonDb.sales.length} vendas)!`);

        if (usersChanged) {
          await saveNeonDb(neonDb);
          console.log('[Neon PostgreSQL] Novos atendentes sincronizados sem alterar histórico de vendas.');
        }

        // Salva snapshot diário de segurança dentro do próprio Neon
        saveNeonDailySnapshot(neonDb).catch(() => {});
        break;
      } else if (!IS_VERCEL) {
        // Banco Neon existe mas ainda não tinha registro 'main' (primeira execução)
        const localDb = getDb();
        neonSynced = true;
        cloudReady = true;
        lastNeonLoadAt = Date.now();
        await saveNeonDb(localDb, { allowShrink: true });
        console.log(`[Neon PostgreSQL] Inicializado com dados locais (${localDb.sales?.length || 0} vendas).`);
        break;
      } else {
        throw new Error('Registro principal (main) não encontrado no Neon PostgreSQL.');
      }
    } catch (err) {
      console.error(`[Neon PostgreSQL] Tentativa ${attempt}/${maxAttempts} falhou:`, err.message);
      if (attempt < maxAttempts) {
        await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
      } else {
        // NÃO marca neonSynced = true para impedir sobrescrita acidental do Neon com dados velhos!
        cloudReady = true;
        console.error('[Neon PostgreSQL] Falha ao conectar no boot. Gravação no Neon permanecerá bloqueada até reconectar.');
      }
    }
  }
}
