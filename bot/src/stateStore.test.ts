import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BotStateStore,
  BotStateBackend,
  PendingTransaction,
  PendingBudget,
  PendingBatch,
  ProcessedEventSource,
  PENDING_TTL_MS,
  NOTIFICATION_DEDUP_WINDOW_MS,
  generateActionId,
  generateBatchId,
} from './stateStore.js';

class FakeBotStateBackend implements BotStateBackend {
  pendingActions = new Map<
    string,
    {
      id: string;
      chatId: number;
      actionType: 'expense' | 'budget';
      payload: Record<string, unknown>;
      expiresAt: string;
      createdAt: string;
    }
  >();
  processedEvents = new Map<string, { createdAt: string }>();
  preferences = new Map<number, string>();
  nowFn: () => number;

  constructor(nowFn: () => number) {
    this.nowFn = nowFn;
  }

  async upsertPendingAction(params: {
    id: string;
    chatId: number;
    actionType: 'expense' | 'budget';
    payload: Record<string, unknown>;
    expiresAt: string;
  }): Promise<boolean> {
    this.pendingActions.set(params.id, {
      id: params.id,
      chatId: params.chatId,
      actionType: params.actionType,
      payload: JSON.parse(JSON.stringify(params.payload)),
      expiresAt: params.expiresAt,
      createdAt: new Date(this.nowFn()).toISOString(),
    });
    return true;
  }

  async getPendingAction(params: { id: string; actionType: 'expense' | 'budget' }) {
    const row = this.pendingActions.get(params.id);
    if (!row || row.actionType !== params.actionType) return null;
    return {
      id: row.id,
      chatId: row.chatId,
      payload: JSON.parse(JSON.stringify(row.payload)),
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
    };
  }

  async deletePendingAction(id: string): Promise<void> {
    this.pendingActions.delete(id);
  }

  async deleteExpiredPendingActions(nowIso: string): Promise<void> {
    const nowMs = Date.parse(nowIso);
    for (const [id, row] of this.pendingActions.entries()) {
      if (Date.parse(row.expiresAt) < nowMs) {
        this.pendingActions.delete(id);
      }
    }
  }

  async getProcessedEvent(params: { source: ProcessedEventSource; eventKey: string }) {
    return this.processedEvents.get(`${params.source}:${params.eventKey}`) || null;
  }

  async upsertProcessedEvent(params: {
    source: ProcessedEventSource;
    eventKey: string;
    createdAt: string;
  }): Promise<boolean> {
    this.processedEvents.set(`${params.source}:${params.eventKey}`, { createdAt: params.createdAt });
    return true;
  }

  async deleteOldProcessedEvents(cutoffIso: string): Promise<void> {
    const cutoffMs = Date.parse(cutoffIso);
    for (const [key, row] of this.processedEvents.entries()) {
      if (Date.parse(row.createdAt) < cutoffMs) {
        this.processedEvents.delete(key);
      }
    }
  }

  async getBotPreference(chatId: number) {
    const voiceId = this.preferences.get(chatId);
    return voiceId ? { voiceId } : null;
  }

  async upsertBotPreference(chatId: number, voiceId: string): Promise<boolean> {
    this.preferences.set(chatId, voiceId);
    return true;
  }
}

class FailingBotStateBackend implements BotStateBackend {
  private fail(): never {
    throw new Error('Supabase temporarily unavailable');
  }
  async upsertPendingAction(): Promise<boolean> { return this.fail(); }
  async getPendingAction(): Promise<null> { return this.fail(); }
  async deletePendingAction(): Promise<void> { return this.fail(); }
  async deleteExpiredPendingActions(): Promise<void> { return this.fail(); }
  async getProcessedEvent(): Promise<null> { return this.fail(); }
  async upsertProcessedEvent(): Promise<boolean> { return this.fail(); }
  async deleteOldProcessedEvents(): Promise<void> { return this.fail(); }
  async getBotPreference(): Promise<null> { return this.fail(); }
  async upsertBotPreference(): Promise<boolean> { return this.fail(); }
}

test('pending expense survives restart and reflects category/month updates', async () => {
  let now = Date.parse('2026-12-26T12:00:00.000Z');
  const backend = new FakeBotStateBackend(() => now);
  const storeBeforeRestart = new BotStateStore(() => now);

  const txId = generateActionId();
  const expense: PendingTransaction = {
    id: txId,
    chatId: 12345,
    type: 'expense',
    title: 'Padaria Central',
    amount: 32.5,
    date: '2026-12-26',
    month: '2026-12',
    displayDate: '26/12/2026',
    categoryId: 'cat-food',
    categoryName: 'Alimentação',
    explanation: 'Compra de pão',
    createdAt: now,
  };

  await storeBeforeRestart.savePendingExpense(backend, expense);
  expense.categoryId = 'cat-leisure';
  expense.categoryName = 'Lazer';
  expense.month = '2027-01';
  await storeBeforeRestart.savePendingExpense(backend, expense);

  // Simulated restart: fresh BotStateStore instance with same backend
  const storeAfterRestart = new BotStateStore(() => now);
  const recovered = await storeAfterRestart.getPendingExpense(backend, txId);

  assert.ok(recovered);
  assert.equal(recovered.categoryId, 'cat-leisure');
  assert.equal(recovered.categoryName, 'Lazer');
  assert.equal(recovered.month, '2027-01');
  assert.equal(recovered.amount, 32.5);
});

test('pending budget survives restart and deletes cleanly', async () => {
  const now = Date.parse('2026-12-26T12:00:00.000Z');
  const backend = new FakeBotStateBackend(() => now);
  const store1 = new BotStateStore(() => now);

  const budId = generateActionId();
  const budget: PendingBudget = {
    id: budId,
    chatId: 12345,
    categoryId: 'cat-food',
    categoryName: 'Alimentação',
    amount: 600,
    month: '2026-12',
    createdAt: now,
  };
  await store1.savePendingBudget(backend, budget);

  const store2 = new BotStateStore(() => now);
  const recovered = await store2.getPendingBudget(backend, budId);
  assert.ok(recovered);
  assert.equal(recovered.amount, 600);

  await store2.deletePendingBudget(backend, budId);
  const store3 = new BotStateStore(() => now);
  const afterDelete = await store3.getPendingBudget(backend, budId);
  assert.equal(afterDelete, null);
});

test('expired pending action returns null after TTL and is removed', async () => {
  let now = Date.parse('2026-12-26T12:00:00.000Z');
  const backend = new FakeBotStateBackend(() => now);
  const store1 = new BotStateStore(() => now);

  const txId = generateActionId();
  await store1.savePendingExpense(backend, {
    id: txId,
    chatId: 12345,
    type: 'expense',
    title: 'Café',
    amount: 12,
    date: '2026-12-26',
    month: '2026-12',
    displayDate: '26/12/2026',
    categoryId: 'cat-food',
    categoryName: 'Alimentação',
    explanation: '',
    createdAt: now,
  });

  now += PENDING_TTL_MS + 1000;
  const store2 = new BotStateStore(() => now);
  const expired = await store2.getPendingExpense(backend, txId);
  assert.equal(expired, null);
  assert.equal(backend.pendingActions.has(txId), false);
});

test('email deduplication survives restart', async () => {
  const now = Date.parse('2026-12-26T12:00:00.000Z');
  const backend = new FakeBotStateBackend(() => now);
  const store1 = new BotStateStore(() => now);

  assert.equal(await store1.isEmailProcessed(backend, 'msg-abc-123'), false);
  await store1.markEmailProcessed(backend, 'msg-abc-123');

  const store2 = new BotStateStore(() => now);
  assert.equal(await store2.isEmailProcessed(backend, 'msg-abc-123'), true);
  assert.equal(await store2.isEmailProcessed(backend, 'msg-other-456'), false);
});

test('notification deduplication blocks duplicates within 10 min across restart and allows after', async () => {
  let now = Date.parse('2026-12-26T12:00:00.000Z');
  const backend = new FakeBotStateBackend(() => now);
  const store1 = new BotStateStore(() => now);

  assert.equal(await store1.isNotificationDuplicate(backend, 'PicPay', 'Compra aprovada', 'R$ 25,00 no Mercado'), false);
  await store1.markNotificationProcessed(backend, 'PicPay', 'Compra aprovada', 'R$ 25,00 no Mercado');

  now += 5 * 60 * 1000; // 5 min later, after restart
  const store2 = new BotStateStore(() => now);
  assert.equal(await store2.isNotificationDuplicate(backend, 'PicPay', 'Compra aprovada', 'R$ 25,00 no Mercado'), true);

  now += NOTIFICATION_DEDUP_WINDOW_MS; // > 10 min since original event
  const store3 = new BotStateStore(() => now);
  assert.equal(await store3.isNotificationDuplicate(backend, 'PicPay', 'Compra aprovada', 'R$ 25,00 no Mercado'), false);
});

test('voice preference persists per chatId across restart', async () => {
  const now = Date.parse('2026-12-26T12:00:00.000Z');
  const backend = new FakeBotStateBackend(() => now);
  const store1 = new BotStateStore(() => now);

  await store1.setVoice(backend, 111, 'pt-BR-AntonioNeural');
  await store1.setVoice(backend, 222, 'pt-BR-ThalitaNeural');

  const store2 = new BotStateStore(() => now);
  assert.equal(await store2.getVoice(backend, 111, 'pt-BR-FranciscaNeural'), 'pt-BR-AntonioNeural');
  assert.equal(await store2.getVoice(backend, 222, 'pt-BR-FranciscaNeural'), 'pt-BR-ThalitaNeural');
  assert.equal(await store2.getVoice(backend, 333, 'pt-BR-FranciscaNeural'), 'pt-BR-FranciscaNeural');
});

test('graceful fallback to in-memory cache when backend throws errors', async () => {
  const now = Date.parse('2026-12-26T12:00:00.000Z');
  const failing = new FailingBotStateBackend();
  const store = new BotStateStore(() => now);
  const txId = generateActionId();

  await store.savePendingExpense(failing, {
    id: txId,
    chatId: 99,
    type: 'expense',
    title: 'Farmácia',
    amount: 45,
    date: '2026-12-26',
    month: '2026-12',
    displayDate: '26/12/2026',
    categoryId: 'cat-health',
    categoryName: 'Saúde',
    explanation: '',
    createdAt: now,
  });

  const recovered = await store.getPendingExpense(failing, txId);
  assert.ok(recovered);
  assert.equal(recovered.title, 'Farmácia');

  await store.setVoice(failing, 99, 'pt-BR-FabioNeural');
  assert.equal(await store.getVoice(failing, 99, 'pt-BR-FranciscaNeural'), 'pt-BR-FabioNeural');

  await store.markEmailProcessed(failing, 'email-1');
  assert.equal(await store.isEmailProcessed(failing, 'email-1'), true);

  await store.markNotificationProcessed(failing, 'PicPay', 'Pix', 'R$ 10,00');
  assert.equal(await store.isNotificationDuplicate(failing, 'PicPay', 'Pix', 'R$ 10,00'), true);
});

test('generateActionId produces 8-char hex IDs within Telegram 64-byte callback_data limit', () => {
  const id = generateActionId();
  assert.match(id, /^[0-9a-f]{8}$/);
  const sampleUuid = '123e4567-e89b-12d3-a456-426614174000';
  const longestCallbackData = `set_budget_cat:${id}:${sampleUuid}`;
  assert.ok(Buffer.byteLength(longestCallbackData, 'utf8') <= 64);
});

test('PendingBatch survives restart, stays isolated from getPendingExpense, and deletes cleanly', async () => {
  const now = Date.parse('2026-12-26T12:00:00.000Z');
  const backend = new FakeBotStateBackend(() => now);
  const store1 = new BotStateStore(() => now);

  const batchId = generateBatchId();
  assert.ok(Buffer.byteLength(`confirm_batch:${batchId}`, 'utf8') <= 64);

  const batch: PendingBatch = {
    id: batchId,
    chatId: 12345,
    createdAt: now,
    items: [
      {
        type: 'expense',
        title: 'Almoço',
        amount: 35,
        date: '2026-12-26',
        month: '2026-12',
        displayDate: '26/12/2026',
        categoryId: 'cat-food',
        categoryName: 'Alimentação',
        explanation: 'Refeição',
      },
      {
        type: 'expense',
        title: 'Uber',
        amount: 18,
        date: '2026-12-26',
        month: '2026-12',
        displayDate: '26/12/2026',
        categoryId: 'cat-transport',
        categoryName: 'Transporte',
        explanation: 'Corrida',
      },
    ],
  };

  await store1.savePendingBatch(backend, batch);

  // Simulated restart
  const store2 = new BotStateStore(() => now);
  assert.equal(await store2.getPendingExpense(backend, batchId), null);

  const recovered = await store2.getPendingBatch(backend, batchId);
  assert.ok(recovered);
  assert.equal(recovered.items.length, 2);
  assert.equal(recovered.items[0].title, 'Almoço');
  assert.equal(recovered.items[1].amount, 18);

  await store2.deletePendingBatch(backend, batchId);
  const store3 = new BotStateStore(() => now);
  assert.equal(await store3.getPendingBatch(backend, batchId), null);
});
