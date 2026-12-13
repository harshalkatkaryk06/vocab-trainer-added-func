import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import Search from './SearchPage'
import { saveWord, searchWord } from '../api/words'

const state = vi.hoisted(() => ({
  library: null,
  queryClient: null,
}))

vi.mock('../context/auth-context', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }))
vi.mock('../api/words', () => ({
  saveWord: vi.fn(),
  searchWord: vi.fn(),
}))
vi.mock('../queries/library', () => ({
  libraryQueryKey: () => ['library', 'user-1'],
  useLibrary: () => ({ data: state.library }),
}))
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => state.queryClient }))

beforeEach(() => {
  state.library = {
    success: true,
    data: [{ _id: 'word-1', word: 'lucid' }],
    count: 1,
  }
  state.queryClient = {
    getQueryData: () => state.library,
    getQueryState: () => ({ dataUpdatedAt: 123 }),
    setQueryData: (_key, update) => { state.library = update(state.library) },
    invalidateQueries: vi.fn(),
  }
})
afterEach(cleanup)

describe('Search library response', () => {
  it('reads saved words from the paginated library response', () => {
    render(<Search />)

    expect(screen.queryByRole('button', { name: 'lucid' })).toBeNull()
    expect(screen.getByRole('button', { name: 'ephemeral' })).toBeTruthy()
  })

  it('updates the paginated library cache after saving a searched word', async () => {
    searchWord.mockResolvedValue({
      data: {
        success: true,
        source: 'ai',
        data: { word: 'ephemeral', primaryDefinition: 'Short-lived.' },
      },
    })
    saveWord.mockResolvedValue({
      data: { success: true, data: { _id: 'word-2', word: 'ephemeral' } },
    })
    render(<Search />)

    fireEvent.click(screen.getByRole('button', { name: 'ephemeral' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Save word' }))

    await waitFor(() => expect(state.library.data.map(({ word }) => word)).toEqual(['ephemeral', 'lucid']))
    expect(state.library.count).toBe(1)
  })
})
