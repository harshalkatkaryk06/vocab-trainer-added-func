import { describe, expect, it, vi } from 'vitest'
import api from './axios'
import { getPaymentStatus } from './subscriptions'

vi.mock('./axios', () => ({
  default: { get: vi.fn() },
}))

describe('payment status API', () => {
  it('requests the authenticated status endpoint for the specified order', () => {
    getPaymentStatus('order_123')

    expect(api.get).toHaveBeenCalledWith('/payments/status/order_123')
  })
})
