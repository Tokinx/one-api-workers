import { create } from 'zustand'
import { apiClient } from '@/api/client'
import { clearScopedCacheByPrefix } from '@/lib/local-cache'
import { type AdminLoginResponse } from '@/types'
import { clearAdminCredentials } from '@/lib/admin-auth'
import i18n from '@/i18n'

interface AuthState {
  isAuthenticated: boolean
  isLoading: boolean
  error: string | null
  showAuthModal: boolean
  loginWithPasskey: () => Promise<void>
  startLogin: (token: string) => Promise<AdminLoginResponse>
  verifyLogin: (challengeId: string, code: string) => Promise<void>
  logout: () => Promise<void>
  checkAuth: () => Promise<void>
  openAuthModal: () => void
  closeAuthModal: () => void
}

export const useAuthStore = create<AuthState>((set) => ({
  isAuthenticated: false,
  isLoading: true,
  error: null,
  showAuthModal: false,

  loginWithPasskey: async () => {
    const result = await apiClient.loginWithPasskey()
    if (result.data?.requiresVerification !== false) throw new Error(i18n.t('auth.loginResponseInvalid'))
    clearAdminCredentials()
    set({ isAuthenticated: true, isLoading: false, showAuthModal: false, error: null })
  },

  startLogin: async (token: string) => {
    set({ isLoading: true, error: null })

    try {
      const response = await apiClient.startAdminLogin(token)
      const loginResult = response.data as AdminLoginResponse

      if (!loginResult) {
        throw new Error(i18n.t('auth.loginResponseInvalid'))
      }

      clearAdminCredentials()

      if (!loginResult.requiresVerification) {
        set({ isAuthenticated: true, isLoading: false, showAuthModal: false })
        return loginResult
      }

      if (!loginResult.challengeId) {
        throw new Error(i18n.t('auth.loginMissingChallenge'))
      }

      set({ isAuthenticated: false, isLoading: false })
      return loginResult
    } catch (error) {
      clearAdminCredentials()
      set({
        isAuthenticated: false,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Authentication failed',
      })
      throw error
    }
  },

  verifyLogin: async (challengeId: string, code: string) => {
    set({ isLoading: true, error: null })

    try {
      const response = await apiClient.verifyAdminLogin(challengeId, code)
      const loginResult = response.data as AdminLoginResponse

      if (!loginResult || loginResult.requiresVerification) {
        throw new Error(i18n.t('auth.verificationSessionFailed'))
      }

      clearAdminCredentials()
      set({ isAuthenticated: true, isLoading: false, showAuthModal: false })
    } catch (error) {
      clearAdminCredentials()
      set({
        isAuthenticated: false,
        isLoading: false,
        error: error instanceof Error ? error.message : 'Verification failed',
      })
      throw error
    }
  },

  logout: async () => {
    try {
      await apiClient.logoutAdmin()
    } catch {
      // ignore logout errors and clear local state anyway
    }

    clearScopedCacheByPrefix('analytics:')
    clearScopedCacheByPrefix('usage-logs:')
    clearAdminCredentials()
    set({ isAuthenticated: false, error: null })
  },

  checkAuth: async () => {
    set({ isLoading: true })
    try {
      clearAdminCredentials()
      await apiClient.checkAuth()
      set({ isAuthenticated: true, isLoading: false })
    } catch (error) {
      clearAdminCredentials()
      set({ isAuthenticated: false, isLoading: false })
    }
  },

  openAuthModal: () => set({ showAuthModal: true }),
  closeAuthModal: () => set({ showAuthModal: false }),
}))
