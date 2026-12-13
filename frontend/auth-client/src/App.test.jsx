import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import App from './App'

const { session } = vi.hoisted(() => ({ session: { user: null, loading: false } }))

vi.mock('./context/auth-context', async () => {
  const { createContext } = await import('react')
  const AuthContext = createContext(session)
  return {
    AuthContext,
    useAuth: () => session,
  }
})
vi.mock('./context/AuthContext', () => ({ AuthProvider: ({ children }) => children }))
vi.mock('./context/ThemeContext', () => ({ ThemeProvider: ({ children }) => children }))
vi.mock('./components/ThemeToggle', () => ({ default: () => null }))
vi.mock('./components/Navbar', () => ({ default: () => null }))
vi.mock('./components/AdminLayout', () => ({ default: ({ children }) => <div>{children}</div> }))
vi.mock('./pages/AuthPage', () => ({ default: () => <h1>Sign in page</h1> }))
vi.mock('./pages/SearchPage', () => ({ default: () => <h1>Search workspace</h1> }))
vi.mock('./pages/Library', () => ({ default: () => <h1>Private library</h1> }))
vi.mock('./pages/admin/AdminOverview', () => ({ default: () => <h1>Admin dashboard</h1> }))

const openRoute = (path) => {
  window.history.replaceState({}, '', path)
  render(<App />)
}

beforeEach(() => {
  session.user = null
  session.loading = false
})
afterEach(cleanup)

describe('application route access', () => {
  it('shows sign-in for protected destinations when no user session exists', async () => {
    openRoute('/library')
    expect(await screen.findByRole('heading', { name: 'Sign in page' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Private library' })).toBeNull()
  })

  it('redirects a regular user away from the admin dashboard', async () => {
    session.user = { id: 'user-1', role: 'user' }
    openRoute('/admin/overview')
    expect(await screen.findByRole('heading', { name: 'Search workspace' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Admin dashboard' })).toBeNull()
  })

  it('renders the admin dashboard for an authorized role', async () => {
    session.user = { id: 'admin-1', role: 'admin' }
    openRoute('/admin/overview')
    expect(await screen.findByRole('heading', { name: 'Admin dashboard' })).toBeTruthy()
  })
})

