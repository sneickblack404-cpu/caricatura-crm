import express from 'express';
import cors from 'cors';
import compression from 'compression';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getDb, saveDb, generateId, initCloudDb, ensureFreshCloudDb, flushPendingSave, hasPendingSave } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3001;

// O CORS CORRIGIDO ESTÁ AQUI:
app.use(cors({
  origin: '*', 
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type', 
    'Authorization', 
    'ngrok-skip-browser-warning', 
    'bypass-tunnel-reminder', 
    'Bypass-Tunnel-Reminder'
  ]
}));

app.use(compression());
app.use(express.json());

// Em modo serverless (Vercel), garante sincronização com o Neon antes da rota
// e aguarda a conclusão de qualquer gravação no Neon antes de encerrar a resposta.
if (process.env.VERCEL) {
  app.use('/api', async (req, res, next) => {
    if (req.path === '/health') return next();
    try {
      const isMutation = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
      await ensureFreshCloudDb(isMutation);
    } catch (err) {
      console.error('[Vercel DB Sync] Erro ao conectar no Neon:', err.message);
      return res.status(503).json({ error: 'Erro temporário ao conectar ao banco de dados. Tente novamente.' });
    }

    const origJson = res.json.bind(res);
    const origSend = res.send.bind(res);
    let flushed = false;
    const wrapSend = (fn) => (body) => {
      if (flushed || !hasPendingSave()) return fn(body);
      flushed = true;
      flushPendingSave()
        .catch((err) => console.error('[Vercel DB Flush] Erro:', err?.message || err))
        .finally(() => fn(body));
      return res;
    };
    res.json = wrapSend(origJson);
    res.send = wrapSend(origSend);
    next();
  });
}

// Servir frontend compilado se existir (no Render/local; na Vercel o CDN serve client/dist)
const clientDistPath = path.join(__dirname, '../client/dist');
if (!process.env.VERCEL) {
  app.use(express.static(clientDistPath));
}

// Helper de fuso horário de Brasília (UTC-3)
function getBrazilDateStr(d = new Date()) {
  // Se já for uma data pura 'YYYY-MM-DD' (ex: expenses.date, adSpends.date),
  // retorna direto para não virar dia anterior ao converter 00:00 UTC para UTC-3!
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.trim())) {
    return d.trim();
  }
  const dateObj = typeof d === 'string' || typeof d === 'number' ? new Date(d) : d;
  if (isNaN(dateObj.getTime())) return '';
  return new Intl.DateTimeFormat('fr-CA', { timeZone: 'America/Sao_Paulo' }).format(dateObj);
}

// Helper para filtrar por período de datas respeitando o fuso horário de Brasília
function filterByPeriod(items, period, startDateStr, endDateStr, dateField = 'createdAt') {
  const todayStr = getBrazilDateStr(new Date());
  const yesterdayDate = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const yesterdayStr = getBrazilDateStr(yesterdayDate);
  
  return items.filter(item => {
    const rawDate = item[dateField] || item.date || item.createdAt;
    if (!rawDate) return false;
    const itemBrazilDateStr = getBrazilDateStr(rawDate);
    const itemTime = typeof rawDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())
      ? new Date(`${rawDate.trim()}T12:00:00-03:00`).getTime()
      : new Date(rawDate).getTime();
    
    switch (period) {
      case 'hoje': {
        return itemBrazilDateStr === todayStr;
      }
      case 'ontem': {
        return itemBrazilDateStr === yesterdayStr;
      }
      case '7d': {
        const start = Date.now() - 7 * 24 * 60 * 60 * 1000;
        return itemTime >= start;
      }
      case '15d': {
        const start = Date.now() - 15 * 24 * 60 * 60 * 1000;
        return itemTime >= start;
      }
      case '30d': {
        const start = Date.now() - 30 * 24 * 60 * 60 * 1000;
        return itemTime >= start;
      }
      case 'este_mes': {
        const currentYearMonth = todayStr.substring(0, 7);
        return itemBrazilDateStr.startsWith(currentYearMonth);
      }
      case 'mes_passado': {
        const [y, m] = todayStr.split('-').map(Number);
        const lmYear = m === 1 ? y - 1 : y;
        const lmMonth = m === 1 ? 12 : m - 1;
        const lastMonthStr = `${lmYear}-${String(lmMonth).padStart(2, '0')}`;
        return itemBrazilDateStr.startsWith(lastMonthStr);
      }
      case '3_meses': {
        const start = Date.now() - 90 * 24 * 60 * 60 * 1000;
        return itemTime >= start;
      }
      case 'ano': {
        const currentYear = todayStr.substring(0, 4);
        return itemBrazilDateStr.startsWith(currentYear);
      }
      case 'personalizado': {
        if (!startDateStr || !endDateStr) return true;
        return itemBrazilDateStr >= startDateStr && itemBrazilDateStr <= endDateStr;
      }
      case 'all':
        return true;
      default:
        return itemBrazilDateStr === todayStr;
    }
  });
}

// 1. Autenticação (Login)
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body;
  const db = getDb();

  if (!username || !password) {
    return res.status(400).json({ error: 'Usuário e senha são obrigatórios' });
  }

  const cleanUser = username.trim().toLowerCase();
  const cleanPass = password.trim();

  const found = db.users.find(u => 
    u.username?.toLowerCase() === cleanUser && u.password === cleanPass && u.active !== false
  );

  if (!found) {
    return res.status(401).json({ error: 'Usuário ou senha inválidos' });
  }

  const { password: _, ...userSafe } = found;
  res.json({ user: userSafe });
});

// 2. Informações de Inicialização (Bootstrap)
app.get('/api/bootstrap', (req, res) => {
  const db = getDb();
  // Assegura meta diária de R$ 160 para todos (só grava se realmente houver alteração)
  let changed = false;
  db.users.forEach(u => {
    if (!u.dailyGoal || u.dailyGoal === 500 || u.dailyGoal === 700 || u.dailyGoal === 1000) {
      u.dailyGoal = 160.00;
      changed = true;
    }
  });
  if (changed) {
    saveDb(db);
  }

  const safeUsers = db.users.map(({ password, ...u }) => u);
  res.json({
    settings: db.settings,
    users: safeUsers,
    whatsapps: db.whatsapps
  });
});

// Health check leve para keep-alive (sem tocar no banco)
app.get('/api/health', (req, res) => {
  res.status(200).json({ ok: true });
});

// 3. Usuários / Atendentes
app.get('/api/users', (req, res) => {
  const db = getDb();
  const safeUsers = db.users.map(({ password, ...u }) => u);
  res.json(safeUsers);
});

app.post('/api/users', (req, res) => {
  const db = getDb();
  const { name, username, password, phone = '', role = 'attendant', commissionRate = 20, dailyGoal = 160, monthlyGoal = 15000, color } = req.body;
  if (!name || !name.trim()) {
    return res.status(400).json({ error: 'Nome é obrigatório' });
  }
  const cleanName = name.trim();
  const generatedUsername = (username || cleanName.split(/\s+/)[0])
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_.-]/g, '');

  if (db.users.some(u => u.username?.toLowerCase() === generatedUsername)) {
    return res.status(400).json({ error: 'Já existe um usuário com esse login' });
  }

  const palette = ['#8B5CF6', '#14B8A6', '#F59E0B', '#3B82F6', '#10B981', '#EC4899'];
  const newUser = {
    id: generateId('user'),
    username: generatedUsername,
    password: String(password || '1234').trim(),
    name: cleanName,
    title: role === 'admin' ? 'CEO' : 'Atendente',
    role,
    avatar: cleanName[0].toUpperCase(),
    color: color || palette[db.users.length % palette.length],
    themeColor: 'amarelo',
    phone: String(phone || '').replace(/\D/g, ''),
    commissionRate: Number(commissionRate) || 20,
    dailyGoal: Number(dailyGoal) || 160,
    monthlyGoal: Number(monthlyGoal) || 15000,
    sessionVersion: 2,
    active: true
  };

  db.users.push(newUser);
  saveDb(db);
  const { password: _, ...safeUser } = newUser;
  res.status(201).json(safeUser);
});

// Atualizar perfil (personalizável com nome, telefone e cor de destaque)
app.put('/api/users/:id', (req, res) => {
  const db = getDb();
  const index = db.users.findIndex(u => u.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Usuário não encontrado' });

  const { name, phone, avatar, color, themeColor, password: newPassword } = req.body;
  if (newPassword) {
    db.users[index].password = String(newPassword).trim();
  }
  if (name) {
    db.users[index].name = name.trim();
    if (!avatar) {
      db.users[index].avatar = name.trim()[0].toUpperCase();
    }
  }
  if (phone !== undefined) db.users[index].phone = phone;
  if (avatar) db.users[index].avatar = avatar;
  if (color) db.users[index].color = color;
  if (themeColor) db.users[index].themeColor = themeColor; // 'amarelo', 'azul', 'verde', 'rosa'

  saveDb(db);
  const { password, ...safeUser } = db.users[index];
  res.json(safeUser);
});

// 4. WhatsApps
app.get('/api/whatsapps', (req, res) => {
  const db = getDb();
  res.json(db.whatsapps);
});

app.post('/api/whatsapps', (req, res) => {
  const db = getDb();
  const { name, number, color, description } = req.body;

  if (!name || !number) {
    return res.status(400).json({ error: 'Nome e número são obrigatórios' });
  }

  const colors = ['#10B981', '#3B82F6', '#EC4899', '#8B5CF6', '#F59E0B', '#14B8A6'];
  const newWpp = {
    id: generateId('wpp'),
    name,
    number: number.replace(/\D/g, ''),
    color: color || colors[Math.floor(Math.random() * colors.length)],
    description: description || '',
    active: true,
    createdAt: new Date().toISOString()
  };

  db.whatsapps.push(newWpp);
  saveDb(db);
  res.status(201).json(newWpp);
});

app.put('/api/whatsapps/:id', (req, res) => {
  const db = getDb();
  const index = db.whatsapps.findIndex(w => w.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'WhatsApp não encontrado' });

  db.whatsapps[index] = { ...db.whatsapps[index], ...req.body };
  saveDb(db);
  res.json(db.whatsapps[index]);
});

// 5. Vendas
app.get('/api/sales', (req, res) => {
  const db = getDb();
  const { attendantId, whatsappId, period = 'all', startDate, endDate } = req.query;

  let filtered = filterByPeriod(db.sales, period, startDate, endDate);

  if (attendantId && attendantId !== 'all') {
    filtered = filtered.filter(s => s.attendantId === attendantId);
  }

  if (whatsappId && whatsappId !== 'all') {
    filtered = filtered.filter(s => s.whatsappId === whatsappId);
  }

  filtered.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(filtered);
});

app.post('/api/sales', (req, res) => {
  const db = getDb();
  const {
    attendantId,
    whatsappId,
    customerPhone,
    profession = 'Caminhoneiro',
    amount,
    paymentMethod = 'pix',
    notes,
    status = 'pago'
  } = req.body;

  if (!attendantId || !amount) {
    return res.status(400).json({ error: 'Atendente e valor da venda são obrigatórios' });
  }

  const attendant = db.users.find(u => u.id === attendantId);
  const whatsapp = db.whatsapps.find(w => w.id === whatsappId);
  const cleanPhone = (customerPhone || '').replace(/\D/g, '');
  const numericAmount = Math.max(0, Number(amount) || 0);
  const finalProfession = (profession || 'Caminhoneiro').trim();
  const finalPaymentMethod = (paymentMethod || 'pix').trim();

  const newSale = {
    id: generateId('sale'),
    attendantId,
    attendantName: attendant ? attendant.name : 'Atendente',
    whatsappId: whatsappId || (db.whatsapps[0] ? db.whatsapps[0].id : ''),
    whatsappName: whatsapp ? whatsapp.name : 'WhatsApp',
    customerName: req.body.customerName || (cleanPhone ? `Cliente (${cleanPhone.slice(-4)})` : 'Cliente Pix'),
    customerPhone: cleanPhone,
    profession: finalProfession,
    amount: numericAmount,
    paymentMethod: finalPaymentMethod,
    notes: notes || '',
    status,
    createdAt: req.body.createdAt || new Date().toISOString()
  };

  db.sales.unshift(newSale);
  db.sales.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  saveDb(db);
  res.status(201).json(newSale);
});

app.delete('/api/sales/:id', (req, res) => {
  const db = getDb();
  db.sales = db.sales.filter(s => s.id !== req.params.id);
  saveDb(db, { allowShrink: true });
  res.json({ success: true });
});

app.put('/api/sales/:id', (req, res) => {
  const db = getDb();
  const index = db.sales.findIndex(s => s.id === req.params.id);
  if (index === -1) {
    return res.status(404).json({ error: 'Venda não encontrada' });
  }

  const existing = db.sales[index];
  const {
    attendantId,
    whatsappId,
    customerName,
    customerPhone,
    profession,
    amount,
    paymentMethod,
    notes,
    status,
    createdAt
  } = req.body;

  let attendantName = existing.attendantName;
  if (attendantId) {
    const attendant = db.users.find(u => u.id === attendantId);
    if (attendant) attendantName = attendant.name;
  }

  let whatsappName = existing.whatsappName;
  if (whatsappId) {
    const whatsapp = db.whatsapps.find(w => w.id === whatsappId);
    if (whatsapp) {
      whatsappName = whatsapp.name;
    } else if (whatsappId === 'wpp-3' || whatsappId === 'wpp-direct') {
      whatsappName = 'Tráfego Direto';
    }
  }

  const cleanPhone = customerPhone !== undefined ? (customerPhone || '').replace(/\D/g, '') : existing.customerPhone;
  const numericAmount = amount !== undefined ? Math.max(0, Number(amount) || 0) : existing.amount;

  const updatedSale = {
    ...existing,
    attendantId: attendantId || existing.attendantId,
    attendantName,
    whatsappId: whatsappId || existing.whatsappId,
    whatsappName,
    customerName: customerName !== undefined ? customerName : existing.customerName,
    customerPhone: cleanPhone,
    profession: profession !== undefined ? profession.trim() : existing.profession,
    amount: numericAmount,
    paymentMethod: paymentMethod || existing.paymentMethod,
    notes: notes !== undefined ? notes : existing.notes,
    status: status || existing.status,
    createdAt: createdAt || existing.createdAt
  };

  db.sales[index] = updatedSale;
  db.sales.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  saveDb(db);
  res.json(updatedSale);
});

// 6. Follow-ups
app.get('/api/followups', (req, res) => {
  const db = getDb();
  const { attendantId } = req.query;
  let items = db.followUps || [];
  if (attendantId && attendantId !== 'all') {
    items = items.filter(f => f.attendantId === attendantId);
  }
  res.json(items);
});

app.post('/api/followups', (req, res) => {
  const db = getDb();
  if (!db.followUps) db.followUps = [];

  const newFollowUp = {
    id: generateId('fu'),
    ...req.body,
    status: req.body.status || 'pendente',
    createdAt: new Date().toISOString()
  };

  db.followUps.unshift(newFollowUp);
  saveDb(db);
  res.status(201).json(newFollowUp);
});

app.put('/api/followups/:id', (req, res) => {
  const db = getDb();
  const index = (db.followUps || []).findIndex(f => f.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Follow-up não encontrado' });

  db.followUps[index] = { ...db.followUps[index], ...req.body };
  saveDb(db);
  res.json(db.followUps[index]);
});

app.delete('/api/followups/:id', (req, res) => {
  const db = getDb();
  const index = (db.followUps || []).findIndex(f => f.id === req.params.id);
  if (index === -1) return res.status(404).json({ error: 'Follow-up não encontrado' });

  const deleted = db.followUps.splice(index, 1)[0];
  saveDb(db);
  res.json({ success: true, deleted });
});

// 6.1 Gastos Extras & Custos Operacionais (IAs, Softwares, etc.)
app.get('/api/expenses', (req, res) => {
  const db = getDb();
  const { period = 'este_mes', startDate, endDate } = req.query;
  const filtered = filterByPeriod(db.expenses || [], period, startDate, endDate, 'date');
  filtered.sort((a, b) => new Date(b.date || b.createdAt) - new Date(a.date || a.createdAt));
  res.json(filtered);
});

app.post('/api/expenses', (req, res) => {
  const db = getDb();
  if (!db.expenses) db.expenses = [];
  const { title, amount, category = 'ia', date, notes } = req.body;
  
  if (!amount) {
    return res.status(400).json({ error: 'Valor é obrigatório' });
  }

  let finalTitle = (title || '').trim();
  if (!finalTitle) {
    if (category === 'ia') finalTitle = 'Gasto com IA';
    else if (category === 'chip') finalTitle = 'Chip / WhatsApp';
    else if (category === 'ferramenta' || category === 'software') finalTitle = 'Ferramenta';
    else if (category === 'pagamento_atendente') finalTitle = 'Pagamento de Atendente';
    else finalTitle = 'Outro Gasto';
  }

  const newExpense = {
    id: generateId('exp'),
    title: finalTitle,
    amount: Math.max(0, Number(amount) || 0),
    category: category || 'outro',
    date: date || getBrazilDateStr(new Date()),
    notes: notes || '',
    createdAt: new Date().toISOString()
  };

  db.expenses.unshift(newExpense);
  saveDb(db);
  res.status(201).json(newExpense);
});

app.put('/api/expenses/:id', (req, res) => {
  const db = getDb();
  if (!db.expenses) db.expenses = [];
  const idx = db.expenses.findIndex(e => e.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Gasto não encontrado' });

  db.expenses[idx] = { ...db.expenses[idx], ...req.body };
  saveDb(db);
  res.json(db.expenses[idx]);
});

app.delete('/api/expenses/:id', (req, res) => {
  const db = getDb();
  if (!db.expenses) db.expenses = [];
  db.expenses = db.expenses.filter(e => e.id !== req.params.id);
  saveDb(db);
  res.json({ success: true });
});

// 6.2 Baixa de Comissões & Extrato de Repasses
app.get('/api/payouts', (req, res) => {
  const db = getDb();
  const { attendantId } = req.query;
  let items = db.commissionPayouts || [];
  if (attendantId && attendantId !== 'all') {
    items = items.filter(p => p.attendantId === attendantId);
  }
  items.sort((a, b) => new Date(b.paidAt || b.createdAt) - new Date(a.paidAt || a.createdAt));
  res.json(items);
});

app.post('/api/payouts', (req, res) => {
  const db = getDb();
  if (!db.commissionPayouts) db.commissionPayouts = [];
  const { attendantId, amount, paymentMethod = 'pix', notes, referencePeriod } = req.body;
  
  if (!attendantId || !amount) {
    return res.status(400).json({ error: 'Atendente e valor são obrigatórios' });
  }

  const attendant = db.users.find(u => u.id === attendantId);
  const newPayout = {
    id: generateId('payout'),
    attendantId,
    attendantName: attendant ? attendant.name : 'Atendente',
    amount: Math.max(0, Number(amount) || 0),
    paymentMethod,
    status: 'pago',
    paidAt: req.body.paidAt || new Date().toISOString(),
    referencePeriod: referencePeriod || 'Hoje',
    notes: notes || 'Baixa de comissão paga via Pix'
  };

  db.commissionPayouts.unshift(newPayout);
  saveDb(db);
  res.status(201).json(newPayout);
});

app.delete('/api/payouts/:id', (req, res) => {
  const db = getDb();
  if (!db.commissionPayouts) db.commissionPayouts = [];
  db.commissionPayouts = db.commissionPayouts.filter(p => p.id !== req.params.id);
  saveDb(db);
  res.json({ success: true });
});

// 7. Facebook Ads / Gastos com Tráfego & Meta Graph API
const metaApiCache = new Map();

function normalizeActId(accountId) {
  if (!accountId) return '';
  const trimmed = String(accountId).trim();
  return trimmed.startsWith('act_') ? trimmed : `act_${trimmed}`;
}

function getMetaPeriodParams(period, startDate, endDate) {
  const todayStr = getBrazilDateStr(new Date());

  switch (period) {
    case 'hoje':
      return { date_preset: 'today' };
    case 'ontem':
      return { date_preset: 'yesterday' };
    case '7d':
      return { date_preset: 'last_7d' };
    case '15d':
      return { date_preset: 'last_14d' };
    case '30d':
      return { date_preset: 'last_30d' };
    case 'este_mes': {
      const currentYearMonth = todayStr.substring(0, 7);
      const [y, m] = currentYearMonth.split('-').map(Number);
      const daysInM = new Date(y, m, 0).getDate();
      return { time_range: JSON.stringify({ since: `${currentYearMonth}-01`, until: `${currentYearMonth}-${String(daysInM).padStart(2, '0')}` }) };
    }
    case 'mes_passado': {
      const [y, m] = todayStr.split('-').map(Number);
      const lmYear = m === 1 ? y - 1 : y;
      const lmMonth = m === 1 ? 12 : m - 1;
      const lastMonthStr = `${lmYear}-${String(lmMonth).padStart(2, '0')}`;
      const daysInLm = new Date(lmYear, lmMonth, 0).getDate();
      return { time_range: JSON.stringify({ since: `${lastMonthStr}-01`, until: `${lastMonthStr}-${String(daysInLm).padStart(2, '0')}` }) };
    }
    case '3_meses':
      return { date_preset: 'last_90d' };
    case 'ano':
      return { date_preset: 'this_year' };
    case 'all':
      return { date_preset: 'maximum' };
    case 'personalizado': {
      if (startDate && endDate) {
        let safeStart = startDate > todayStr ? todayStr : startDate;
        let safeEnd = endDate > todayStr ? todayStr : endDate;
        if (safeStart > safeEnd) {
          const tmp = safeStart;
          safeStart = safeEnd;
          safeEnd = tmp;
        }
        return { time_range: JSON.stringify({ since: safeStart, until: safeEnd }) };
      }
      return { date_preset: 'today' };
    }
    default:
      return { date_preset: 'today' };
  }
}

// Fallback de cálculo de gasto de tráfego
function calculateAdSpendForPeriod(db, period, startDate, endDate) {
  const fbConfig = db.settings.facebookAds || {};
  const manualDaily = Number(fbConfig.dailySpendManual) || 60;
  const todayStr = getBrazilDateStr(new Date());

  if (period === 'hoje') {
    const todaySpend = (db.adSpends || []).find(s => s.date === todayStr);
    if (todaySpend && todaySpend.amount !== undefined) return Number(todaySpend.amount);
    return Number(fbConfig.todaySpend) || manualDaily;
  }

  if (period === 'ontem') {
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const yesterdayStr = getBrazilDateStr(yesterday);
    const yestSpend = (db.adSpends || []).find(s => s.date === yesterdayStr);
    if (yestSpend && yestSpend.amount !== undefined) return Number(yestSpend.amount);
    if (fbConfig.yesterdaySpend !== undefined) return Number(fbConfig.yesterdaySpend);
    return manualDaily;
  }

  if (period === 'este_mes' || period === '30d' || period === 'all' || !period) {
    if (fbConfig.lastSpend) return Number(fbConfig.lastSpend);
    return 2325.14;
  }

  if (period === 'mes_passado') {
    return Number(fbConfig.lastSpend) || 2325.14;
  }

  const filtered = filterByPeriod(db.adSpends || [], period, startDate, endDate, 'date');
  const recordedSpend = filtered.reduce((acc, s) => acc + (Number(s.amount) || 0), 0);

  if (recordedSpend > 0) return recordedSpend;

  if (period === '7d') return manualDaily * 7;
  if (period === '15d') return manualDaily * 15;
  if (period === '3_meses') return (Number(fbConfig.lastSpend) || 2325.14) * 3;
  if (period === 'ano') return (Number(fbConfig.lastSpend) || 2325.14) * 12;

  return manualDaily;
}

// Busca gasto real no Meta Graph API (v21.0) ou recorre ao fallback manual
async function fetchMetaAdSpend(db, period = 'hoje', startDate, endDate, forceRefresh = false) {
  const fbConfig = db.settings.facebookAds || {};
  const isApiMode = fbConfig.mode === 'api';
  const hasCredentials = Boolean(fbConfig.accessToken && fbConfig.accountId);

  const spendPeriod = Number(fbConfig.lastSpend) || 2325.14;
  const spendToday = Number(fbConfig.todaySpend) || Number(fbConfig.dailySpendManual) || 60;

  if (!isApiMode || !hasCredentials) {
    const manualSpend = calculateAdSpendForPeriod(db, period, startDate, endDate);
    return {
      spend: manualSpend,
      spendPeriod,
      spendToday,
      impressions: 0,
      clicks: 0,
      source: 'manual',
      connected: Boolean(fbConfig.connected && fbConfig.accessToken),
      lastSync: fbConfig.lastSync || null
    };
  }

  const cacheKey = `${period}_${startDate || ''}_${endDate || ''}`;
  const cached = metaApiCache.get(cacheKey);
  if (!forceRefresh && cached && (Date.now() - cached.timestamp < 10000)) {
    return cached.data;
  }

  const actId = normalizeActId(fbConfig.accountId);
  const params = getMetaPeriodParams(period, startDate, endDate);
  const searchParams = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    searchParams.append(k, v);
  }
  searchParams.append('fields', 'spend,impressions,clicks,cpc,cpm');
  searchParams.append('access_token', fbConfig.accessToken);

  const url = `https://graph.facebook.com/v21.0/${actId}/insights?${searchParams.toString()}`;

  try {
    const res = await fetch(url);
    const data = await res.json();

    if (data.error) {
      console.error('Meta Graph API Error:', data.error.message);
      if (data.error.code === 190) {
        fbConfig.connected = false;
        fbConfig.lastError = data.error.message;
        saveDb(db);
      }
      const fallbackSpend = calculateAdSpendForPeriod(db, period, startDate, endDate);
      return {
        spend: fallbackSpend,
        spendPeriod,
        spendToday,
        impressions: 0,
        clicks: 0,
        source: 'fallback_error',
        connected: data.error.code === 190 ? false : Boolean(fbConfig.connected),
        error: data.error.message,
        lastSync: fbConfig.lastSync || null
      };
    }

    const firstEntry = data.data && data.data[0] ? data.data[0] : null;
    const spend = firstEntry && firstEntry.spend ? parseFloat(firstEntry.spend) : 0;
    const impressions = firstEntry && firstEntry.impressions ? parseInt(firstEntry.impressions, 10) : 0;
    const clicks = firstEntry && firstEntry.clicks ? parseInt(firstEntry.clicks, 10) : 0;

    fbConfig.connected = true;
    fbConfig.lastSync = new Date().toISOString();
    if (period === 'este_mes' || period === '30d') {
      fbConfig.lastSpend = spend;
    }
    if (period === 'hoje') {
      fbConfig.todaySpend = spend;
    }
    if (period === 'ontem') {
      fbConfig.yesterdaySpend = spend;
    }
    delete fbConfig.lastError;

    // Sincroniza na tabela de adSpends
    if (period === 'hoje' || period === 'ontem') {
      const targetDateStr = period === 'hoje' 
        ? getBrazilDateStr(new Date()) 
        : getBrazilDateStr(new Date(Date.now() - 24 * 60 * 60 * 1000));
      if (!db.adSpends) db.adSpends = [];
      const existingIdx = db.adSpends.findIndex(s => s.date === targetDateStr);
      if (existingIdx !== -1) {
        db.adSpends[existingIdx].amount = spend;
        db.adSpends[existingIdx].source = 'facebook_api';
        db.adSpends[existingIdx].updatedAt = new Date().toISOString();
      } else {
        db.adSpends.push({
          id: generateId('spend'),
          date: targetDateStr,
          amount: spend,
          source: 'facebook_api',
          createdAt: new Date().toISOString()
        });
      }
    }
    saveDb(db);

    const result = {
      spend,
      spendPeriod: Number(fbConfig.lastSpend) || 2325.14,
      spendToday: Number(fbConfig.todaySpend) || 58.01,
      spendYesterday: Number(fbConfig.yesterdaySpend) || 132.52,
      impressions,
      clicks,
      source: 'meta_api',
      connected: true,
      lastSync: fbConfig.lastSync,
      dateStart: firstEntry?.date_start,
      dateStop: firstEntry?.date_stop
    };

    metaApiCache.set(cacheKey, { timestamp: Date.now(), data: result });
    return result;
  } catch (err) {
    console.error('Fetch Meta Graph API network error:', err.message);
    const fallbackSpend = calculateAdSpendForPeriod(db, period, startDate, endDate);
    return {
      spend: fallbackSpend,
      spendPeriod,
      spendToday,
      spendYesterday: Number(fbConfig.yesterdaySpend) || 132.52,
      impressions: 0,
      clicks: 0,
      source: 'fallback_error',
      connected: false,
      error: err.message,
      lastSync: fbConfig.lastSync || null
    };
  }
}

// Sincroniza os gastos diários da Meta API (dia a dia) para o mês especificado
async function syncMetaDailySpendsForMonth(db, targetMonth) {
  const fbConfig = db.settings?.facebookAds || {};
  if (fbConfig.mode !== 'api' || !fbConfig.accessToken || !fbConfig.accountId) {
    return;
  }

  const cacheKey = `meta_daily_spends_${targetMonth}`;
  const cached = metaApiCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp < 120000)) { // 2 minutos de cache
    return;
  }

  const [yearStr, monthStr] = targetMonth.split('-');
  const year = parseInt(yearStr, 10);
  const monthNum = parseInt(monthStr, 10);
  const daysInMonth = new Date(year, monthNum, 0).getDate();
  const startDate = `${targetMonth}-01`;
  const endDate = `${targetMonth}-${String(daysInMonth).padStart(2, '0')}`;
  const actId = normalizeActId(fbConfig.accountId);

  const url = `https://graph.facebook.com/v21.0/${actId}/insights?time_range=${encodeURIComponent(JSON.stringify({ since: startDate, until: endDate }))}&time_increment=1&fields=spend&access_token=${fbConfig.accessToken}&limit=100`;

  try {
    const res = await fetch(url);
    const data = await res.json();
    if (data.data && Array.isArray(data.data)) {
      if (!db.adSpends) db.adSpends = [];
      let updatedAny = false;

      data.data.forEach(item => {
        const dateStr = item.date_start;
        const spendAmt = parseFloat(item.spend) || 0;
        const existingIdx = db.adSpends.findIndex(s => s.date === dateStr);
        if (existingIdx !== -1) {
          if (db.adSpends[existingIdx].amount !== spendAmt) {
            db.adSpends[existingIdx].amount = spendAmt;
            db.adSpends[existingIdx].source = 'facebook_api';
            db.adSpends[existingIdx].updatedAt = new Date().toISOString();
            updatedAny = true;
          }
        } else {
          db.adSpends.push({
            id: generateId('spend'),
            date: dateStr,
            amount: spendAmt,
            source: 'facebook_api',
            createdAt: new Date().toISOString()
          });
          updatedAny = true;
        }
      });

      metaApiCache.set(cacheKey, { timestamp: Date.now() });

      if (updatedAny) {
        saveDb(db);
        console.log(`[Meta Ads Sync] Sincronizados ${data.data.length} dias de gastos diários da Meta para ${targetMonth}.`);
      }
    }
  } catch (err) {
    console.error('[Meta Ads Sync] Erro ao sincronizar diários do mês:', err.message);
  }
}

app.get('/api/facebook/config', (req, res) => {
  const db = getDb();
  const fb = db.settings.facebookAds || {};
  const yesterdayStr = getBrazilDateStr(new Date(Date.now() - 24 * 60 * 60 * 1000));
  const yestEntry = (db.adSpends || []).find(s => s.date === yesterdayStr);
  const yesterdaySpend = yestEntry?.amount !== undefined ? yestEntry.amount : (fb.yesterdaySpend !== undefined ? fb.yesterdaySpend : 132.52);

  res.json({
    connected: fb.connected || false,
    accountId: fb.accountId || '2247424592846418',
    dailySpendManual: fb.dailySpendManual || 60,
    todaySpend: fb.todaySpend !== undefined ? fb.todaySpend : 0.80,
    yesterdaySpend: Number(yesterdaySpend) || 132.52,
    mode: fb.mode || 'manual',
    hasToken: Boolean(fb.accessToken),
    lastSync: fb.lastSync || null,
    lastSpend: fb.lastSpend || null,
    lastError: fb.lastError || null
  });
});

app.post('/api/facebook/config', async (req, res) => {
  const db = getDb();
  const { accountId, accessToken, dailySpendManual, todaySpend, yesterdaySpend, mode } = req.body;

  if (!db.settings.facebookAds) db.settings.facebookAds = {};
  
  if (accountId !== undefined && accountId.trim()) {
    db.settings.facebookAds.accountId = accountId.trim();
  }
  if (accessToken !== undefined && accessToken.trim()) {
    db.settings.facebookAds.accessToken = accessToken.trim();
  }
  if (dailySpendManual !== undefined) {
    db.settings.facebookAds.dailySpendManual = Math.max(0, Number(dailySpendManual) || 0);
  }
  if (todaySpend !== undefined) {
    const num = Math.max(0, Number(todaySpend) || 0);
    db.settings.facebookAds.todaySpend = num;
    const todayStr = getBrazilDateStr(new Date());
    if (!db.adSpends) db.adSpends = [];
    const idx = db.adSpends.findIndex(s => s.date === todayStr);
    if (idx !== -1) {
      db.adSpends[idx].amount = num;
      db.adSpends[idx].updatedAt = new Date().toISOString();
    } else {
      db.adSpends.push({
        id: generateId('spend'),
        date: todayStr,
        amount: num,
        source: 'manual',
        createdAt: new Date().toISOString()
      });
    }
  }
  if (yesterdaySpend !== undefined) {
    const num = Math.max(0, Number(yesterdaySpend) || 0);
    db.settings.facebookAds.yesterdaySpend = num;
    const yesterdayStr = getBrazilDateStr(new Date(Date.now() - 24 * 60 * 60 * 1000));
    if (!db.adSpends) db.adSpends = [];
    const idx = db.adSpends.findIndex(s => s.date === yesterdayStr);
    if (idx !== -1) {
      db.adSpends[idx].amount = num;
      db.adSpends[idx].updatedAt = new Date().toISOString();
    } else {
      db.adSpends.push({
        id: generateId('spend'),
        date: yesterdayStr,
        amount: num,
        source: 'manual',
        createdAt: new Date().toISOString()
      });
    }
  }
  if (mode) db.settings.facebookAds.mode = mode;

  // Se o modo for API, testa imediatamente a conexão e puxa o gasto real
  if (db.settings.facebookAds.mode === 'api' && db.settings.facebookAds.accountId && db.settings.facebookAds.accessToken) {
    metaApiCache.clear();
    const testResult = await fetchMetaAdSpend(db, 'hoje', null, null, true);
    if (!testResult.connected) {
      db.settings.facebookAds.connected = false;
      saveDb(db);
      return res.status(400).json({ error: `Erro na Meta API: ${testResult.error || 'Credenciais inválidas'}` });
    }

    db.settings.facebookAds.connected = true;
    saveDb(db);
    return res.json({ 
      success: true, 
      settings: {
        connected: true,
        accountId: db.settings.facebookAds.accountId,
        mode: db.settings.facebookAds.mode,
        dailySpendManual: db.settings.facebookAds.dailySpendManual,
        todaySpend: testResult.spend,
        hasToken: true,
        lastSpend: testResult.spend,
        lastSync: testResult.lastSync
      },
      liveSpendToday: testResult.spend,
      impressions: testResult.impressions,
      clicks: testResult.clicks
    });
  }

  saveDb(db);
  res.json({ success: true, settings: db.settings.facebookAds });
});

app.post('/api/facebook/sync', async (req, res) => {
  const db = getDb();
  try {
    metaApiCache.clear();
    const currentMonth = getBrazilDateStr(new Date()).substring(0, 7);
    await syncMetaDailySpendsForMonth(db, currentMonth);
    const result = await fetchMetaAdSpend(db, 'hoje', null, null, true);
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Registrar gasto diário manual ou atualizar
app.post('/api/facebook/spend', (req, res) => {
  const db = getDb();
  const { amount, date } = req.body;
  const targetDate = date || getBrazilDateStr(new Date());
  const numericAmount = Math.max(0, Number(amount) || 0);

  if (!db.adSpends) db.adSpends = [];
  const existingIdx = db.adSpends.findIndex(s => s.date === targetDate);

  if (existingIdx !== -1) {
    db.adSpends[existingIdx].amount = numericAmount;
    db.adSpends[existingIdx].updatedAt = new Date().toISOString();
  } else {
    db.adSpends.push({
      id: generateId('spend'),
      date: targetDate,
      amount: numericAmount,
      source: 'manual',
      createdAt: new Date().toISOString()
    });
  }

  if (!db.settings.facebookAds) db.settings.facebookAds = {};
  db.settings.facebookAds.dailySpendManual = numericAmount;

  saveDb(db);
  res.json({ success: true, date: targetDate, amount: numericAmount });
});

// 8.1. Calendário Mensal de Vendas & Lucro Líquido (Dia a Dia)
app.get('/api/metrics/calendar', async (req, res) => {
  const db = getDb();
  const { month } = req.query;

  // Se não passar month, pega o mês atual em horário de Brasília (ex: '2026-10')
  const targetMonth = month && /^\d{4}-\d{2}$/.test(month) ? month : getBrazilDateStr(new Date()).substring(0, 7);

  // Sincroniza gastos reais diários da Meta API (dia a dia) para o mês
  await syncMetaDailySpendsForMonth(db, targetMonth);
  const [yearStr, monthStr] = targetMonth.split('-');
  const year = parseInt(yearStr, 10);
  const monthNum = parseInt(monthStr, 10);

  // Total de dias no mês
  const daysInMonth = new Date(year, monthNum, 0).getDate();
  const todayStr = getBrazilDateStr(new Date());

  // Configurações de Gateway e Tráfego
  const feesConfig = db.settings?.gatewayFees || { pix: 0.99, cartao_vista: 3.49, cartao_parcelado: 6.99, boleto: 2.50 };
  const manualDailySpend = Number(db.settings?.facebookAds?.dailySpendManual) || 60;
  const artCostPerItem = Number(db.settings?.defaultArtCost) || 0;

  // Mapa de dias do mês 01 a 31
  const daysMap = {};
  for (let d = 1; d <= daysInMonth; d++) {
    const dayPadded = String(d).padStart(2, '0');
    const dateStr = `${targetMonth}-${dayPadded}`;
    const dateObj = new Date(`${dateStr}T12:00:00Z`);
    const weekday = dateObj.getDay(); // 0 = Dom, 1 = Seg ... 6 = Sab

    daysMap[dateStr] = {
      date: dateStr,
      day: d,
      weekday,
      isToday: dateStr === todayStr,
      grossAmount: 0,
      salesCount: 0,
      gatewayFees: 0,
      teamCommissions: 0,
      adSpend: 0,
      expenses: 0,
      artCost: 0,
      netProfit: 0,
      sales: []
    };
  }

  // 1. Processar Vendas Pagas do Mês
  const paidSales = (db.sales || []).filter(s => s.status === 'pago');

  paidSales.forEach(s => {
    const rawDate = s.createdAt || s.date;
    if (!rawDate) return;
    const brazilDateStr = getBrazilDateStr(rawDate);
    if (!brazilDateStr.startsWith(targetMonth)) return;

    if (daysMap[brazilDateStr]) {
      const amt = Number(s.amount) || 0;
      const isGustavo = s.attendantId === 'user-gustavo';

      // Taxas de Gateway
      let fee = 0;
      if (s.paymentMethod === 'pix') {
        fee = amt * ((feesConfig.pix || 0.99) / 100);
      } else if (s.paymentMethod === 'cartao_vista') {
        fee = amt * ((feesConfig.cartao_vista || 3.49) / 100);
      } else if (s.paymentMethod === 'cartao_parcelado') {
        fee = amt * ((feesConfig.cartao_parcelado || 6.99) / 100);
      } else if (s.paymentMethod === 'boleto') {
        fee = feesConfig.boleto || 2.50;
      }

      // Comissão de Equipe (20% fixo para atendentes externos)
      let comm = 0;
      if (!isGustavo) {
        comm = amt * 0.20;
      }

      daysMap[brazilDateStr].grossAmount = Math.round((daysMap[brazilDateStr].grossAmount + amt) * 100) / 100;
      daysMap[brazilDateStr].gatewayFees = Math.round((daysMap[brazilDateStr].gatewayFees + fee) * 100) / 100;
      daysMap[brazilDateStr].teamCommissions = Math.round((daysMap[brazilDateStr].teamCommissions + comm) * 100) / 100;
      daysMap[brazilDateStr].salesCount += 1;

      daysMap[brazilDateStr].sales.push({
        id: s.id,
        amount: amt,
        time: rawDate,
        customerName: s.customerName,
        customerPhone: s.customerPhone,
        profession: s.profession,
        attendantId: s.attendantId,
        attendantName: s.attendantName,
        whatsappId: s.whatsappId,
        whatsappName: s.whatsappName,
        paymentMethod: s.paymentMethod
      });
    }
  });

  // 2. Processar Gastos Extras / Operacionais do Mês (excluindo repasses de comissão para não duplicar)
  (db.expenses || []).forEach(e => {
    if (e.category === 'pagamento_atendente') return;
    const expDate = e.date || (e.createdAt ? getBrazilDateStr(e.createdAt) : null);
    if (!expDate || !expDate.startsWith(targetMonth)) return;

    if (daysMap[expDate]) {
      const expAmt = Number(e.amount) || 0;
      daysMap[expDate].expenses = Math.round((daysMap[expDate].expenses + expAmt) * 100) / 100;
    }
  });

  // 3. Processar Gastos com Meta Ads & Calcular Lucro Líquido Real por Dia
  const daysArray = Object.values(daysMap);
  let totalGross = 0;
  let totalNetProfit = 0;
  let totalAds = 0;
  let totalTeamCommissions = 0;
  let totalGatewayFees = 0;
  let totalExpenses = 0;
  let totalSales = 0;

  let bestDay = null;
  let daysWithSales = 0;
  let profitableDays = 0;
  let lossDays = 0;

  daysArray.forEach(d => {
    // Determina o gasto com Meta Ads do dia
    const recordedSpend = (db.adSpends || []).find(s => s.date === d.date);
    if (recordedSpend && recordedSpend.amount !== undefined) {
      d.adSpend = Number(recordedSpend.amount) || 0;
    } else if (d.grossAmount > 0) {
      // Se vendeu no dia e não tem registro específico, aplica o gasto diário padrão de anúncios
      d.adSpend = manualDailySpend;
    } else {
      d.adSpend = 0;
    }

    d.artCost = Math.round((d.salesCount * artCostPerItem) * 100) / 100;

    // FÓRMULA OFICIAL DO LUCRO LÍQUIDO REAL DO DIA:
    // Lucro = Faturamento Bruto - Taxas Gateway - Comissões Equipe - Meta Ads - Gastos Extras - Custo Artes
    d.netProfit = Math.round((d.grossAmount - d.gatewayFees - d.teamCommissions - d.adSpend - d.expenses - d.artCost) * 100) / 100;

    // Acumuladores mensais
    totalGross = Math.round((totalGross + d.grossAmount) * 100) / 100;
    totalNetProfit = Math.round((totalNetProfit + d.netProfit) * 100) / 100;
    totalAds = Math.round((totalAds + d.adSpend) * 100) / 100;
    totalTeamCommissions = Math.round((totalTeamCommissions + d.teamCommissions) * 100) / 100;
    totalGatewayFees = Math.round((totalGatewayFees + d.gatewayFees) * 100) / 100;
    totalExpenses = Math.round((totalExpenses + d.expenses) * 100) / 100;
    totalSales += d.salesCount;

    if (d.grossAmount > 0) {
      daysWithSales += 1;
    }

    if (d.netProfit > 0) {
      profitableDays += 1;
    } else if (d.netProfit < 0) {
      lossDays += 1;
    }

    // Melhor dia por Lucro Líquido Real
    if (d.grossAmount > 0 || d.netProfit > 0) {
      if (!bestDay || d.netProfit > bestDay.netProfit) {
        bestDay = {
          date: d.date,
          day: d.day,
          netProfit: d.netProfit,
          grossAmount: d.grossAmount,
          salesCount: d.salesCount
        };
      }
    }
  });

  const dailyAverage = daysWithSales > 0 ? Math.round((totalNetProfit / daysWithSales) * 100) / 100 : 0;
  const dailyGrossAverage = daysWithSales > 0 ? Math.round((totalGross / daysWithSales) * 100) / 100 : 0;

  // Lista todos os meses disponíveis que possuem vendas (mais o mês atual) para os botões rápidos
  const monthCounts = {};
  const currentMonthKey = todayStr.substring(0, 7);
  monthCounts[currentMonthKey] = 0;
  paidSales.forEach(s => {
    const rawDate = s.createdAt || s.date;
    if (!rawDate) return;
    const mKey = getBrazilDateStr(rawDate).substring(0, 7);
    if (mKey) {
      monthCounts[mKey] = (monthCounts[mKey] || 0) + 1;
    }
  });
  const availableMonths = Object.keys(monthCounts)
    .sort()
    .map(mKey => ({ month: mKey, salesCount: monthCounts[mKey] }));

  res.json({
    month: targetMonth,
    daysInMonth,
    days: daysArray,
    availableMonths,
    summary: {
      totalNetProfit,
      totalGross,
      totalAds,
      totalTeamCommissions,
      totalGatewayFees,
      totalExpenses,
      totalSales,
      dailyAverage,
      dailyGrossAverage,
      bestDay: bestDay || { date: '', day: 0, netProfit: 0, grossAmount: 0, salesCount: 0 },
      daysWithSales,
      profitableDays,
      lossDays
    }
  });
});

// 8. Métricas Executivas
app.get('/api/metrics', async (req, res) => {
  const db = getDb();
  const { period = 'hoje', attendantId, whatsappId, startDate, endDate, requesterId } = req.query;

  const requester = db.users.find(u => u.id === requesterId);
  const isCeo = requester?.role === 'admin' || requester?.username === 'gustavo';

  const filteredSales = filterByPeriod(db.sales, period, startDate, endDate).filter(s => {
    if (attendantId && attendantId !== 'all' && s.attendantId !== attendantId) return false;
    if (whatsappId && whatsappId !== 'all' && s.whatsappId !== whatsappId) return false;
    return true;
  });

  const paidSales = filteredSales.filter(s => s.status === 'pago');

  // Faturamento Bruto
  const grossRevenue = paidSales.reduce((acc, s) => acc + (Number(s.amount) || 0), 0);
  const totalSalesCount = paidSales.length;
  const averageTicket = totalSalesCount > 0 ? (grossRevenue / totalSalesCount) : 0;

  // Taxas de Gateway
  const fees = db.settings.gatewayFees || { pix: 0.99, cartao_vista: 3.49, cartao_parcelado: 6.99, boleto: 2.50 };
  let estimatedGatewayFees = 0;
  paidSales.forEach(s => {
    const val = Number(s.amount) || 0;
    if (s.paymentMethod === 'pix') {
      estimatedGatewayFees += val * ((fees.pix || 0) / 100);
    } else if (s.paymentMethod === 'cartao_vista') {
      estimatedGatewayFees += val * ((fees.cartao_vista || 3.49) / 100);
    } else if (s.paymentMethod === 'cartao_parcelado') {
      estimatedGatewayFees += val * ((fees.cartao_parcelado || 6.99) / 100);
    } else if (s.paymentMethod === 'boleto') {
      estimatedGatewayFees += (fees.boleto || 2.50);
    }
  });

  const netRevenue = Math.max(0, grossRevenue - estimatedGatewayFees);

  // Comissões dos Atendentes e Baixa de Repasses (20% fixo)
  let totalCommissions = 0;
  let teamCommissionsPeriod = 0;
  let gustavoCommission = 0;
  const commissionsByAttendant = {};

  const allPayouts = db.commissionPayouts || [];
  const filteredPayouts = filterByPeriod(allPayouts, period, startDate, endDate, 'date');
  const teamPayoutsInPeriod = filteredPayouts
    .filter(p => p.attendantId !== 'user-gustavo' && p.status === 'pago')
    .reduce((acc, p) => acc + (Number(p.amount) || 0), 0);
  const teamPayoutsHistorical = allPayouts
    .filter(p => p.attendantId !== 'user-gustavo' && p.status === 'pago')
    .reduce((acc, p) => acc + (Number(p.amount) || 0), 0);

  db.users.filter(u => u.active !== false).forEach(att => {
    const attSales = paidSales.filter(s => s.attendantId === att.id);
    const attGross = attSales.reduce((acc, s) => acc + (Number(s.amount) || 0), 0);
    const rate = 20; // 20%
    const commissionVal = Math.round(attGross * (rate / 100) * 100) / 100;
    const goal = att.dailyGoal || 160.00; // Meta diária de R$ 160,00!

    const attPayoutsInPeriod = filteredPayouts.filter(p => p.attendantId === att.id && p.status === 'pago');
    const attPayoutsHistorical = allPayouts.filter(p => p.attendantId === att.id && p.status === 'pago');

    const commissionPaidInPeriod = Math.round(attPayoutsInPeriod.reduce((acc, p) => acc + (Number(p.amount) || 0), 0) * 100) / 100;
    const commissionPaidHistorical = Math.round(attPayoutsHistorical.reduce((acc, p) => acc + (Number(p.amount) || 0), 0) * 100) / 100;

    totalCommissions += commissionVal;
    if (att.id === 'user-gustavo') {
      gustavoCommission += commissionVal;
    } else {
      teamCommissionsPeriod += commissionVal;
    }

    const commissionPaid = (period === 'hoje' || period === 'ontem') ? commissionPaidInPeriod : commissionPaidHistorical;
    const commissionPending = Math.max(0, Math.round((commissionVal - commissionPaid) * 100) / 100);

    commissionsByAttendant[att.id] = {
      user: { 
        id: att.id, 
        name: att.name, 
        avatar: att.avatar, 
        color: att.color, 
        role: att.role, 
        title: att.title || (att.role === 'admin' ? 'CEO' : 'Atendente'),
        themeColor: att.themeColor 
      },
      salesCount: attSales.length,
      grossAmount: attGross,
      commissionRate: rate,
      commissionAmount: commissionVal,
      commissionPaid,
      commissionPending,
      payoutStatus: commissionPending <= 0.01 && commissionVal > 0 ? 'quitado' : (commissionPending > 0 ? 'pendente' : 'sem_vendas'),
      payouts: (period === 'hoje' || period === 'ontem') ? attPayoutsInPeriod : attPayoutsHistorical,
      dailyGoal: goal,
      monthlyGoal: att.monthlyGoal || 4800,
      goalProgress: goal ? Math.min(100, Math.round((attGross / goal) * 100)) : 0
    };
  });

  // Gastos com Facebook Ads / Tráfego Pago do período
  const fbResult = await fetchMetaAdSpend(db, period, startDate, endDate);
  const facebookAdSpend = fbResult.spend;
  const roas = facebookAdSpend > 0 ? (grossRevenue / facebookAdSpend) : 0;

  // Custo de arte
  const artCostPerItem = db.settings?.defaultArtCost !== undefined ? Number(db.settings.defaultArtCost) : 0;
  const totalArtCosts = totalSalesCount * artCostPerItem;

  // Custos Extras & Operacionais (IAs, Softwares, Chips, etc.)
  // IMPORTANTE: Ignora categoria 'pagamento_atendente' para NUNCA duplicar com teamCommissionsDeduction!
  const filteredExpenses = filterByPeriod(db.expenses || [], period, startDate, endDate, 'date');
  const operationalExpenses = filteredExpenses.filter(e => e.category !== 'pagamento_atendente');
  const totalExpenses = Math.round(operationalExpenses.reduce((acc, e) => acc + (Number(e.amount) || 0), 0) * 100) / 100;

  // Dedução da comissão de equipe a abater no lucro do período
  const teamCommissionsDeduction = teamCommissionsPeriod;

  // Lucro Líquido Real da Operação:
  // Faturamento Líquido - Comissões da Equipe - Artes - Tráfego do Período - Gastos Extras
  const netProfit = Math.round((netRevenue - teamCommissionsDeduction - totalArtCosts - facebookAdSpend - totalExpenses) * 100) / 100;
  const profitMargin = grossRevenue > 0 ? ((netProfit / grossRevenue) * 100) : (netProfit < 0 ? -100 : 0);

  // Quanto o Gustavo tirou / fica com ele na operação:
  // O Lucro Líquido Real da Operação (netProfit) já é 100% o caixa livre final do Gustavo.
  // A comissão de vendedor (gustavoCommission) já está embutida dentro desse lucro (não foi deduzida como despesa externa).
  const gustavoTotalTakeHome = netProfit;

  // Ranking de Atendentes
  const ranking = Object.values(commissionsByAttendant).sort((a, b) => b.grossAmount - a.grossAmount);

  // Vendas por Linha de WhatsApp
  const salesByWhatsapp = db.whatsapps.map(wpp => {
    const wppSales = paidSales.filter(s => s.whatsappId === wpp.id);
    const wppGross = wppSales.reduce((acc, s) => acc + (Number(s.amount) || 0), 0);
    return {
      id: wpp.id,
      name: wpp.name,
      number: wpp.number,
      color: wpp.color,
      salesCount: wppSales.length,
      grossAmount: wppGross,
      percentage: grossRevenue > 0 ? Math.round((wppGross / grossRevenue) * 100) : 0
    };
  }).sort((a, b) => b.grossAmount - a.grossAmount);

  // Profissões
  const professionMap = {};
  paidSales.forEach(s => {
    const prof = s.profession || 'Outro';
    if (!professionMap[prof]) {
      professionMap[prof] = { profession: prof, count: 0, totalAmount: 0 };
    }
    professionMap[prof].count += 1;
    professionMap[prof].totalAmount += Number(s.amount) || 0;
  });
  const topProfessions = Object.values(professionMap).sort((a, b) => b.totalAmount - a.totalAmount);

  // Formas de Pagamento
  const paymentMap = {
    pix: { label: 'PIX', count: 0, amount: 0, color: '#10B981' },
    cartao_vista: { label: 'Cartão 1x', count: 0, amount: 0, color: '#3B82F6' },
    cartao_parcelado: { label: 'Cartão Parcelado', count: 0, amount: 0, color: '#8B5CF6' },
    boleto: { label: 'Boleto', count: 0, amount: 0, color: '#F59E0B' }
  };
  paidSales.forEach(s => {
    const method = s.paymentMethod || 'pix';
    if (paymentMap[method]) {
      paymentMap[method].count += 1;
      paymentMap[method].amount += Number(s.amount) || 0;
    }
  });

  const pendingFollowups = (db.followUps || []).filter(f => f.status === 'pendente').length;

  if (!isCeo) {
    return res.json({
      period,
      ranking,
      commissionsByAttendant,
      pendingFollowups,
      isCeo: false
    });
  }

  res.json({
    period,
    grossRevenue,
    netRevenue,
    estimatedGatewayFees,
    totalCommissions,
    teamCommissionsPeriod,
    teamCommissionsPaid: (period === 'hoje' || period === 'ontem') ? teamPayoutsInPeriod : teamPayoutsHistorical,
    teamCommissionsPending: Math.max(0, teamCommissionsPeriod - ((period === 'hoje' || period === 'ontem') ? teamPayoutsInPeriod : teamPayoutsHistorical)),
    gustavoCommission,
    gustavoTotalTakeHome,
    companyProfitAfterCeoCommission: netProfit,
    totalArtCosts,
    facebookAdSpend,
    facebookAdSpendPeriod: fbResult.spendPeriod || 2325.14,
    facebookAdSpendToday: fbResult.spendToday || Number(db.settings?.facebookAds?.dailySpendManual) || 60,
    facebookAdsMeta: fbResult,
    totalExpenses,
    expenses: operationalExpenses,
    payouts: (period === 'hoje' || period === 'ontem') ? filteredPayouts : allPayouts,
    roas,
    netProfit,
    profitMargin,
    totalSalesCount,
    averageTicket,
    pendingFollowups,
    ranking,
    commissionsByAttendant,
    salesByWhatsapp,
    topProfessions,
    paymentDistribution: Object.values(paymentMap),
    isCeo: true
  });
});

// Fallback SPA
app.get('*', (req, res) => {
  const indexPath = path.join(clientDistPath, 'index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.send('X1 CRM API Server está rodando.');
  }
});

async function startServer() {
  // Carrega e restaura o banco da nuvem (Neon) ANTES de abrir o servidor HTTP
  // para impedir qualquer requisição de ler ou sobrescrever o Neon com o JSON local antigo.
  try {
    await initCloudDb();
  } catch (err) {
    console.error('Cloud DB init error:', err);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Caricatura CRM Server rodando em http://0.0.0.0:${PORT}`);
  });
}

if (!process.env.VERCEL) {
  startServer();
}

export default app;