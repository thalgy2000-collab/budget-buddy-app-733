import test from 'node:test';
import assert from 'node:assert/strict';
import {
  roundCurrency,
  computeCategoryMetrics,
  enrichMonthBudgetSummary,
  formatBudgetAlert,
} from './budgetAnalytics.js';

test('roundCurrency avoids floating-point drift', () => {
  assert.equal(roundCurrency(0.1 + 0.2), 0.3);
  assert.equal(roundCurrency(19.999), 20);
  assert.equal(roundCurrency(-15.555), -15.55);
});

test('computeCategoryMetrics handles no_budget, ok, warning (>=80%), and exceeded (>100%)', () => {
  assert.deepEqual(computeCategoryMetrics(0, 50), {
    remaining: -50,
    percentUsed: null,
    status: 'no_budget',
  });
  assert.deepEqual(computeCategoryMetrics(200, 100), {
    remaining: 100,
    percentUsed: 50,
    status: 'ok',
  });
  assert.deepEqual(computeCategoryMetrics(200, 160), {
    remaining: 40,
    percentUsed: 80,
    status: 'warning',
  });
  assert.deepEqual(computeCategoryMetrics(200, 235.5), {
    remaining: -35.5,
    percentUsed: 118,
    status: 'exceeded',
  });
});

test('enrichMonthBudgetSummary computes exact totals, remaining, and sorted topExpenses', () => {
  const enriched = enrichMonthBudgetSummary({
    month: '2026-12',
    incomes: [
      {
        categoryId: 'inc-1',
        categoryName: 'Salário',
        type: 'income',
        planned: 5000,
        actual: 5000,
        notes: null,
        paid: true,
        subItems: [],
      },
    ],
    expenses: [
      {
        categoryId: 'exp-1',
        categoryName: 'Alimentação',
        type: 'expense',
        planned: 800,
        actual: 700.1,
        notes: null,
        paid: false,
        subItems: [],
      },
      {
        categoryId: 'exp-2',
        categoryName: 'Moradia',
        type: 'expense',
        planned: 1500,
        actual: 1500,
        notes: null,
        paid: true,
        subItems: [],
      },
      {
        categoryId: 'exp-3',
        categoryName: 'Transporte',
        type: 'expense',
        planned: 300,
        actual: 340.2,
        notes: null,
        paid: false,
        subItems: [],
      },
      {
        categoryId: 'exp-4',
        categoryName: 'Lazer',
        type: 'expense',
        planned: 200,
        actual: 0,
        notes: null,
        paid: false,
        subItems: [],
      },
    ],
    allCategories: [],
  });

  assert.equal(enriched.totals.plannedIncome, 5000);
  assert.equal(enriched.totals.actualIncome, 5000);
  assert.equal(enriched.totals.plannedExpense, 2800);
  assert.equal(enriched.totals.actualExpense, 2540.3);
  assert.equal(enriched.totals.actualBalance, 2459.7);
  assert.equal(enriched.totals.plannedBalance, 2200);
  assert.equal(enriched.totals.remainingExpenseBudget, 259.7);
  assert.equal(enriched.totals.expenseBudgetPercentUsed, 91);

  assert.equal(enriched.expenses[0].status, 'warning'); // 700.1/800 = 88%
  assert.equal(enriched.expenses[2].status, 'exceeded'); // 340.2/300 = 113%
  assert.deepEqual(
    enriched.topExpenses.map((e) => e.categoryName),
    ['Moradia', 'Alimentação', 'Transporte'], // Lazer (0) excluded
  );
});

test('formatBudgetAlert returns appropriate messages for ok, warning, exceeded, no budget, and income', () => {
  assert.equal(formatBudgetAlert({ type: 'income', planned: 5000, actual: 5000, categoryName: 'Salário' }), '');
  assert.equal(formatBudgetAlert({ type: 'expense', planned: 0, actual: 50, categoryName: 'Extras' }), '');

  const okMsg = formatBudgetAlert({ type: 'expense', planned: 200, actual: 50, categoryName: 'Alimentação' });
  assert.ok(okMsg.includes('Restante no orçamento'));
  assert.ok(okMsg.includes('25%'));

  const warnMsg = formatBudgetAlert({ type: 'expense', planned: 200, actual: 170, categoryName: 'Alimentação' });
  assert.ok(warnMsg.includes('Atenção'));
  assert.ok(warnMsg.includes('85%'));

  const overMsg = formatBudgetAlert({ type: 'expense', planned: 200, actual: 250, categoryName: 'Alimentação' });
  assert.ok(overMsg.includes('Orçamento estourado'));
  assert.ok(overMsg.includes('125%'));
});
