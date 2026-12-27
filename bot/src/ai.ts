import { GoogleGenAI, type Part } from '@google/genai';
import type { z } from 'zod';
import { config } from './config.js';
import type { CategoryItem } from './supabase.js';
import {
  PROMPT_REGISTRY,
  IntentResponseSchema,
  ExtractedTransactionResponseSchema,
  type ExtractedTransactionResponse,
  BinaryClassificationSchema,
  FinancialAnswerSchema,
  UnifiedAnalyzeResponseSchema,
  INTENT_JSON_SCHEMA,
  EXTRACTED_TX_JSON_SCHEMA,
  BINARY_CLASSIFICATION_JSON_SCHEMA,
  FINANCIAL_ANSWER_JSON_SCHEMA,
  UNIFIED_ANALYZE_JSON_SCHEMA,
  buildIntentPrompt,
  buildParseExpensePrompt,
  buildClassifyEmailPrompt,
  buildClassifyNotificationPrompt,
  buildAnswerQueryPrompt,
  buildUnifiedAnalyzePrompt,
} from './prompts.js';

export interface ExtractedTransaction {
  type: 'income' | 'expense';
  title: string;
  amount: number;
  date: string;        // "YYYY-MM-DD"
  month: string;       // "YYYY-MM"
  displayDate: string; // "DD/MM/YYYY"
  categoryId: string;
  categoryName: string;
  explanation: string;
  isCreditCard?: boolean;
}

export type ExtractedExpense = ExtractedTransaction;

export interface FinancialAnswer {
  fullText: string;
  speechText: string;
}

export interface UnifiedAnalysisResult {
  intent: 'QUERY' | 'EXPENSE' | 'BUDGET';
  month: string;
  transcription: string;
  budgetAmount?: number;
  budgetCategoryId?: string;
  budgetCategoryHint?: string;
  transactions: ExtractedTransaction[];
}

export interface AiGenerateRequest {
  model: string;
  systemInstruction: string;
  contents: Part[];
  responseJsonSchema: Record<string, unknown>;
  temperature: number;
}

export type AiGenerateFn = (req: AiGenerateRequest) => Promise<string>;

export interface AiServiceOptions {
  apiKey?: string;
  models?: string[];
  generateFn?: AiGenerateFn;
  retryDelayMs?: number;
}

function stripJsonFences(raw: string): string {
  return raw
    .replace(/^```json\s*/i, '')
    .replace(/^```\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function isTransientError(err: any): boolean {
  const msg = String(err?.message || '');
  const status = err?.status ?? err?.code;
  return (
    status === 503 ||
    msg.includes('503') ||
    msg.includes('high demand') ||
    msg.includes('UNAVAILABLE')
  );
}

function getCurrentMonth(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export function shiftYearMonth(yearMonth: string, deltaMonths: number): string {
  const [yearStr, monthStr] = yearMonth.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  if (!Number.isFinite(year) || !Number.isFinite(month)) return yearMonth;
  const d = new Date(Date.UTC(year, month - 1 + deltaMonths, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export function hasCreditCardHint(text?: string): boolean {
  if (!text) return false;
  if (/\bd[eé]bito\b/i.test(text)) return false;
  return /(?:\bno\s+cr[eé]dito\b|\bcart[aã]o\s+de\s+cr[eé]dito\b|\bcompra\s+no\s+cr[eé]dito\b|\bcr[eé]dito\s+[àa]\s+vista\b|\bcr[eé]dito\s+parcelado\b|\bpassei\s+no\s+cr[eé]dito\b|\bfatura\s+do\s+cart[aã]o\b)/i.test(
    text,
  );
}

export function findCreditCardCategory(expenseCategories: CategoryItem[]): CategoryItem | undefined {
  const normalize = (s: string) =>
    s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();

  const exact = expenseCategories.find((c) => {
    const n = normalize(c.name);
    return n === 'credito' || n === 'cartao de credito' || n === 'cartao';
  });
  if (exact) return exact;

  return expenseCategories.find((c) => {
    const n = normalize(c.name);
    return n.includes('credito') || n.includes('cartao');
  });
}

export class AiService {
  private client: GoogleGenAI | null = null;
  private readonly apiKey?: string;
  private readonly models: string[];
  private readonly customGenerateFn?: AiGenerateFn;
  private readonly retryDelayMs: number;

  constructor(options: AiServiceOptions = {}) {
    this.apiKey = options.apiKey;
    this.models = options.models && options.models.length > 0 ? options.models : config.geminiModels;
    this.customGenerateFn = options.generateFn;
    this.retryDelayMs = options.retryDelayMs ?? 1200;

    const resolvedKey = this.apiKey ?? config.geminiApiKey;
    if (!this.customGenerateFn && resolvedKey) {
      this.client = new GoogleGenAI({ apiKey: resolvedKey });
    }
  }

  private getClient(): GoogleGenAI {
    if (!this.client) {
      const resolvedKey = this.apiKey ?? config.geminiApiKey;
      if (!resolvedKey) {
        throw new Error('Chave GEMINI_API_KEY não informada no .env');
      }
      this.client = new GoogleGenAI({ apiKey: resolvedKey });
    }
    return this.client;
  }

  private async callModel(req: AiGenerateRequest): Promise<string> {
    if (this.customGenerateFn) {
      return this.customGenerateFn(req);
    }

    const client = this.getClient();
    const response = await client.models.generateContent({
      model: req.model,
      contents: req.contents,
      config: {
        systemInstruction: req.systemInstruction,
        responseMimeType: 'application/json',
        responseJsonSchema: req.responseJsonSchema,
        temperature: req.temperature,
      },
    });
    return (response.text ?? '').trim();
  }

  private async generateStructured<T>(params: {
    promptId: string;
    systemInstruction: string;
    contents: Part[];
    responseJsonSchema: Record<string, unknown>;
    schema: z.ZodType<T>;
    temperature?: number;
  }): Promise<T> {
    const temperature = params.temperature ?? 0.1;
    let lastError: unknown = null;

    for (const model of this.models) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const rawText = await this.callModel({
            model,
            systemInstruction: params.systemInstruction,
            contents: params.contents,
            responseJsonSchema: params.responseJsonSchema,
            temperature,
          });

          if (!rawText) {
            throw new Error('Resposta vazia do modelo');
          }

          const cleanJson = stripJsonFences(rawText);
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(cleanJson);
          } catch (parseErr: any) {
            throw new Error(`JSON inválido: ${parseErr?.message || parseErr}`);
          }

          const validated = params.schema.safeParse(parsedJson);
          if (!validated.success) {
            const summary = validated.error.issues
              .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
              .join('; ');
            throw new Error(`Schema inválido (${summary})`);
          }

          return validated.data;
        } catch (err: any) {
          lastError = err;
          if (attempt === 0 && isTransientError(err)) {
            console.warn(`[IA:${params.promptId}] Modelo ${model} ocupado (503). Aguardando para retry...`);
            if (this.retryDelayMs > 0) {
              await new Promise((r) => setTimeout(r, this.retryDelayMs));
            }
            continue;
          }
          console.warn(`[IA:${params.promptId}] Falha no modelo ${model}: ${err?.message || err}. Tentando próximo...`);
          break;
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Nenhum modelo Gemini respondeu com sucesso.');
  }

  private normalizeTransaction(
    parsed: ExtractedTransactionResponse,
    params: {
      todayStr: string;
      categories: CategoryItem[];
      incomeCategories: CategoryItem[];
      expenseCategories: CategoryItem[];
      forceCreditHint?: boolean;
    },
  ): ExtractedTransaction {
    const isIncome = parsed.type === 'income';
    const targetPool = isIncome ? params.incomeCategories : params.expenseCategories;

    let matchedCategory = targetPool.find((c) => c.id === parsed.categoryId);
    if (!matchedCategory) {
      matchedCategory =
        targetPool[0] ||
        params.categories.find((c) => c.id === parsed.categoryId) ||
        params.categories[0];
    }

    const isValidDate = /^\d{4}-\d{2}-\d{2}$/.test(parsed.date);
    const dateStr = isValidDate ? parsed.date : params.todayStr;
    const [year, month, day] = dateStr.split('-');
    const dateMonth = `${year}-${month}`;
    const derivedDisplayDate = `${day}/${month}/${year}`;
    const rawAmount = Number(parsed.amount);
    const normalizedAmount = Number.isFinite(rawAmount) ? Math.abs(rawAmount) : 0;

    const isCreditCard = !isIncome && Boolean(parsed.isCreditCard || params.forceCreditHint);
    if (isCreditCard) {
      const creditCategory = findCreditCardCategory(params.expenseCategories);
      if (creditCategory) {
        matchedCategory = creditCategory;
      }
    }
    let resolvedMonth = isValidDate && /^\d{4}-\d{2}$/.test(parsed.month) ? parsed.month : dateMonth;
    if (isCreditCard && resolvedMonth <= dateMonth) {
      resolvedMonth = shiftYearMonth(dateMonth, 1);
    }

    return {
      type: isIncome ? 'income' : 'expense',
      title: parsed.title.trim() || (isIncome ? 'Receita' : 'Despesa'),
      amount: normalizedAmount,
      date: dateStr,
      month: resolvedMonth,
      displayDate: isValidDate && /^\d{2}\/\d{2}\/\d{4}$/.test(parsed.displayDate)
        ? parsed.displayDate
        : derivedDisplayDate,
      categoryId: matchedCategory ? matchedCategory.id : (params.categories[0]?.id || ''),
      categoryName: matchedCategory ? matchedCategory.name : (params.categories[0]?.name || 'Geral'),
      explanation: parsed.explanation || '',
      isCreditCard,
    };
  }

  async parseExpense(params: {
    textPrompt?: string;
    mediaBuffer?: Buffer;
    mimeType?: string;
    categories: CategoryItem[];
    fallbackDate?: Date;
  }): Promise<ExtractedTransaction> {
    const today = params.fallbackDate || new Date();
    const todayStr = today.toISOString().split('T')[0]; // "YYYY-MM-DD"

    const incomeCategories = params.categories.filter((c) => c.type === 'income');
    const expenseCategories = params.categories.filter((c) => c.type === 'expense');

    const { systemInstruction, userText } = buildParseExpensePrompt({
      todayStr,
      incomeCategories,
      expenseCategories,
      textPrompt: params.textPrompt,
    });

    const contents: Part[] = [];
    if (userText) {
      contents.push({ text: userText });
    }
    if (params.mediaBuffer && params.mimeType) {
      contents.push({
        inlineData: {
          data: params.mediaBuffer.toString('base64'),
          mimeType: params.mimeType,
        },
      });
    }
    if (contents.length === 0) {
      contents.push({ text: 'Analise a entrada financeira.' });
    }

    const parsed = await this.generateStructured({
      promptId: PROMPT_REGISTRY.txExtract.id,
      systemInstruction,
      contents,
      responseJsonSchema: EXTRACTED_TX_JSON_SCHEMA,
      schema: ExtractedTransactionResponseSchema,
      temperature: 0.1,
    });

    return this.normalizeTransaction(parsed, {
      todayStr,
      categories: params.categories,
      incomeCategories,
      expenseCategories,
      forceCreditHint: hasCreditCardHint(params.textPrompt),
    });
  }

  /**
   * Análise unificada em 1 única chamada ao Gemini:
   * classifica intenção (QUERY | BUDGET | EXPENSE) e já extrai orçamento
   * ou 1+ transações financeiras com as categorias reais do usuário.
   */
  async analyzeUserMessage(params: {
    textPrompt?: string;
    mediaBuffer?: Buffer;
    mimeType?: string;
    categories: CategoryItem[];
    fallbackDate?: Date;
  }): Promise<UnifiedAnalysisResult> {
    const today = params.fallbackDate || new Date();
    const todayStr = today.toISOString().split('T')[0];
    const currentMonth = getCurrentMonth(today);

    const incomeCategories = params.categories.filter((c) => c.type === 'income');
    const expenseCategories = params.categories.filter((c) => c.type === 'expense');

    const { systemInstruction, userText } = buildUnifiedAnalyzePrompt({
      todayStr,
      currentMonth,
      incomeCategories,
      expenseCategories,
      textPrompt: params.textPrompt,
    });

    const contents: Part[] = [];
    if (userText) {
      contents.push({ text: userText });
    }
    if (params.mediaBuffer && params.mimeType) {
      contents.push({
        inlineData: {
          data: params.mediaBuffer.toString('base64'),
          mimeType: params.mimeType,
        },
      });
    }
    if (contents.length === 0) {
      contents.push({ text: 'Analise a mensagem financeira.' });
    }

    const parsed = await this.generateStructured({
      promptId: PROMPT_REGISTRY.unifiedAnalyze.id,
      systemInstruction,
      contents,
      responseJsonSchema: UNIFIED_ANALYZE_JSON_SCHEMA,
      schema: UnifiedAnalyzeResponseSchema,
      temperature: 0.1,
    });

    const resolvedMonth = parsed.month || currentMonth;
    const rawList = Array.isArray(parsed.transactions) ? parsed.transactions : [];
    const singleCreditHint =
      rawList.length === 1 && hasCreditCardHint(params.textPrompt || parsed.transcription || '');
    const normalizedAll = rawList.map((item) =>
      this.normalizeTransaction(item, {
        todayStr,
        categories: params.categories,
        incomeCategories,
        expenseCategories,
        forceCreditHint: singleCreditHint,
      })
    );
    const transactions =
      normalizedAll.length > 1
        ? normalizedAll.filter((tx) => tx.amount > 0)
        : normalizedAll;

    const matchedBudgetCat =
      parsed.intent === 'BUDGET' && parsed.budgetCategoryId
        ? params.categories.find((c) => c.id === parsed.budgetCategoryId)
        : undefined;

    return {
      intent: parsed.intent,
      month: resolvedMonth,
      transcription: parsed.transcription || params.textPrompt || '',
      budgetAmount:
        parsed.intent === 'BUDGET' && typeof parsed.budgetAmount === 'number' && parsed.budgetAmount > 0
          ? parsed.budgetAmount
          : undefined,
      budgetCategoryId: matchedBudgetCat?.id,
      budgetCategoryHint:
        parsed.intent === 'BUDGET'
          ? (parsed.budgetCategoryHint || matchedBudgetCat?.name || undefined)
          : undefined,
      transactions: parsed.intent === 'EXPENSE' ? transactions : [],
    };
  }

  /**
   * Decide se um e-mail (ex: Mercado Pago) descreve uma transação financeira real
   * (compra, pagamento, PIX enviado/recebido, transferência) ou se é marketing/aviso genérico.
   */
  async classifyEmail(params: {
    subject: string;
    body: string;
  }): Promise<{ isTransaction: boolean; reason: string }> {
    const { systemInstruction, userText } = buildClassifyEmailPrompt(params);

    try {
      const parsed = await this.generateStructured({
        promptId: PROMPT_REGISTRY.emailFilter.id,
        systemInstruction,
        contents: [{ text: userText }],
        responseJsonSchema: BINARY_CLASSIFICATION_JSON_SCHEMA,
        schema: BinaryClassificationSchema,
        temperature: 0,
      });
      return { isTransaction: parsed.isTransaction === true, reason: parsed.reason || '' };
    } catch (err: any) {
      console.warn('[IA] Falha ao classificar e-mail:', err?.message || err);
      return { isTransaction: false, reason: 'falha na classificação' };
    }
  }

  /**
   * Decide se uma notificação push do celular (ex: PicPay, Nubank, etc.)
   * descreve uma transação financeira real (compra no cartão, pagamento, Pix, etc.)
   * ou se é propaganda/aviso genérico.
   */
  async classifyNotification(params: {
    app?: string;
    title: string;
    text: string;
  }): Promise<{ isTransaction: boolean; reason: string }> {
    const { systemInstruction, userText } = buildClassifyNotificationPrompt(params);

    try {
      const parsed = await this.generateStructured({
        promptId: PROMPT_REGISTRY.notifFilter.id,
        systemInstruction,
        contents: [{ text: userText }],
        responseJsonSchema: BINARY_CLASSIFICATION_JSON_SCHEMA,
        schema: BinaryClassificationSchema,
        temperature: 0,
      });
      return { isTransaction: parsed.isTransaction === true, reason: parsed.reason || '' };
    } catch (err: any) {
      console.warn('[IA] Falha ao classificar notificação:', err?.message || err);
      return { isTransaction: false, reason: 'falha na classificação' };
    }
  }

  async detectIntent(params: {
    textPrompt?: string;
    mediaBuffer?: Buffer;
    mimeType?: string;
  }): Promise<{
    intent: 'QUERY' | 'EXPENSE' | 'BUDGET';
    month?: string;
    transcription?: string;
    budgetAmount?: number;
    categoryHint?: string;
  }> {
    const currentMonth = getCurrentMonth();
    const { systemInstruction, userText } = buildIntentPrompt({
      currentMonth,
      textPrompt: params.textPrompt,
    });

    const contents: Part[] = [];
    if (userText) {
      contents.push({ text: userText });
    }
    if (params.mediaBuffer && params.mimeType) {
      contents.push({
        inlineData: {
          data: params.mediaBuffer.toString('base64'),
          mimeType: params.mimeType,
        },
      });
    }
    if (contents.length === 0) {
      contents.push({ text: 'Classifique a intenção.' });
    }

    try {
      const parsed = await this.generateStructured({
        promptId: PROMPT_REGISTRY.intentDetect.id,
        systemInstruction,
        contents,
        responseJsonSchema: INTENT_JSON_SCHEMA,
        schema: IntentResponseSchema,
        temperature: 0,
      });

      const budgetAmt =
        parsed.intent === 'BUDGET' && typeof parsed.budgetAmount === 'number' && parsed.budgetAmount > 0
          ? parsed.budgetAmount
          : undefined;

      return {
        intent: parsed.intent,
        month: parsed.month || currentMonth,
        transcription: parsed.transcription || params.textPrompt || '',
        budgetAmount: budgetAmt,
        categoryHint: parsed.intent === 'BUDGET' ? (parsed.categoryHint || undefined) : undefined,
      };
    } catch {
      // Se falhar a detecção, considera gasto por padrão
      return { intent: 'EXPENSE', month: currentMonth };
    }
  }

  async answerFinancialQuery(params: {
    question: string;
    budgetSummary: unknown;
  }): Promise<FinancialAnswer> {
    const { systemInstruction, userText } = buildAnswerQueryPrompt(params);

    try {
      const parsed = await this.generateStructured({
        promptId: PROMPT_REGISTRY.queryAnswer.id,
        systemInstruction,
        contents: [{ text: userText }],
        responseJsonSchema: FINANCIAL_ANSWER_JSON_SCHEMA,
        schema: FinancialAnswerSchema,
        temperature: 0.2,
      });

      return {
        fullText: parsed.fullText,
        speechText: parsed.speechText,
      };
    } catch {
      return {
        fullText: 'Aqui está o resumo das suas contas no mês.',
        speechText: 'Consultei seus dados no sistema.',
      };
    }
  }
}
