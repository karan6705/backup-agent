/**
 * Light, dark or the system's choice. The choice is a per-viewer convenience
 * kept in localStorage (wrapped: storage can be unavailable); the page works
 * the same without it.
 */
import { create } from 'zustand';

export type ThemeChoice = 'system' | 'light' | 'dark';
const KEY = 'agent-rooms.theme';

function read(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch {
    return 'system';
  }
}

const media = () => window.matchMedia('(prefers-color-scheme: dark)');

function apply(choice: ThemeChoice): void {
  const dark = choice === 'dark' || (choice === 'system' && media().matches);
  document.documentElement.classList.toggle('dark', dark);
}

interface Theme {
  choice: ThemeChoice;
  set(choice: ThemeChoice): void;
}

export const useTheme = create<Theme>((set) => ({
  choice: 'system',
  set: (choice) => {
    try {
      localStorage.setItem(KEY, choice);
    } catch {
      // Not remembered; still applied.
    }
    apply(choice);
    set({ choice });
  },
}));

/** Apply the saved choice before the first paint, and follow the system while on "system". */
export function initTheme(): void {
  const choice = read();
  useTheme.setState({ choice });
  apply(choice);
  media().addEventListener('change', () => apply(useTheme.getState().choice));
}
