import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from './App.jsx'
import { api } from './api.js'

describe('Service discovery', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it('keeps failed submissions and resets the form after a successful retry', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    vi.stubGlobal('EventSource', class { close() {} })
    vi.spyOn(api, 'fsms').mockResolvedValue([])
    const discoveries = vi.spyOn(api, 'discoveries').mockResolvedValue([])
    const create = vi.spyOn(api, 'createDiscovery')
      .mockRejectedValueOnce(new Error('暂时无法连接'))
      .mockResolvedValueOnce({})

    const user = userEvent.setup()
    render(<App />)
    await user.click(screen.getByRole('button', { name: '打开设置' }))
    const id = screen.getByLabelText('配置 ID')
    const endpoint = screen.getByLabelText('发现接口 / Client Server 地址')
    const submit = screen.getByRole('button', { name: '添加发现配置' })
    await user.type(id, 'worker')
    await user.type(endpoint, 'http://127.0.0.1:5009')
    await user.click(submit)
    expect(screen.getByRole('status')).toHaveTextContent('暂时无法连接')
    expect(id).toHaveValue('worker')
    expect(endpoint).toHaveValue('http://127.0.0.1:5009')

    discoveries.mockResolvedValue([{ id: 'worker', name: 'Worker Service' }])
    await user.click(submit)
    expect(create).toHaveBeenCalledTimes(2)
    expect(screen.getByRole('status')).toHaveTextContent('发现配置已启动')
    expect(id).toHaveValue('')
    expect(endpoint).toHaveValue('')
    expect(screen.getByText('Worker Service')).toBeInTheDocument()
  })
})
