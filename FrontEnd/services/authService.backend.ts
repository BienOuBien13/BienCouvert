// =============================================================================
// SERVICE D'AUTHENTIFICATION (MODE BACKEND)
// Utilise des appels API vers le backend Express au lieu de localStorage.
// Gère l'authentification via JWT et bcrypt côté serveur.
// =============================================================================

import { User, UserProfileData } from '../types';

const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:4000';
// 🔒 Sécurité (audit 26/12) : le JWT ne vit plus que dans le cookie httpOnly.
// LEGACY_TOKEN_KEY ne sert qu'à nettoyer un token résiduel.
const LEGACY_TOKEN_KEY = 'assurclair_token';
const USER_KEY = 'assurclair_current_user';

/**
 * Effectue une requête authentifiée vers le backend
 */
const apiFetch = async (endpoint: string, options: RequestInit = {}) => {
  // 🔒 Sécurité (audit 26/12) : auth par cookie httpOnly uniquement.
  const headers: HeadersInit = {
    'Content-Type': 'application/json',
    ...options.headers,
  };

  const response = await fetch(`${API_URL}/api${endpoint}`, {
    ...options,
    headers,
    credentials: 'include',
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({ message: 'Network error' }));
    throw new Error(error.message || `HTTP ${response.status}`);
  }

  return response.json();
};

export const authService = {
  /**
   * Connexion utilisateur
   */
  login: async (email: string, password: string): Promise<User> => {
    const response = await apiFetch('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    
    localStorage.setItem(USER_KEY, JSON.stringify(response.user));
    
    return response.user;
  },

  /**
   * Inscription utilisateur
   */
  register: async (email: string, password: string): Promise<User> => {
    const response = await apiFetch('/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    
    localStorage.setItem(USER_KEY, JSON.stringify(response.user));
    
    return response.user;
  },

  /**
   * Réinitialisation de mot de passe
   */
  resetPassword: async (email: string, newPassword: string): Promise<void> => {
    await apiFetch('/auth/reset', {
      method: 'POST',
      body: JSON.stringify({ email, newPassword }),
    });
  },

  /**
   * Mise à jour du profil utilisateur
   */
  updateUser: async (userId: string, data: { name: string; email: string; password?: string; currentPassword?: string; profile?: UserProfileData }): Promise<User> => {
    const response = await apiFetch('/auth/me', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
    
    // Mise à jour du cache local
    localStorage.setItem(USER_KEY, JSON.stringify(response.user));
    
    return response.user;
  },

  /**
   * Déconnexion
   */
  logout: (): void => {
    localStorage.removeItem(LEGACY_TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  },

  /**
   * Récupère l'utilisateur actuellement connecté
   */
  getCurrentUser: (): User | null => {
    const userStr = localStorage.getItem(USER_KEY);
    if (!userStr) return null;
    
    try {
      return JSON.parse(userStr);
    } catch {
      return null;
    }
  },

};
