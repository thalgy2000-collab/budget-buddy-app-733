export type BudgetStatus = 'no_budget' | 'ok' | 'warning' | 'exceeded';

export interface BudgetCategoryRaw {
  categoryId: string;
  categoryName: string;
  type: string;
  planned: number;
  actual: number;
  notes: string | null;
  paid: boolean | null;
  subItems: any[];
}

export interface BudgetCategorySummary extends BudgetCategoryRaw {
  remaining: number;
  percentUsed: number | null;
  status: BudgetStatus;
}

export interface TopExpenseItem {
  categoryName: string;
  actual: number;
  planned: number;
  remaining: number;
  percentUsed: number | null;
}

export interface EnrichedMonthBudgetSummary {
  month: string;
  incomes: BudgetCategorySummary[];
  expenses: BudgetCategorySummary[];
  totals: {
    plannedIncome: number;
    actualIncome: number;
    plannedExpense: number;
    actualExpense: number;
    actualBalance: number;
    plannedBalance: number;
    remainingExpenseBudget: number;
    expenseBudgetPercentUsed: number | null;
  };
  topExpenses: TopExpenseItem[];
  allCategories: any[];
}

export function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export function formatBrl(value: number): string {
  return new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' }).format(value);
}

export function computeCategoryMetrics(
  planned: number,
  actual: number,
): { remaining: number; percentUsed: number | null; status: BudgetStatus } {
  const safePlanned = Number.isFinite(planned) ? planned : 0;
  const safeActual = Number.isFinite(actual) ? actual : 0;
  const remaining = roundCurrency(safePlanned - safeActual);

  if (safePlanned <= 0) {
    return { remaining, percentUsed: null, status: 'no_budget' };
  }

  const percentUsed = Math.round((safeActual / safePlanned) * 100);
  if (safeActual > safePlanned) {
    return { remaining, percentUsed, status: 'exceeded' };
  }
  if (percentUsed >= 80) {
    return { remaining, percentUsed, status: 'warning' };
  }
  return { remaining, percentUsed, status: 'ok' };
}

export function enrichMonthBudgetSummary(raw: {
  month: string;
  incomes: BudgetCategoryRaw[];
  expenses: BudgetCategoryRaw[];
  allCategories: any[];
}): EnrichedMonthBudgetSummary {
  const enrichItem = (item: BudgetCategoryRaw): BudgetCategorySummary => {
    const metrics = computeCategoryMetrics(item.planned, item.actual);
    return {
      ...item,
      planned: roundCurrency(item.planned),
      actual: roundCurrency(item.actual),
      ...metrics,
    };
  };

  const incomes = raw.incomes.map(enrichItem);
  const expenses = raw.expenses.map(enrichItem);

  const plannedIncome = roundCurrency(incomes.reduce((acc, i) => acc + i.planned, 0));
  const actualIncome = roundCurrency(incomes.reduce((acc, i) => acc + i.actual, 0));
  const plannedExpense = roundCurrency(expenses.reduce((acc, e) => acc + e.planned, 0));
  const actualExpense = roundCurrency(expenses.reduce((acc, e) => acc + e.actual, 0));

  const topExpenses: TopExpenseItem[] = expenses
    .filter((e) => e.actual > 0)
    .sort((a, b) => b.actual - a.actual)
    .slice(0, 5)
    .map((e) => ({
      categoryName: e.categoryName,
      actual: e.actual,
      planned: e.planned,
      remaining: e.remaining,
      percentUsed: e.percentUsed,
    }));

  return {
    month: raw.month,
    incomes,
    expenses,
    totals: {
      plannedIncome,
      actualIncome,
      plannedExpense,
      actualExpense,
      actualBalance: roundCurrency(actualIncome - actualExpense),
      plannedBalance: roundCurrency(plannedIncome - plannedExpense),
      remainingExpenseBudget: roundCurrency(plannedExpense - actualExpense),
      expenseBudgetPercentUsed:
        plannedExpense > 0 ? Math.round((actualExpense / plannedExpense) * 100) : null,
    },
    topExpenses,
    allCategories: raw.allCategories,
  };
}

export function formatBudgetAlert(params: {
  type: 'income' | 'expense';
  planned?: number;
  actual?: number;
  categoryName: string;
}): string {
  if (params.type !== 'expense' || !params.planned || params.planned <= 0 || params.actual === undefined) {
    return '';
  }

  const { remaining, percentUsed, status } = computeCategoryMetrics(params.planned, params.actual);
  if (status === 'exceeded') {
    const over = roundCurrency(params.actual - params.planned);
    return `\n🚨 *Orçamento estourado!* Você passou *${formatBrl(over)}* do planejado (${percentUsed}% de ${formatBrl(params.planned)}).`;
  }
  if (status === 'warning') {
    return `\n⚠️ *Atenção:* você já usou *${percentUsed}%* do orçamento de ${params.categoryName} (restam *${formatBrl(remaining)}* de ${formatBrl(params.planned)}).`;
  }
  return `\n🎯 *Restante no orçamento:* ${formatBrl(remaining)} (${percentUsed}% usado de ${formatBrl(params.planned)}).`;
}
