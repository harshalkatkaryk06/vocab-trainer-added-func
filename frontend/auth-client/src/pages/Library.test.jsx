import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import Library from './Library'

const state = vi.hoisted(() => ({ params: null }))

vi.mock('../context/auth-context', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }))
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }))
vi.mock('../queries/library', () => ({
  libraryQueryKey: () => ['library', 'user-1'],
  useLibrary: (_userId, params) => {
    state.params = params
    return {
      data: {
        data: [{ _id: 'word-1', word: 'lucid', partOfSpeech: 'noun', primaryDefinition: 'Clear' }],
        count: 13,
      },
      isFetching: false,
      error: null,
      refetch: vi.fn(),
    }
  },
}))

const renderLibrary = () => render(<MemoryRouter><Library /></MemoryRouter>)

beforeEach(() => { state.params = null })
afterEach(cleanup)

describe('server-paginated library', () => {
  it('requests another page and sends search and part-of-speech filters to the server', async () => {
    renderLibrary()
    expect(state.params).toMatchObject({ page: 1, limit: 6 })
    expect(screen.getByText('Page 1 of 3')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(state.params.page).toBe(2)

    fireEvent.click(screen.getByRole('button', { name: 'Noun' }))
    expect(state.params).toMatchObject({ page: 1, partOfSpeech: 'noun' })

    fireEvent.change(screen.getByRole('textbox', { name: 'Search your library' }), {
      target: { value: 'luci' },
    })
    await waitFor(() => expect(state.params.search).toBe('luci'))
  })
})
