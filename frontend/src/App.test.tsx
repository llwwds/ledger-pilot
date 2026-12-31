import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App'
import { NORMALIZED_FILTER_FIELDS } from './transactionFilters'

beforeEach(() => {
  // The dashboard starts at today's year; keep the 2026 fixtures deterministic.
  vi.setSystemTime(new Date(2026, 7, 28, 12))
  window.localStorage.clear()
  delete document.documentElement.dataset.theme
  vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string) => Promise.resolve({
    ok: true,
    json: async () => input.includes('label-catalog') || input.endsWith('/api/rules') ? [] : input.includes('/api/transactions/search') ? ({ items: [], total: 0, page: 1, pageSize: 50 }) : input.includes('/api/heatmaps') ? ({ year: 2026, expense: [{ date: '2026-01-01', value: 180.32, count: 8 }], income: [{ date: '2026-01-01', value: 2079.96, count: 21 }] }) : ({
      summary: { income: 12000, expense: 3600, net: 8400 }, trend: [], categories: [], channels: [], distributions: [
        { dimensionId: 'payment', key: 'payment_channel', name: '支付渠道', items: [{ name: '银行卡', value: 12000 }] },
        { dimensionId: 'business', key: 'business_type', name: '业务类型', items: [{ name: '转账', value: 12000 }] },
        { dimensionId: 'income', key: 'income_category', name: '收入分类', items: [{ name: '工资', value: 12000 }] },
        { dimensionId: 'expense', key: 'expense_category', name: '支出分类', items: [{ name: '餐饮', value: 3600 }] },
        { dimensionId: 'special', key: 'special_tag', name: '特殊标签', items: [] },
      ], recent: [],
    }),
  })))
})
afterEach(() => { cleanup(); vi.useRealTimers(); window.localStorage.clear(); delete document.documentElement.dataset.theme; document.getElementById('ledger-pilot-hermes-fonts')?.remove() })

describe('App', () => {
  it('高级筛选字段注册表完整覆盖清洗后总表 16 个字段', () => {
    expect(NORMALIZED_FILTER_FIELDS.map((item) => item.key)).toEqual([
      'source_platform', 'transaction_time', 'direction', 'amount', 'counterparty', 'item_description',
      'payment_method', 'payment_channel', 'transaction_status', 'status_category', 'transaction_id',
      'merchant_order_id', 'transaction_type', 'source_category', 'counterparty_account', 'note',
    ])
  })
  it('展示核心审阅入口和月度数据', async () => {
    render(<App />)
    expect(screen.getByRole('button', { name: '导入账单' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '手动记账' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'AI 自动标注' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '标签管理' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '预填规则' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '流水标注' })).toBeInTheDocument()
    expect((await screen.findAllByText('¥12,000.00')).length).toBeGreaterThan(0)
    expect(screen.queryByRole('heading', { name: '先搜出一类，再一次标完' })).not.toBeInTheDocument()
    expect(screen.getByText('日收支轨迹')).toBeInTheDocument()
    for (const title of ['支付渠道', '业务类型', '收入分类', '支出分类', '特殊标签']) expect(screen.getByText(title)).toBeInTheDocument()
    expect(screen.getByText('花钱的热力图')).toBeInTheDocument()
    expect(screen.getByText('赚钱的热力图')).toBeInTheDocument()
    expect(screen.getByLabelText('2026-01-01，¥180.32，8 笔')).toHaveClass('level-4')
    expect(screen.getByLabelText('2026-01-01，¥2,079.96，21 笔')).toHaveClass('level-4')
  })

  it('按年度、月度和自定义范围读取总看板，曲线粒度保持正交', async () => {
    const requests: string[] = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string) => {
      const url = String(input); requests.push(url)
      if (url.includes('/api/label-catalog') || url.endsWith('/api/rules')) return response([])
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      if (url.includes('/api/transactions/search')) return response({ items: [], total: 0, page: 1, pageSize: 50 })
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))

    render(<App />)
    await waitFor(() => expect(requests.some((url) => url.includes('/api/dashboard?') && url.includes('month=') && url.includes('trend_granularity=day'))).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: '年度' }))
    await waitFor(() => expect(requests.some((url) => url.includes('year=2026') && url.includes('trend_granularity=day'))).toBe(true))
    fireEvent.click(within(screen.getByRole('group', { name: '曲线颗粒度' })).getByRole('button', { name: '月' }))
    await waitFor(() => expect(requests.some((url) => url.includes('year=2026') && url.includes('trend_granularity=month'))).toBe(true))

    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    const rangeGroup = screen.getByRole('group', { name: '范围选择颗粒度' })
    fireEvent.click(within(rangeGroup).getByRole('button', { name: '周' }))
    fireEvent.change(screen.getByLabelText('开始日期'), { target: { value: '2026-02-04' } })
    expect(screen.getByLabelText('开始日期')).toHaveValue('2026-02-02')
    fireEvent.click(screen.getByRole('button', { name: '选择 2026-03-04' }))
    fireEvent.click(screen.getByRole('button', { name: '选择 2026-03-10' }))

    expect(screen.getByLabelText('开始日期')).toHaveValue('2026-03-02')
    expect(screen.getByLabelText('结束日期')).toHaveValue('2026-03-15')
    await waitFor(() => expect(requests.some((url) => url.includes('start_date=2026-03-02') && url.includes('end_date=2026-03-15') && url.includes('trend_granularity=month'))).toBe(true))
  })

  it('打开手动记账弹窗并展示防重复流水号', async () => {
    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '手动记账' }))
    expect(await screen.findByRole('dialog', { name: '手动记一笔' })).toBeInTheDocument()
    expect(screen.getByLabelText('流水号（可选，用于防重复）')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '记录流水' })).toBeInTheDocument()
  })

  it('切换皮肤并把选择保存在本机', async () => {
    render(<App />)
    const ledger = screen.getByRole('button', { name: '雾蓝账页' })
    const glass = screen.getByRole('button', { name: '流光雾镜' })
    const xai = screen.getByRole('button', { name: 'X AI' })
    expect(ledger).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement).toHaveAttribute('data-theme', 'ledger')
    fireEvent.click(glass)
    expect(glass).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement).toHaveAttribute('data-theme', 'glass')
    expect(window.localStorage.getItem('ledger-pilot-theme')).toBe('glass')
    fireEvent.click(xai)
    expect(xai).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement).toHaveAttribute('data-theme', 'xai')
    expect(window.localStorage.getItem('ledger-pilot-theme')).toBe('xai')
    const hermes = screen.getByRole('button', { name: '群青铜版' })
    fireEvent.click(hermes)
    expect(hermes).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement).toHaveAttribute('data-theme', 'hermes')
    expect(window.localStorage.getItem('ledger-pilot-theme')).toBe('hermes')
  })

  it('启动时恢复上次选择的流光雾镜', () => {
    window.localStorage.setItem('ledger-pilot-theme', 'glass')
    render(<App />)
    expect(screen.getByRole('button', { name: '流光雾镜' })).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement).toHaveAttribute('data-theme', 'glass')
  })

  it('启动时恢复上次选择的 X AI', () => {
    window.localStorage.setItem('ledger-pilot-theme', 'xai')
    render(<App />)
    expect(screen.getByRole('button', { name: 'X AI' })).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement).toHaveAttribute('data-theme', 'xai')
  })

  it('启动时恢复上次选择的群青铜版，其字型只随该皮肤挂载与卸载', () => {
    window.localStorage.setItem('ledger-pilot-theme', 'hermes')
    render(<App />)
    expect(screen.getByRole('button', { name: '群青铜版' })).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement).toHaveAttribute('data-theme', 'hermes')
    expect(document.getElementById('ledger-pilot-hermes-fonts')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '雾蓝账页' }))
    expect(document.documentElement).toHaveAttribute('data-theme', 'ledger')
    expect(document.getElementById('ledger-pilot-hermes-fonts')).toBeNull()
  })

  it('选择压缩包时要求输入只用于本次解密的密码', async () => {
    const { container } = render(<App />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['zip'], 'statement.zip', { type: 'application/zip' })] } })
    expect(await screen.findByRole('dialog', { name: '输入账单解压密码' })).toBeInTheDocument()
    expect(screen.getByText(/密码只用于本次本地解密，不会保存/)).toBeInTheDocument()
    expect(screen.getByLabelText('解压密码（多份可换行）')).toBeInTheDocument()
  })

  it('区分完全重复与有差异重复，并可查看和关闭有界核对明细', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string) => {
      if (input.endsWith('/api/import')) return response({
        imported: 4, merged: 1, skipped: 3, identical: 1, conflicted: 2, conflictsTruncated: true,
        conflicts: [{
          batchId: 'b1', filename: '账单.zip / test.csv', sourcePlatform: '支付宝',
          recordNumber: 2, importRecordId: 4, ledgerId: 1,
          changedFields: ['amount', 'direction'], amount: { existing: '20.00', imported: '50.00' },
        }],
      })
      if (input.includes('/api/transactions/search')) return response({ items: [], total: 0, page: 1, pageSize: 50 })
      if (input.includes('label-catalog') || input.endsWith('/api/rules')) return response([])
      if (input.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))
    const { container } = render(<App />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['csv'], 'test.csv')] } })
    expect(await screen.findByText(/完全重复 1 条，有差异重复 2 条/)).toBeInTheDocument()
    const review = screen.getByRole('region', { name: '导入差异核对' })
    expect(within(review).getByText(/原总账未覆盖/)).toBeInTheDocument()
    fireEvent.click(within(review).getByText(/原总账未覆盖/))
    expect(within(review).getByText('账单.zip / test.csv · 第 2 条流水')).toBeInTheDocument()
    expect(within(review).getByText('金额：原总账 ¥20.00 / 本次导入 ¥50.00')).toBeInTheDocument()
    expect(within(review).getByText(/仅展示前 1 条/)).toBeInTheDocument()
    fireEvent.click(within(review).getByRole('button', { name: '关闭差异核对' }))
    expect(screen.queryByRole('region', { name: '导入差异核对' })).not.toBeInTheDocument()
  })

  it('导入格式错误直接显示文件、成员和行号，不误报成功', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string) => {
      if (input.endsWith('/api/import')) return Promise.resolve({
        ok: false, status: 422, json: async () => ({ detail: 'test.csv：第 3 行：金额为空' }),
      })
      if (input.includes('/api/transactions/search')) return response({ items: [], total: 0, page: 1, pageSize: 50 })
      if (input.includes('label-catalog') || input.endsWith('/api/rules')) return response([])
      if (input.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))
    const { container } = render(<App />)
    const input = container.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [new File(['csv'], 'test.csv')] } })
    expect(await screen.findByRole('alert')).toHaveTextContent('test.csv：第 3 行：金额为空')
    expect(screen.queryByText(/读取 .* 条，新增/)).not.toBeInTheDocument()
    expect(screen.queryByRole('region', { name: '导入差异核对' })).not.toBeInTheDocument()
  })

  it('在应用内弹窗新增根标签，不依赖浏览器 prompt', async () => {
    let catalog = [labelDimension()]
    const requests: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string, init?: RequestInit) => {
      const url = String(input)
      requests.push({ url, init })
      if (url.includes('/api/label-catalog')) return response(catalog)
      if (url.endsWith('/api/labels') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body))
        const created = { id: 2, dimensionId: 'expense', parentId: body.parent_id, name: body.name, notes: body.notes, sortOrder: body.sort_order, enabled: true, usageCount: 0 }
        catalog = [{ ...catalog[0], labels: [...catalog[0].labels, created] }]
        return response(created)
      }
      if (url.endsWith('/api/rules')) return response([])
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))

    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '标签管理' }))
    fireEvent.click(await screen.findByRole('button', { name: '＋ 根标签' }))
    expect(screen.getByRole('dialog', { name: '新增根标签' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('标签名称'), { target: { value: '学习成长' } })
    fireEvent.change(screen.getByLabelText('备注（可选）'), { target: { value: '长期能力投入' } })
    fireEvent.click(screen.getByRole('button', { name: '创建标签' }))

    expect(await screen.findByText('标签已创建')).toBeInTheDocument()
    expect(screen.queryByRole('dialog', { name: '新增根标签' })).not.toBeInTheDocument()
    const createRequest = requests.find((item) => item.url.endsWith('/api/labels') && item.init?.method === 'POST')
    expect(JSON.parse(String(createRequest?.init?.body))).toEqual({
      dimension_id: 'expense', parent_id: null, name: '学习成长', notes: '长期能力投入', sort_order: 1,
    })
  })

  it('在独立标注页搜索、多选并统一移出已标注流水', async () => {
    let pending = [
      transaction(11, '星巴克咖啡', '午间咖啡'),
      transaction(12, '瑞幸咖啡', '早餐咖啡'),
      transaction(13, '滴滴出行', '通勤'),
    ]
    const requests: Array<{ url: string; init?: RequestInit }> = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string, init?: RequestInit) => {
      const url = String(input)
      requests.push({ url, init })
      if (url.includes('/api/label-catalog') || url.endsWith('/api/rules')) return response([])
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      if (url.includes('/api/annotations/batch')) {
        const body = JSON.parse(String(init?.body)) as { transaction_ids: number[] }
        pending = pending.filter((item) => !body.transaction_ids.includes(item.id))
        return response({ updated: body.transaction_ids.length })
      }
      if (url.includes('/api/transactions/search')) {
        const body = JSON.parse(String(init?.body)) as { query?: { text: string } }
        const search = body.query?.text.toLocaleLowerCase() ?? ''
        const items = pending.filter((item) => `${item.merchant} ${item.itemDescription}`.toLocaleLowerCase().includes(search))
        return response({ items, total: items.length, page: 1, pageSize: 500 })
      }
      return response({
        summary: { income: 0, expense: 90, net: -90 }, trend: [], categories: [], channels: [], distributions: [], recent: [],
      })
    }))

    render(<App />)
    expect(screen.queryByLabelText('待标注流水')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '流水标注' }))
    expect(await screen.findByRole('heading', { name: '先筛出一类，再一次标完' })).toBeInTheDocument()
    expect(await screen.findByText('滴滴出行')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('搜索待标注流水'), { target: { value: '咖啡' } })
    expect(await screen.findByText('星巴克咖啡')).toBeInTheDocument()
    expect(screen.queryByText('滴滴出行')).not.toBeInTheDocument()
    expect(screen.getByText('瑞幸咖啡')).toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('全选当前搜索结果'))
    fireEvent.click(screen.getByRole('button', { name: '统一标注 2 笔' }))
    expect(await screen.findByRole('dialog', { name: '统一标注 2 笔流水' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '确认无标注并移出 2 笔' }))

    expect(await screen.findByText('已统一标注 2 笔流水，并移出待标注队列。')).toBeInTheDocument()
    expect(screen.queryByText('星巴克咖啡')).not.toBeInTheDocument()
    expect(screen.queryByText('瑞幸咖啡')).not.toBeInTheDocument()
    const batchRequest = requests.find((item) => item.url.includes('/api/annotations/batch'))
    expect(JSON.parse(String(batchRequest?.init?.body))).toEqual({ transaction_ids: [11, 12], label_ids: [] })
  })

  it('组合模糊搜索、包含排除、日期和金额范围发送结构化请求', async () => {
    const searchBodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/label-catalog') || url.endsWith('/api/rules')) return response([])
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      if (url.includes('/api/transactions/search')) {
        searchBodies.push(JSON.parse(String(init?.body)))
        return response({ items: [], total: 0, page: 1, pageSize: 500 })
      }
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))

    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '流水标注' }))
    fireEvent.change(screen.getByLabelText('搜索待标注流水'), { target: { value: '咖啡' } })
    fireEvent.change(screen.getByLabelText('模糊搜索模式'), { target: { value: 'exclude' } })
    fireEvent.click(screen.getByRole('button', { name: '高级筛选' }))
    const dialog = screen.getByRole('dialog', { name: '高级筛选' })

    fireEvent.click(within(dialog).getByRole('button', { name: '添加字段条件' }))
    fireEvent.change(within(dialog).getByLabelText('交易对方筛选值'), { target: { value: '星巴克' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '添加字段条件' }))
    fireEvent.change(within(dialog).getAllByLabelText('字段')[1], { target: { value: 'amount' } })
    fireEvent.change(within(dialog).getAllByLabelText('方向')[1], { target: { value: 'exclude' } })
    fireEvent.change(within(dialog).getByLabelText('绝对金额下限'), { target: { value: '10.00' } })
    fireEvent.change(within(dialog).getByLabelText('绝对金额上限'), { target: { value: '100.00' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '添加字段条件' }))
    fireEvent.change(within(dialog).getAllByLabelText('字段')[2], { target: { value: 'transaction_time' } })
    fireEvent.change(within(dialog).getByLabelText('交易时间下限'), { target: { value: '2026-07-15' } })
    fireEvent.change(within(dialog).getByLabelText('交易时间上限'), { target: { value: '2026-08-20' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '应用 3 条筛选' }))

    await waitFor(() => expect(searchBodies.some((body) => Array.isArray(body.filters) && body.filters.length === 3)).toBe(true))
    const body = [...searchBodies].reverse().find((item) => Array.isArray(item.filters) && item.filters.length === 3)
    expect(body).toMatchObject({
      month: currentMonth(),
      query: { text: '咖啡', mode: 'exclude' }, annotation_status: 'pending', page: 1, page_size: 500,
      filters: [
        { field: 'counterparty', mode: 'include', operator: 'contains', value: '星巴克' },
        { field: 'amount', mode: 'exclude', operator: 'range', min: '10.00', max: '100.00' },
        { field: 'transaction_time', mode: 'include', operator: 'range', min: '2026-07-15', max: '2026-08-20' },
      ],
    })
    expect(screen.queryByText('日期条件已接管月份快捷范围')).not.toBeInTheDocument()
  })

  it('流水标注页用时间范围筛选切换年度与自定义范围', async () => {
    const searchBodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/label-catalog') || url.endsWith('/api/rules')) return response([])
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      if (url.includes('/api/transactions/search')) {
        searchBodies.push(JSON.parse(String(init?.body)))
        return response({ items: [], total: 0, page: 1, pageSize: 500 })
      }
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))

    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '流水标注' }))
    await waitFor(() => expect(searchBodies.length).toBe(1))
    expect(searchBodies[0]).toMatchObject({ month: currentMonth(), filters: [] })

    fireEvent.click(screen.getByRole('button', { name: '年度' }))
    await waitFor(() => expect(searchBodies.length).toBe(2))
    expect(searchBodies[1]).not.toHaveProperty('month')
    expect(searchBodies[1]).toMatchObject({ filters: [{ field: 'transaction_time', mode: 'include', operator: 'range', ...currentYearRange() }] })

    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    expect(await screen.findByText('选择要复盘的时间边界')).toBeInTheDocument()
    await waitFor(() => expect(searchBodies.length).toBe(3))
    const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)
    expect(searchBodies[2]).not.toHaveProperty('month')
    expect(searchBodies[2]).toMatchObject({ filters: [{ field: 'transaction_time', mode: 'include', operator: 'range', min: `${today.slice(0, 7)}-01`, max: today }] })

    fireEvent.click(screen.getByRole('button', { name: '月度' }))
    await waitFor(() => expect(searchBodies.length).toBe(4))
    expect(searchBodies[3]).toMatchObject({ month: currentMonth(), filters: [] })
  })

  it('筛选变化立即清空选择并拒绝 debounce 窗口内的旧响应', async () => {
    let searchCall = 0
    let resolveStale: ((value: { ok: boolean; json: () => Promise<unknown> }) => void) | undefined
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string) => {
      const url = String(input)
      if (url.includes('/api/label-catalog') || url.endsWith('/api/rules')) return response([])
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      if (url.includes('/api/transactions/search')) {
        searchCall += 1
        if (searchCall === 1) return response({ items: [transaction(31, '初始流水', '等待筛选')], total: 1, page: 1, pageSize: 500 })
        if (searchCall === 2) return new Promise((resolve) => { resolveStale = resolve })
        return response({ items: [], total: 0, page: 1, pageSize: 500 })
      }
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))

    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '流水标注' }))
    expect(await screen.findByText('初始流水')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('选择 初始流水 2026-08-25'))
    expect(screen.getByRole('button', { name: '统一标注 1 笔' })).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('搜索待标注流水'), { target: { value: '第一条件' } })
    expect(screen.queryByRole('button', { name: '统一标注 1 笔' })).not.toBeInTheDocument()
    await waitFor(() => expect(searchCall).toBe(2))

    fireEvent.change(screen.getByLabelText('搜索待标注流水'), { target: { value: '第二条件' } })
    resolveStale?.(await response({ items: [transaction(32, '旧请求结果', '不应落地')], total: 1, page: 1, pageSize: 500 }))
    await Promise.resolve()
    expect(screen.queryByText('旧请求结果')).not.toBeInTheDocument()
  })

  it('重复应用同值月份和空筛选仍会完成刷新', async () => {
    let searches = 0
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string) => {
      const url = String(input)
      if (url.includes('/api/label-catalog') || url.endsWith('/api/rules')) return response([])
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      if (url.includes('/api/transactions/search')) {
        searches += 1
        return response({ items: [transaction(41, '稳定流水', '同值刷新')], total: 1, page: 1, pageSize: 500 })
      }
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))

    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '流水标注' }))
    expect(await screen.findByText('稳定流水')).toBeInTheDocument()
    fireEvent.click(document.querySelector('.month-tick.active') as HTMLElement)
    await waitFor(() => expect(searches).toBe(2))
    expect(await screen.findByText('稳定流水')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '高级筛选' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '高级筛选' })).getByRole('button', { name: '应用 0 条筛选' }))
    await waitFor(() => expect(searches).toBe(3))
    expect(await screen.findByText('稳定流水')).toBeInTheDocument()
    expect(screen.queryByLabelText('正在读取')).not.toBeInTheDocument()
  })

  it('预填规则在整面标签面板选择，创建后待应用并可手动应用一次', async () => {
    const dimension = labelDimension()
    let savedRules: Array<Record<string, unknown>> = []
    const applyCalls: string[] = []
    const ruleBodies: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string, init?: RequestInit) => {
      const url = String(input)
      const method = String(init?.method ?? 'GET')
      if (url.includes('/api/label-catalog')) return response([dimension])
      if (url.endsWith('/api/rules') && method === 'GET') return response(savedRules)
      if (url.endsWith('/api/rules') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { name: string; label_ids: number[]; amount_min?: string; amount_max?: string; amount_scope?: string }
        ruleBodies.push(JSON.parse(String(init?.body)))
        const created = {
          id: 7, name: body.name, counterpartyExact: '米村拌饭', labelIds: body.label_ids, enabled: true, appliedAt: null,
          amountMin: body.amount_min ? Number(body.amount_min) : null, amountMax: body.amount_max ? Number(body.amount_max) : null,
          amountScope: body.amount_scope ?? 'inside',
        }
        savedRules = [created]
        return response(created)
      }
      if (url.endsWith('/api/rules/7/apply')) {
        applyCalls.push(url)
        savedRules = [{ ...savedRules[0], appliedAt: '2026-08-27T10:00:00' }]
        return response({ rule: savedRules[0], matched: 3 })
      }
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))

    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '预填规则' }))
    expect(await screen.findByRole('heading', { name: '新建精确规则' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /预填标签/ }))
    const picker = screen.getByRole('dialog', { name: '选择规则要预填的标签' })
    fireEvent.click(within(picker).getByRole('checkbox', { name: '餐饮' }))
    expect(within(picker).getByRole('checkbox', { name: '餐饮' })).toBeChecked()
    fireEvent.click(within(picker).getByRole('button', { name: '完成（已选 1 个标签）' }))

    fireEvent.change(screen.getByLabelText('金额下限'), { target: { value: '20' } })
    fireEvent.change(screen.getByLabelText('金额上限'), { target: { value: '50' } })
    fireEvent.change(screen.getByLabelText('规则名称'), { target: { value: '米村拌饭' } })
    fireEvent.change(screen.getByLabelText('交易对方完整名称'), { target: { value: '米村拌饭' } })
    fireEvent.click(screen.getByRole('button', { name: '创建规则' }))

    expect(await screen.findByText('待应用')).toBeInTheDocument()
    expect(ruleBodies[0]).toMatchObject({ name: '米村拌饭', label_ids: [1], amount_min: '20', amount_max: '50', amount_scope: 'inside' })
    expect(screen.getByText('金额限 20–50 元')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '应用到已有流水' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '应用到已有流水' }))

    expect(await screen.findByText('规则已应用到 3 笔已有流水，并保持生效。')).toBeInTheDocument()
    expect(screen.getByText('生效中')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '应用到已有流水' })).not.toBeInTheDocument()
    expect(applyCalls).toHaveLength(1)
  })

  it('金额范围包括或不包括方式都能随规则提交', async () => {
    const ruleBodies: Array<Record<string, unknown>> = []
    let savedRules: Array<Record<string, unknown>> = []
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string, init?: RequestInit) => {
      const url = String(input)
      const method = String(init?.method ?? 'GET')
      if (url.includes('/api/label-catalog')) return response([labelDimension()])
      if (url.endsWith('/api/rules') && method === 'GET') return response(savedRules)
      if (url.endsWith('/api/rules') && method === 'POST') {
        ruleBodies.push(JSON.parse(String(init?.body)))
        const body = JSON.parse(String(init?.body)) as { name: string; amount_min?: string; amount_max?: string; amount_scope?: string }
        savedRules = [{
          id: 9, name: body.name, counterpartyExact: '瑞幸', labelIds: [1], enabled: true, appliedAt: null,
          amountMin: body.amount_min ? Number(body.amount_min) : null, amountMax: body.amount_max ? Number(body.amount_max) : null,
          amountScope: body.amount_scope ?? 'inside',
        }]
        return response(savedRules[0])
      }
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      return response({ summary: { income: 0, expense: 0, net: 0 }, trend: [], categories: [], channels: [], distributions: [], recent: [] })
    }))

    render(<App />)
    fireEvent.click(screen.getByRole('button', { name: '预填规则' }))
    await screen.findByRole('heading', { name: '新建精确规则' })

    fireEvent.change(screen.getByLabelText('金额下限'), { target: { value: '5' } })
    fireEvent.change(screen.getByLabelText('金额上限'), { target: { value: '15' } })
    fireEvent.change(screen.getByLabelText('金额范围方式'), { target: { value: 'outside' } })
    fireEvent.change(screen.getByLabelText('规则名称'), { target: { value: '小额排除' } })
    fireEvent.change(screen.getByLabelText('交易对方完整名称'), { target: { value: '瑞幸' } })
    fireEvent.click(screen.getByRole('button', { name: '创建规则' }))

    expect(await screen.findByText('待应用')).toBeInTheDocument()
    expect(ruleBodies[0]).toMatchObject({ amount_min: '5', amount_max: '15', amount_scope: 'outside' })
    expect(screen.getByText('金额不在 5–15 元内')).toBeInTheDocument()
  })

  it('趋势图同时展示收入与支出两条基线，数值按颗粒度与时间范围动态计算', async () => {
    stubDashboard({
      baseline: {
        granularity: 'day', unitLabel: '日', unitCount: 28, totalUnits: 31, partial: true,
        income: 192.11, expense: 304.26, net: -112.15, startDate: '2026-08-01', endDate: '2026-08-31',
      },
    })
    render(<App />)

    await screen.findByText('¥192.11')
    const legend = screen.getByRole('list', { name: '趋势基线说明' })
    expect(within(legend).getByText('日均收入基线')).toBeInTheDocument()
    expect(within(legend).getByText('¥192.11')).toBeInTheDocument()
    expect(within(legend).getByText('日均支出基线')).toBeInTheDocument()
    expect(within(legend).getByText('¥304.26')).toBeInTheDocument()
    expect(screen.getByText(/已开始的 28 日（共 31 日，区间未走完）/)).toBeInTheDocument()
    expect(screen.getByText('虚线为当前范围内的对照基线')).toBeInTheDocument()
  })

  it('基线的平均值与单位随曲线颗粒度切换而重新计算', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string) => {
      const url = String(input)
      if (url.includes('/api/label-catalog') || url.endsWith('/api/rules')) return response([])
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      if (url.includes('/api/transactions/search')) return response({ items: [], total: 0, page: 1, pageSize: 50 })
      const weekly = url.includes('trend_granularity=week')
      return response(dashboardPayload({
        baseline: weekly
          ? { granularity: 'week', unitLabel: '周', unitCount: 4, totalUnits: 4, partial: false, income: 1344.77, expense: 2129.82, net: -785.05, startDate: '2026-08-01', endDate: '2026-08-31' }
          : { granularity: 'day', unitLabel: '日', unitCount: 28, totalUnits: 31, partial: true, income: 192.11, expense: 304.26, net: -112.15, startDate: '2026-08-01', endDate: '2026-08-31' },
      }))
    }))
    render(<App />)

    await screen.findByText('¥192.11')
    expect(within(baselineLegend()).getByText('日均收入基线')).toBeInTheDocument()
    expect(within(baselineLegend()).getByText('日均支出基线')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '周' }))
    await screen.findByText('¥1,344.77')
    expect(within(baselineLegend()).getByText('周均收入基线')).toBeInTheDocument()
    expect(within(baselineLegend()).getByText('周均支出基线')).toBeInTheDocument()
    expect(within(baselineLegend()).getByText('¥2,129.82')).toBeInTheDocument()
    expect(screen.getByText(/按\s*4\s*周\s*平均/)).toBeInTheDocument()
  })

  it('看板底部按时间范围拉取明细，年度与自定义折算成交易时间条件', async () => {
    const searches: Array<Record<string, unknown>> = []
    stubDashboard({}, searches)
    render(<App />)
    await screen.findByText('范围流水明细')

    await waitFor(() => expect(searches.at(-1)).toMatchObject({ month: currentMonth(), page: 1, page_size: 50, label_filters: [] }))

    fireEvent.click(screen.getByRole('button', { name: '年度' }))
    await waitFor(() => expect(searches.at(-1)).toMatchObject({
      filters: [{ field: 'transaction_time', mode: 'include', operator: 'range', ...currentYearRange() }],
    }))
    expect(searches.at(-1)).not.toHaveProperty('month')
  })

  it('明细的搜索与金额条件都能在 chip 上单独切换包含或排除', async () => {
    const searches: Array<Record<string, unknown>> = []
    stubDashboard({}, searches)
    render(<App />)
    await screen.findByText('范围流水明细')

    fireEvent.change(screen.getByLabelText('搜索范围内的流水'), { target: { value: '美团' } })
    await waitFor(() => expect(searches.at(-1)).toMatchObject({ query: { text: '美团', mode: 'include' } }))
    fireEvent.click(screen.getByRole('button', { name: '切换为排除：搜索“美团”' }))
    await waitFor(() => expect(searches.at(-1)).toMatchObject({ query: { text: '美团', mode: 'exclude' } }))

    fireEvent.change(screen.getByLabelText('金额下限'), { target: { value: '20' } })
    fireEvent.change(screen.getByLabelText('金额上限'), { target: { value: '80' } })
    await waitFor(() => expect(searches.at(-1)?.filters).toEqual([
      { field: 'amount', mode: 'include', operator: 'range', min: '20', max: '80' },
    ]))
    fireEvent.click(screen.getByRole('button', { name: '切换为排除：金额 20 ～ 80' }))
    await waitFor(() => expect(searches.at(-1)?.filters).toEqual([
      { field: 'amount', mode: 'exclude', operator: 'range', min: '20', max: '80' },
    ]))
  })

  it('标签筛选支持未启用、包含、排除三态循环，并可与搜索正交叠加', async () => {
    const searches: Array<Record<string, unknown>> = []
    stubDashboard({}, searches)
    render(<App />)
    await screen.findByText('范围流水明细')

    fireEvent.click(screen.getByRole('button', { name: '标签筛选' }))
    const dialog = screen.getByRole('dialog', { name: '标签筛选' })
    const dining = within(dialog).getByRole('button', { name: '餐饮，当前未启用' })
    fireEvent.click(dining)
    expect(within(dialog).getByRole('button', { name: '餐饮，当前包含' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '餐饮，当前包含' }))
    expect(within(dialog).getByRole('button', { name: '餐饮，当前排除' })).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: '餐饮，当前排除' }))
    expect(within(dialog).getByRole('button', { name: '餐饮，当前未启用' })).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: '餐饮，当前未启用' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '已复核，当前未启用' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '应用 2 条条件' }))

    await waitFor(() => expect(searches.at(-1)?.label_filters).toEqual([
      { dimension_id: 'expense', label_id: 1, mode: 'include', include_descendants: true },
      { dimension_id: 'flags', label_id: 2, mode: 'include', include_descendants: true },
    ]))

    fireEvent.click(screen.getByRole('button', { name: '切换为排除：包含标签「已复核」' }))
    await waitFor(() => expect(searches.at(-1)?.label_filters).toEqual([
      { dimension_id: 'expense', label_id: 1, mode: 'include', include_descendants: true },
      { dimension_id: 'flags', label_id: 2, mode: 'exclude', include_descendants: true },
    ]))
    fireEvent.click(screen.getByRole('button', { name: '移除 排除标签「已复核」' }))
    await waitFor(() => expect(searches.at(-1)?.label_filters).toEqual([
      { dimension_id: 'expense', label_id: 1, mode: 'include', include_descendants: true },
    ]))
  })

  it('支持筛选该维度未打标签的流水，并与其他条件同时生效', async () => {
    const searches: Array<Record<string, unknown>> = []
    stubDashboard({}, searches)
    render(<App />)
    await screen.findByText('范围流水明细')

    fireEvent.click(screen.getByRole('button', { name: '标签筛选' }))
    const dialog = screen.getByRole('dialog', { name: '标签筛选' })
    fireEvent.click(within(dialog).getByRole('button', { name: '支出分类未打标签，当前未启用' }))
    fireEvent.click(within(dialog).getByRole('button', { name: '应用 1 条条件' }))

    await waitFor(() => expect(searches.at(-1)?.label_filters).toEqual([
      { dimension_id: 'expense', mode: 'include', include_descendants: true },
    ]))
    expect(screen.getByText('包含标签「支出分类（未打标签）」')).toBeInTheDocument()
  })

  it('明细分页在筛选条件变化后回到第一页', async () => {
    const searches: Array<Record<string, unknown>> = []
    const total = 260
    vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/label-catalog')) return response([labelDimension(), flagDimension()])
      if (url.endsWith('/api/rules')) return response([])
      if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
      if (url.includes('/api/transactions/search')) {
        searches.push(JSON.parse(String(init?.body)))
        return response({ items: [transaction(1, '美团', '午餐')], total, page: 1, pageSize: 50 })
      }
      return response(dashboardPayload())
    }))

    render(<App />)
    await screen.findByText('范围流水明细')
    expect(await screen.findByText('第 1 / 6 页 · 每页 50 笔')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '下一页' }))
    await waitFor(() => expect(searches.at(-1)).toMatchObject({ page: 2 }))
    expect(screen.getByText('第 2 / 6 页 · 每页 50 笔')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('搜索范围内的流水'), { target: { value: '瑞幸' } })
    await waitFor(() => expect(searches.at(-1)).toMatchObject({ page: 1, query: { text: '瑞幸', mode: 'include' } }))
  })
})

function currentMonth() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

function currentYearRange() {
  const year = new Date().getFullYear()
  return { min: `${year}-01-01`, max: `${year}-12-31` }
}

function baselineLegend() {
  return screen.getByRole('list', { name: '趋势基线说明' })
}

function dashboardPayload(overrides: Record<string, unknown> = {}) {
  return {
    summary: { income: 12000, expense: 3600, net: 8400 }, trend: [], categories: [], channels: [],
    distributions: [], recent: [], ...overrides,
  }
}

function stubDashboard(overrides: Record<string, unknown> = {}, searches: Array<Record<string, unknown>> = []) {
  vi.stubGlobal('fetch', vi.fn().mockImplementation((input: string, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/label-catalog')) return response([labelDimension(), flagDimension()])
    if (url.endsWith('/api/rules')) return response([])
    if (url.includes('/api/heatmaps')) return response({ year: 2026, expense: [], income: [] })
    if (url.includes('/api/transactions/search')) {
      searches.push(JSON.parse(String(init?.body)))
      return response({ items: [transaction(1, '美团', '午餐')], total: 1, page: 1, pageSize: 50 })
    }
    return response(dashboardPayload(overrides))
  }))
}

function response(payload: unknown) {
  return Promise.resolve({ ok: true, json: async () => payload })
}

function transaction(id: number, merchant: string, itemDescription: string) {
  return {
    id, date: '2026-08-25 12:00:00', merchant, itemDescription, amount: 30, direction: 'expense',
    category: '未分类', categorySource: 'unassigned', channel: '未识别', channelSource: 'unassigned',
    labelSource: 'unassigned', effectiveLabels: [], sourcePlatform: '微信', transactionId: `tx-${id}`,
    status: '成功',
  }
}

function labelDimension() {
  return {
    id: 'expense', key: 'expense_category', name: '支出分类', notes: '支出去向', selectionMode: 'single' as const,
    sortOrder: 0, enabled: true, labels: [
      { id: 1, dimensionId: 'expense', parentId: null, name: '餐饮', notes: '', sortOrder: 0, enabled: true, usageCount: 0 },
    ],
  }
}

function flagDimension() {
  return {
    id: 'flags', key: 'flags', name: '标记', notes: '复核状态', selectionMode: 'multiple' as const,
    sortOrder: 1, enabled: true, labels: [
      { id: 2, dimensionId: 'flags', parentId: null, name: '已复核', notes: '', sortOrder: 0, enabled: true, usageCount: 0 },
    ],
  }
}
