import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import Plans from './Plans'

const state = vi.hoisted(() => ({
  user: { id: 'admin-1', role: 'super_admin' },
  plans: { isPending: false, data: { data: [] }, error: null },
  entitlement: { isPending: false, data: { data: { plan: { _id: 'free', displayName: 'Free', aiCalls: 2 }, callsAllowed: 2 } }, error: null },
}))

vi.mock('../context/auth-context', () => ({ useAuth: () => ({ user: state.user }) }))
vi.mock('../queries/subscriptions', () => ({
  usePlanCatalog: () => state.plans,
  useMyEntitlement: () => state.entitlement,
  subscriptionQueryKeys: {
    entitlement: (id) => ['entitlement', id],
    systemHealth: (id) => ['systemHealth', id],
    adminSubscriptions: (id) => ['adminSubscriptions', id],
  },
}))

const renderPlans = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter><Plans /></MemoryRouter>
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  state.user = { id: 'admin-1', role: 'super_admin' }
  state.plans = { isPending: false, data: { data: [] }, error: null }
  state.entitlement = { isPending: false, data: { data: { plan: { _id: 'free', displayName: 'Free', aiCalls: 2 }, callsAllowed: 2 } }, error: null }
})
afterEach(cleanup)

describe('subscription plans UI', () => {
  it('shows a loading indicator while either required query is pending', () => {
    state.plans.isPending = true
    const { container } = renderPlans()
    expect(container.querySelector('.animate-spin')).toBeTruthy()
  })

  it('shows a useful API error while preserving the page context', () => {
    state.plans.error = new Error('Plan catalog is unavailable')
    renderPlans()
    expect(screen.getByRole('alert').textContent).toContain('Plan catalog is unavailable')
    expect(screen.getByRole('heading', { name: 'Choose your plan' })).toBeTruthy()
  })

  it('renders available plans and the current entitlement after successful loading', () => {
    state.plans.data = { data: [{ _id: 'pro-1', name: 'paid', displayName: 'Pro', description: 'Unlimited practice', aiCalls: 'unlimited', durationDays: 30, price: 9.99 }] }
    renderPlans()
    expect(screen.getByText('Free')).toBeTruthy()
    expect(screen.getByText('Unlimited AI calls')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Switch to Pro' })).toBeTruthy()
  })
})

