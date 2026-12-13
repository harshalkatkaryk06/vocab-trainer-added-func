import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { AuthProvider } from './AuthContext'
import { useAuth } from './auth-context'

const api = vi.hoisted(() => ({
  loginUser: vi.fn(),
  registerUser: vi.fn(),
  googleLogin: vi.fn(),
  logoutUser: vi.fn(),
  getMe: vi.fn(),
  updateMe: vi.fn(),
  setAccessToken: vi.fn(),
  refreshAccessToken: vi.fn(),
  setTokenRefreshedHandler: vi.fn(),
  setAuthFailureHandler: vi.fn(),
}))

vi.mock('../api/auth', () => ({
  loginUser: api.loginUser,
  registerUser: api.registerUser,
  googleLogin: api.googleLogin,
  logoutUser: api.logoutUser,
  getMe: api.getMe,
  updateMe: api.updateMe,
}))
vi.mock('../api/axios', () => ({
  setAccessToken: api.setAccessToken,
  refreshAccessToken: api.refreshAccessToken,
  setTokenRefreshedHandler: api.setTokenRefreshedHandler,
  setAuthFailureHandler: api.setAuthFailureHandler,
}))

function SessionControls() {
  const { user, loading, login, logout } = useAuth()
  return (
    <div>
      <span>{loading ? 'loading' : user?.email || 'signed out'}</span>
      <button onClick={() => login('reader@example.invalid', 'secret-pass-1').catch(() => {})}>Sign in</button>
      <button onClick={logout}>Sign out</button>
    </div>
  )
}

const renderProvider = () => render(
  <AuthProvider>
    <SessionControls />
  </AuthProvider>,
)

beforeEach(() => {
  vi.clearAllMocks()
  api.refreshAccessToken.mockResolvedValue('invalid.jwt.token')
  api.getMe.mockResolvedValue({ data: { success: true, user: { _id: 'user-1', email: 'reader@example.invalid', role: 'user' } } })
  api.logoutUser.mockResolvedValue({ data: { success: true } })
})
afterEach(() => cleanup())

describe('AuthProvider session behavior', () => {
  it('restores a session from the refresh cookie and loads the current user', async () => {
    renderProvider()
    expect(await screen.findByText('reader@example.invalid')).toBeTruthy()
    expect(api.refreshAccessToken).toHaveBeenCalledOnce()
    expect(api.getMe).toHaveBeenCalledOnce()
  })

  it('clears local session state after logout', async () => {
    renderProvider()
    await screen.findByText('reader@example.invalid')
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(screen.getByText('signed out')).toBeTruthy())
    expect(api.logoutUser).toHaveBeenCalledOnce()
    expect(api.setAccessToken).toHaveBeenLastCalledWith(null)
  })

  it('does not establish a user session when login fails', async () => {
    api.loginUser.mockRejectedValue(new Error('network failure'))
    api.refreshAccessToken.mockRejectedValueOnce(new Error('no existing session'))
    renderProvider()
    await screen.findByText('signed out')
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
    await waitFor(() => expect(api.loginUser).toHaveBeenCalledOnce())
    expect(screen.getByText('signed out')).toBeTruthy()
    expect(api.setAccessToken).not.toHaveBeenCalledWith('access-token')
  })
})

