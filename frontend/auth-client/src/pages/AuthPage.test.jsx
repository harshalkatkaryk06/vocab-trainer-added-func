import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import AuthPage from './AuthPage'

const { auth } = vi.hoisted(() => ({
  auth: {
    login: vi.fn(),
    register: vi.fn(),
    loginWithGoogle: vi.fn(),
  },
}))

vi.mock('../context/auth-context', () => ({ useAuth: () => auth }))
vi.mock('../context/useTheme', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@react-oauth/google', () => ({
  GoogleLogin: () => <button type="button">Continue with Google</button>,
}))

const renderPage = () => render(
  <MemoryRouter>
    <AuthPage />
  </MemoryRouter>,
)

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => cleanup())

describe('AuthPage', () => {
  it('submits login credentials and renders an API error for the user', async () => {
    auth.login.mockRejectedValue({ response: { data: { message: 'Invalid credentials' } } })
    renderPage()
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'reader@example.invalid' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong-pass-123' } })
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))

    await waitFor(() => expect(auth.login).toHaveBeenCalledWith('reader@example.invalid', 'wrong-pass-123', true))
    expect((await screen.findByRole('alert')).textContent).toContain('Invalid credentials')
  })

  it('registers and returns to login mode after a successful response', async () => {
    auth.register.mockResolvedValue({ success: true })
    renderPage()
    fireEvent.click(screen.getByRole('tab', { name: 'Create account' }))
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Word Learner' } })
    fireEvent.change(screen.getByLabelText('Email address'), { target: { value: 'learner@example.invalid' } })
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'strong-pass-123' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }))

    await waitFor(() => expect(auth.register).toHaveBeenCalledWith('Word Learner', 'learner@example.invalid', 'strong-pass-123'))
    expect(await screen.findByRole('heading', { name: 'Sign in to your account' })).toBeTruthy()
    expect(screen.getByLabelText('Password').value).toBe('')
  })
})


