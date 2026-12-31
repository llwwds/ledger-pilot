import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import type { AssignedLabel, DashboardDistribution, LabelDimension, Transaction } from './types'

const income = makeTransaction(1, 'income', '合成收入', 100, '收入')
const expense = makeTransaction(2, 'expense', '合成支出', 20, '支出')
const neutral = makeTransaction(3, 'neutral', '合成非收支', 200, '不计收支')
const unknown = makeTransaction(4, 'neutral', '合成未知方向', -45, '待确认')

function makeTransaction(id: number, direction: Transaction['direction'], merchant: string, amount: number, sourceDirection: string): Transaction {
  return {
    id, date: '2026-07-15 12:00:00', merchant, amount, direction, sourceDirection,
    category: direction === 'neutral' ? '不适用' : '未分类', categorySource: 'unassigned',
    channel: '未识别', channelSource: 'unassigned', labelSource: 'unassigned',
    effectiveLabels: [], sourcePlatform: '支付宝', transactionId: `synthetic-${id}`,
    status: '成功',
  }
}

function dimension(id: string, key: string, name: string, labelId: number, labelName: string): LabelDimension {
  return {
    id, key, name, selectionMode: 'single', sortOrder: 0, enabled: true,
    labels: [{ id: labelId, dimensionId: id, parentId: null, name: labelName, sortOrder: 0, enabled: true, usageCount: 0 }],
  }
}

const catalog = [
  dimension('income', 'income_category', '收入分类', 11, '工资'),
  dimension('expense', 'expense_category', '支出分类', 12, '餐饮'),
  dimension('business', 'business_type', '业务类型', 13, '转账'),
]
const expenseSuggestion: AssignedLabel = { id: 12, name: '餐饮', dimensionId: 'expense', dimensionKey: 'expense_category', source: 'rule' }
const commonSuggestion: AssignedLabel = { id: 13, name: '转账', dimensionId: 'business', dimensionKey: 'business_type', source: 'rule' }

function stubLedger(expenseGate?: Promise<void>, distributions?: DashboardDistribution[]) {
  let pending = [income, expense, neutral, unknown]
  const writes: Array<{ path: string; body: unknown }> = []
  const searches: Array<Record<string, unknown>> = []
  const response = (value: unknown) => Promise.resolve({ ok: true, json: async () => value })
  vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/label-catalog')) return response(catalog)
    if (url.endsWith('/api/rules')) return response([])
    if (url.includes('/api/heatmaps')) return response({ year: Number(new Date().getFullYear()), expense: [], income: [] })
    if (url.endsWith('/api/transactions/search')) {
      const body = JSON.parse(String(init?.body))
      searches.push(body)
      const rows = body.annotation_status === 'pending' ? pending : [income, expense, neutral, unknown]
      const direction = body.filters?.find((filter: {field: string}) => filter.field === 'direction')?.value
      const items = direction ? rows.filter((item) => item.sourceDirection === direction) : rows
      return response({ items, total: items.length, page: 1, pageSize: body.page_size })
    }
    if (url.endsWith('/api/transactions/2/annotation')) {
      const data = {
        transaction: expense,
        assignments: { manual: [], rule: [expenseSuggestion], effective: [expenseSuggestion], confirmedDimensionIds: [] },
      }
      return (expenseGate ?? Promise.resolve()).then(() => response(data))
    }
    if (url.endsWith('/api/transactions/3/annotation')) {
      const data = {
        transaction: neutral,
        // Include an incompatible stale suggestion defensively: the dialog must
        // not display or submit a hidden expense label even if supplied by the API.
        assignments: { manual: [], rule: [expenseSuggestion, commonSuggestion], effective: [commonSuggestion], confirmedDimensionIds: [] },
      }
      if (init?.method === 'PUT') {
        writes.push({ path: url, body: JSON.parse(String(init.body)) })
        pending = pending.filter((item) => item.id !== neutral.id)
      }
      return response(data)
    }
    if (url.endsWith('/api/annotations/batch')) {
      const body = JSON.parse(String(init?.body)) as { transaction_ids: number[] }
      writes.push({ path: url, body })
      pending = pending.filter((item) => !body.transaction_ids.includes(item.id))
      return response({ updated: body.transaction_ids.length })
    }
    return response({
      summary: { income: 100, expense: 20, net: 80 }, trend: [], categories: [], channels: [], distributions, recent: [],
    })
  }))
  return { writes, searches }
}

beforeEach(() => {
  window.localStorage.clear()
  delete document.documentElement.dataset.theme
})
afterEach(() => { cleanup(); window.localStorage.clear(); delete document.documentElement.dataset.theme })

describe('非收支流水', () => {
  it('通用标签金额分布提示含非收支、可重复计入不同标签，不改动分布金额', async () => {
    stubLedger(undefined, [
      { dimensionId: 'expense', key: 'expense_category', name: '支出分类', items: [{ name: '餐饮', value: 20 }] },
      { dimensionId: 'business', key: 'business_type', name: '业务类型', items: [{ name: '转账', value: 200 }, { name: '消费', value: 20 }] },
    ])
    render(<App />)
    expect(await screen.findByText('通用标签分布可能包含非收支流水，同一笔流水的多个标签分别计入金额；不代表收支净额。')).toBeInTheDocument()
    const panel = screen.getByRole('heading', { name: '业务类型' }).closest('article')!
    expect(within(panel).getByText('¥220.00')).toBeInTheDocument()
  })

  it('旧接口的支出渠道回退分布不显示通用标签提示', async () => {
    stubLedger()
    render(<App />)
    expect(await screen.findByRole('heading', { name: '支付渠道' })).toBeInTheDocument()
    expect(screen.queryByText(/通用标签分布可能包含非收支流水/)).not.toBeInTheDocument()
  })

  it('明细金额无收支符号，未知方向显示原值，本页合计只含收入支出', async () => {
    stubLedger()
    render(<App />)
    const region = await screen.findByRole('region', { name: '范围流水明细' })
    const cell = await within(region).findByText('¥200.00')
    expect(cell).toHaveClass('amount', 'neutral')
    expect(cell).not.toHaveClass('income', 'expense')
    expect(cell).toHaveTextContent('¥200.00不计收支')
    const unknownCell = within(region).getByText('未识别收支（待确认）').closest('td')
    expect(unknownCell).toHaveClass('amount', 'neutral')
    expect(unknownCell).toHaveTextContent('-¥45.00未识别收支（待确认）')
    expect(within(region).getByText('本页收入')).toHaveTextContent('+¥100.00')
    expect(within(region).getByText('本页支出')).toHaveTextContent('−¥20.00')
  })

  it('可筛选不计收支流水并保存通用标签，不发送隐藏类别', async () => {
    const { writes, searches } = stubLedger()
    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '流水标注' }))
    await screen.findByText(neutral.merchant)
    fireEvent.click(screen.getByRole('button', { name: '高级筛选' }))
    const panel = screen.getByRole('dialog', { name: '高级筛选' })
    fireEvent.click(within(panel).getByRole('button', { name: '添加字段条件' }))
    fireEvent.change(within(panel).getByLabelText('字段'), { target: { value: 'direction' } })
    fireEvent.change(within(panel).getByLabelText('收支方向筛选值'), { target: { value: '不计收支' } })
    fireEvent.click(within(panel).getByRole('button', { name: '应用 1 条筛选' }))
    await waitFor(() => expect(searches.at(-1)?.filters).toContainEqual({
      field: 'direction', mode: 'include', operator: 'equals', value: '不计收支',
    }))
    const row = (await screen.findByText(neutral.merchant)).closest('tr')!
    expect(within(row).getByText('¥200.00')).toHaveClass('neutral')
    fireEvent.click(within(row).getByRole('button', { name: '标注此笔' }))
    const dialog = await screen.findByRole('dialog', { name: neutral.merchant })
    expect(within(dialog).getByText(/¥200.00 · 不计收支/)).toBeInTheDocument()
    expect(await within(dialog).findByRole('group', { name: /业务类型/ })).toBeInTheDocument()
    expect(within(dialog).queryByText('收入分类')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('支出分类')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('餐饮')).not.toBeInTheDocument()
    expect(within(dialog).getByRole('combobox')).toHaveValue('13')
    fireEvent.click(within(dialog).getByRole('button', { name: /^保存$/ }))
    await waitFor(() => expect(writes).toEqual([{ path: '/api/transactions/3/annotation', body: { label_ids: [13] } }]))
  })

  it('跳过尚未返回的支出标注后，不计收支不会继承上一笔的隐藏类别', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { writes } = stubLedger(gate)
    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '流水标注' }))
    const expenseRow = (await screen.findByText(expense.merchant)).closest('tr')!
    fireEvent.click(within(expenseRow).getByRole('button', { name: '标注此笔' }))
    const oldDialog = screen.getByRole('dialog', { name: expense.merchant })
    expect(within(oldDialog).getByRole('button', { name: /^保存$/ })).toBeDisabled()
    fireEvent.click(within(oldDialog).getByRole('button', { name: '跳过' }))
    const dialog = await screen.findByRole('dialog', { name: neutral.merchant })
    await waitFor(() => expect(within(dialog).getByRole('combobox')).toHaveValue('13'))
    await act(async () => { release(); await gate })
    expect(within(dialog).queryByText('餐饮')).not.toBeInTheDocument()
    expect(within(dialog).getByRole('combobox')).toHaveValue('13')
    fireEvent.click(within(dialog).getByRole('button', { name: /^保存$/ }))
    await waitFor(() => expect(writes).toEqual([{ path: '/api/transactions/3/annotation', body: { label_ids: [13] } }]))
  })

  it('纯非收支或混合方向批量标注均只能选通用标签', async () => {
    const { writes } = stubLedger()
    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '流水标注' }))
    await screen.findByText(neutral.merchant)
    fireEvent.click(screen.getByRole('checkbox', { name: /选择 合成非收支/ }))
    fireEvent.click(screen.getByRole('checkbox', { name: /选择 合成未知方向/ }))
    fireEvent.click(screen.getByRole('button', { name: '统一标注 2 笔' }))
    let dialog = screen.getByRole('dialog', { name: '统一标注 2 笔流水' })
    expect(within(dialog).getByText('全部非收支')).toBeInTheDocument()
    expect(within(dialog).getByText('流水绝对金额合计')).toBeInTheDocument()
    expect(within(dialog).queryByText('收入分类')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('支出分类')).not.toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '返回选择' }))
    fireEvent.click(screen.getByRole('checkbox', { name: /选择 合成支出/ }))
    fireEvent.click(screen.getByRole('button', { name: '统一标注 3 笔' }))
    dialog = screen.getByRole('dialog', { name: '统一标注 3 笔流水' })
    expect(within(dialog).getByText('混合（含非收支）')).toBeInTheDocument()
    expect(within(dialog).queryByText('收入分类')).not.toBeInTheDocument()
    expect(within(dialog).queryByText('支出分类')).not.toBeInTheDocument()
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: '13' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '统一保存并移出 3 笔' }))
    await waitFor(() => expect(writes).toEqual([{ path: '/api/annotations/batch', body: { transaction_ids: [2, 3, 4], label_ids: [13] } }]))
  })
})
