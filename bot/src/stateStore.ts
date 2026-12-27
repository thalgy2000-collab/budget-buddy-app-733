import crypto from 'crypto';
import type { ExtractedExpense } from './ai.js';

export interface PendingTransaction extends ExtractedExpense {
  id: string;
  chatId: number;
  createdAt: number;
}

export interface PendingBudget {
  id: string;
  chatId: number;
  categoryId: string;
  categoryName: string;
  amount: number;
  month: string;
  createdAt: number;
}

export interface PendingBatch {
  id: string;
  chatId: number;
  items: ExtractedExpense[];
  createdAt: number;
}

export type ProcessedEventSource = 'email' | 'notification';

export interface BotStateBackend {
  upsertPendingAction(params: {
    id: string;
    chatId: number;
    actionType: 'expense' | 'budget';
    payload: Record<string, unknown>;
    expiresAt: string;
  }): Promise<boolean>;
  getPendingAction(params: {
    id: string;
    actionType: 'expense' | 'budget';
  }): Promise<{
    id: string;
    chatId: number;
    payload: Record<string, unknown>;
    expiresAt: string;
    createdAt: string;
  } | null>;
  deletePendingAction(id: string): Promise<void>;
  deleteExpiredPendingActions(nowIso: string): Promise<void>;
  getProcessedEvent(params: {
    source: ProcessedEventSource;
    eventKey: string;
  }): Promise<{ createdAt: string } | null>;
  upsertProcessedEvent(params: {
    source: ProcessedEventSource;
    eventKey: string;
    createdAt: string;
  }): Promise<boolean>;
  deleteOldProcessedEvents(cutoffIso: string): Promise<void>;
  getBotPreference(chatId: number): Promise<{ voiceId: string } | null>;
  upsertBotPreference(chatId: number, voiceId: string): Promise<boolean>;
}

export const PENDING_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const NOTIFICATION_DEDUP_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const PROCESSED_EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

/**
 * Generates an 8-character hex ID so Telegram callback_data stays <= 64 bytes
 * even when combined with prefixes like `set_budget_cat:` and a 36-char UUID.
 */
export function generateActionId(): string {
  return crypto.randomBytes(4).toString('hex');
}

export function generateBatchId(): string {
  return `b_${generateActionId()}`;
}

export function hashNotificationEvent(app: string, title: string, text: string): string {
  return crypto
    .createHash('sha256')
    .update(`${app}:${title}:${text}`)
    .digest('hex');
}

export class BotStateStore {
  private pendingExpenses = new Map<string, PendingTransaction>();
  private pendingBatches = new Map<string, PendingBatch>();
  private pendingBudgets = new Map<string, PendingBudget>();
  private processedEmails = new Map<string, number>();
  private recentNotifications = new Map<string, number>();
  private userVoices = new Map<number, string>();
  private nowFn: () => number;

  constructor(nowFn: () => number = () => Date.now()) {
    this.nowFn = nowFn;
  }

  // ---------------- PENDING EXPENSES ----------------

  async savePendingExpense(backend: BotStateBackend | null, exp: PendingTransaction): Promise<void> {
    this.pendingExpenses.set(exp.id, { ...exp });
    if (!backend) return;

    const expiresAt = new Date(exp.createdAt + PENDING_TTL_MS).toISOString();
    try {
      await backend.upsertPendingAction({
        id: exp.id,
        chatId: exp.chatId,
        actionType: 'expense',
        payload: { ...exp } as unknown as Record<string, unknown>,
        expiresAt,
      });
    } catch (err: any) {
      console.warn('[StateStore] Falha ao persistir despesa pendente (mantida em memória):', err?.message || err);
    }
  }

  async getPendingExpense(backend: BotStateBackend | null, id: string): Promise<PendingTransaction | null> {
    const now = this.nowFn();
    const cached = this.pendingExpenses.get(id);
    if (cached) {
      if (now - cached.createdAt < PENDING_TTL_MS) {
        return cached;
      }
      this.pendingExpenses.delete(id);
      if (backend) {
        try {
          await backend.deletePendingAction(id);
        } catch (err: any) {
          console.warn('[StateStore] Falha ao remover despesa expirada:', err?.message || err);
        }
      }
      return null;
    }

    if (!backend) return null;

    try {
      const row = await backend.getPendingAction({ id, actionType: 'expense' });
      if (!row) return null;

      const expiresMs = Date.parse(row.expiresAt);
      if (!Number.isNaN(expiresMs) && expiresMs <= now) {
        await backend.deletePendingAction(id).catch(() => {});
        return null;
      }

      const payload = row.payload as Record<string, unknown>;
      if (payload?.__kind === 'batch') {
        return null;
      }
      const typedPayload = payload as unknown as PendingTransaction;
      const createdAtMs = typeof typedPayload.createdAt === 'number'
        ? typedPayload.createdAt
        : (Date.parse(row.createdAt) || now);

      const hydrated: PendingTransaction = {
        ...typedPayload,
        id: row.id,
        chatId: row.chatId,
        createdAt: createdAtMs,
      };
      this.pendingExpenses.set(id, hydrated);
      return hydrated;
    } catch (err: any) {
      console.warn('[StateStore] Falha ao buscar despesa pendente no banco:', err?.message || err);
      return null;
    }
  }

  async deletePendingExpense(backend: BotStateBackend | null, id: string): Promise<void> {
    this.pendingExpenses.delete(id);
    if (!backend) return;

    try {
      await backend.deletePendingAction(id);
    } catch (err: any) {
      console.warn('[StateStore] Falha ao excluir despesa pendente do banco:', err?.message || err);
    }
  }

  // ---------------- PENDING BATCHES (múltiplas transações na mesma msg/áudio) ----------------

  async savePendingBatch(backend: BotStateBackend | null, batch: PendingBatch): Promise<void> {
    this.pendingBatches.set(batch.id, {
      ...batch,
      items: batch.items.map((item) => ({ ...item })),
    });
    if (!backend) return;

    const expiresAt = new Date(batch.createdAt + PENDING_TTL_MS).toISOString();
    try {
      await backend.upsertPendingAction({
        id: batch.id,
        chatId: batch.chatId,
        actionType: 'expense',
        payload: {
          ...batch,
          items: batch.items.map((item) => ({ ...item })),
          __kind: 'batch',
        } as unknown as Record<string, unknown>,
        expiresAt,
      });
    } catch (err: any) {
      console.warn('[StateStore] Falha ao persistir lote pendente (mantido em memória):', err?.message || err);
    }
  }

  async getPendingBatch(backend: BotStateBackend | null, id: string): Promise<PendingBatch | null> {
    const now = this.nowFn();
    const cached = this.pendingBatches.get(id);
    if (cached) {
      if (now - cached.createdAt < PENDING_TTL_MS) {
        return cached;
      }
      this.pendingBatches.delete(id);
      if (backend) {
        try {
          await backend.deletePendingAction(id);
        } catch (err: any) {
          console.warn('[StateStore] Falha ao remover lote expirado:', err?.message || err);
        }
      }
      return null;
    }

    if (!backend) return null;

    try {
      const row = await backend.getPendingAction({ id, actionType: 'expense' });
      if (!row) return null;

      const expiresMs = Date.parse(row.expiresAt);
      if (!Number.isNaN(expiresMs) && expiresMs <= now) {
        await backend.deletePendingAction(id).catch(() => {});
        return null;
      }

      const payload = row.payload as Record<string, unknown>;
      if (payload?.__kind !== 'batch' || !Array.isArray(payload.items)) {
        return null;
      }

      const createdAtMs = typeof payload.createdAt === 'number'
        ? payload.createdAt
        : (Date.parse(row.createdAt) || now);

      const hydrated: PendingBatch = {
        id: row.id,
        chatId: row.chatId,
        items: payload.items as ExtractedExpense[],
        createdAt: createdAtMs,
      };
      this.pendingBatches.set(id, hydrated);
      return hydrated;
    } catch (err: any) {
      console.warn('[StateStore] Falha ao buscar lote pendente no banco:', err?.message || err);
      return null;
    }
  }

  async deletePendingBatch(backend: BotStateBackend | null, id: string): Promise<void> {
    this.pendingBatches.delete(id);
    if (!backend) return;

    try {
      await backend.deletePendingAction(id);
    } catch (err: any) {
      console.warn('[StateStore] Falha ao excluir lote pendente do banco:', err?.message || err);
    }
  }

  // ---------------- PENDING BUDGETS ----------------

  async savePendingBudget(backend: BotStateBackend | null, bud: PendingBudget): Promise<void> {
    this.pendingBudgets.set(bud.id, { ...bud });
    if (!backend) return;

    const expiresAt = new Date(bud.createdAt + PENDING_TTL_MS).toISOString();
    try {
      await backend.upsertPendingAction({
        id: bud.id,
        chatId: bud.chatId,
        actionType: 'budget',
        payload: { ...bud } as unknown as Record<string, unknown>,
        expiresAt,
      });
    } catch (err: any) {
      console.warn('[StateStore] Falha ao persistir orçamento pendente (mantido em memória):', err?.message || err);
    }
  }

  async getPendingBudget(backend: BotStateBackend | null, id: string): Promise<PendingBudget | null> {
    const now = this.nowFn();
    const cached = this.pendingBudgets.get(id);
    if (cached) {
      if (now - cached.createdAt < PENDING_TTL_MS) {
        return cached;
      }
      this.pendingBudgets.delete(id);
      if (backend) {
        try {
          await backend.deletePendingAction(id);
        } catch (err: any) {
          console.warn('[StateStore] Falha ao remover orçamento expirado:', err?.message || err);
        }
      }
      return null;
    }

    if (!backend) return null;

    try {
      const row = await backend.getPendingAction({ id, actionType: 'budget' });
      if (!row) return null;

      const expiresMs = Date.parse(row.expiresAt);
      if (!Number.isNaN(expiresMs) && expiresMs <= now) {
        await backend.deletePendingAction(id).catch(() => {});
        return null;
      }

      const payload = row.payload as unknown as PendingBudget;
      const createdAtMs = typeof payload.createdAt === 'number'
        ? payload.createdAt
        : (Date.parse(row.createdAt) || now);

      const hydrated: PendingBudget = {
        ...payload,
        id: row.id,
        chatId: row.chatId,
        createdAt: createdAtMs,
      };
      this.pendingBudgets.set(id, hydrated);
      return hydrated;
    } catch (err: any) {
      console.warn('[StateStore] Falha ao buscar orçamento pendente no banco:', err?.message || err);
      return null;
    }
  }

  async deletePendingBudget(backend: BotStateBackend | null, id: string): Promise<void> {
    this.pendingBudgets.delete(id);
    if (!backend) return;

    try {
      await backend.deletePendingAction(id);
    } catch (err: any) {
      console.warn('[StateStore] Falha ao excluir orçamento pendente do banco:', err?.message || err);
    }
  }

  // ---------------- EMAIL DEDUPLICATION ----------------

  async isEmailProcessed(backend: BotStateBackend | null, messageId: string): Promise<boolean> {
    if (!messageId) return false;
    if (this.processedEmails.has(messageId)) {
      return true;
    }
    if (!backend) return false;

    try {
      const row = await backend.getProcessedEvent({ source: 'email', eventKey: messageId });
      if (row) {
        const createdMs = Date.parse(row.createdAt) || this.nowFn();
        this.processedEmails.set(messageId, createdMs);
        return true;
      }
      return false;
    } catch (err: any) {
      console.warn('[StateStore] Falha ao consultar e-mail processado no banco:', err?.message || err);
      return false;
    }
  }

  async markEmailProcessed(backend: BotStateBackend | null, messageId: string): Promise<void> {
    if (!messageId) return;
    const now = this.nowFn();
    this.processedEmails.set(messageId, now);
    if (!backend) return;

    try {
      await backend.upsertProcessedEvent({
        source: 'email',
        eventKey: messageId,
        createdAt: new Date(now).toISOString(),
      });
    } catch (err: any) {
      console.warn('[StateStore] Falha ao registrar e-mail processado no banco:', err?.message || err);
    }
  }

  // ---------------- NOTIFICATION DEDUPLICATION ----------------

  async isNotificationDuplicate(
    backend: BotStateBackend | null,
    app: string,
    title: string,
    text: string,
  ): Promise<boolean> {
    const hashKey = hashNotificationEvent(app, title, text);
    const now = this.nowFn();

    const cachedTime = this.recentNotifications.get(hashKey);
    if (cachedTime !== undefined && now - cachedTime < NOTIFICATION_DEDUP_WINDOW_MS) {
      return true;
    }

    if (!backend) return false;

    try {
      const row = await backend.getProcessedEvent({ source: 'notification', eventKey: hashKey });
      if (row) {
        const createdMs = Date.parse(row.createdAt);
        if (!Number.isNaN(createdMs) && now - createdMs < NOTIFICATION_DEDUP_WINDOW_MS) {
          this.recentNotifications.set(hashKey, createdMs);
          return true;
        }
      }
      return false;
    } catch (err: any) {
      console.warn('[StateStore] Falha ao consultar notificação recente no banco:', err?.message || err);
      return false;
    }
  }

  async markNotificationProcessed(
    backend: BotStateBackend | null,
    app: string,
    title: string,
    text: string,
  ): Promise<void> {
    const hashKey = hashNotificationEvent(app, title, text);
    const now = this.nowFn();
    this.recentNotifications.set(hashKey, now);
    if (!backend) return;

    try {
      await backend.upsertProcessedEvent({
        source: 'notification',
        eventKey: hashKey,
        createdAt: new Date(now).toISOString(),
      });
    } catch (err: any) {
      console.warn('[StateStore] Falha ao registrar notificação processada no banco:', err?.message || err);
    }
  }

  // ---------------- VOICE PREFERENCES ----------------

  async getVoice(backend: BotStateBackend | null, chatId: number, defaultVoice: string): Promise<string> {
    const cached = this.userVoices.get(chatId);
    if (cached) return cached;
    if (!backend) return defaultVoice;

    try {
      const pref = await backend.getBotPreference(chatId);
      if (pref?.voiceId) {
        this.userVoices.set(chatId, pref.voiceId);
        return pref.voiceId;
      }
    } catch (err: any) {
      console.warn('[StateStore] Falha ao carregar preferência de voz do banco:', err?.message || err);
    }
    return defaultVoice;
  }

  async setVoice(backend: BotStateBackend | null, chatId: number, voiceId: string): Promise<void> {
    this.userVoices.set(chatId, voiceId);
    if (!backend) return;

    try {
      await backend.upsertBotPreference(chatId, voiceId);
    } catch (err: any) {
      console.warn('[StateStore] Falha ao persistir preferência de voz no banco:', err?.message || err);
    }
  }

  // ---------------- CLEANUP ----------------

  async cleanup(backends: BotStateBackend[]): Promise<void> {
    const now = this.nowFn();
    const cutoffEvents = now - PROCESSED_EVENT_RETENTION_MS;

    for (const [id, exp] of this.pendingExpenses.entries()) {
      if (now - exp.createdAt >= PENDING_TTL_MS) {
        this.pendingExpenses.delete(id);
      }
    }
    for (const [id, batch] of this.pendingBatches.entries()) {
      if (now - batch.createdAt >= PENDING_TTL_MS) {
        this.pendingBatches.delete(id);
      }
    }
    for (const [id, bud] of this.pendingBudgets.entries()) {
      if (now - bud.createdAt >= PENDING_TTL_MS) {
        this.pendingBudgets.delete(id);
      }
    }
    for (const [key, time] of this.recentNotifications.entries()) {
      if (now - time >= NOTIFICATION_DEDUP_WINDOW_MS) {
        this.recentNotifications.delete(key);
      }
    }
    for (const [msgId, time] of this.processedEmails.entries()) {
      if (time < cutoffEvents) {
        this.processedEmails.delete(msgId);
      }
    }

    const nowIso = new Date(now).toISOString();
    const cutoffIso = new Date(cutoffEvents).toISOString();

    for (const backend of backends) {
      try {
        await backend.deleteExpiredPendingActions(nowIso);
        await backend.deleteOldProcessedEvents(cutoffIso);
      } catch (err: any) {
        console.warn('[StateStore] Falha durante limpeza periódica no banco:', err?.message || err);
      }
    }
  }
}
