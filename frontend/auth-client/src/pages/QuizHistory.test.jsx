import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import QuizHistory from './QuizHistory'

const state = vi.hoisted(() => ({
  query: { data: undefined, isPending: false, error: null, refetch: vi.fn() },
  pages: [],
}))

vi.mock('../context/auth-context', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }))
vi.mock('../queries/subscriptions', () => ({
  useQuizAttempts: (_userId, page) => {
    state.pages.push(page)
    return state.query
  },
}))

const renderHistory = () => render(<MemoryRouter><QuizHistory /></MemoryRouter>)

beforeEach(() => {
  state.query = { data: undefined, isPending: false, error: null, refetch: vi.fn() }
  state.pages = []
})
afterEach(cleanup)

describe('quiz history states', () => {
  it('distinguishes an API failure from a genuinely empty history and allows retry', () => {
    state.query.error = { response: { data: { message: 'History is unavailable' } } }
    renderHistory()
    expect(screen.getByRole('alert').textContent).toContain('History is unavailable')
    expect(screen.queryByText('No quizzes saved yet.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(state.query.refetch).toHaveBeenCalledOnce()
  })

  it('shows the empty state only after a successful empty response', () => {
    state.query.data = { data: [] }
    renderHistory()
    expect(screen.getByText('No quizzes saved yet.')).toBeTruthy()
  })

  it('requests the next server page without changing the full-history summary', () => {
    state.query.data = {
      data: [{ _id: 'attempt-1', score: 8, total: 10, percentage: 80, questions: [], createdAt: '2026-01-01' }],
      count: 11,
      limit: 10,
      summary: { average: 70, best: 100 },
    }
    renderHistory()
    expect(screen.getByText('11')).toBeTruthy()
    expect(screen.getByText('70%')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(state.pages.at(-1)).toBe(2)
    expect(screen.getByText('Page 2 of 2')).toBeTruthy()
  })
})
