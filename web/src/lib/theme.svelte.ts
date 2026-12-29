// Dark by default; light or "follow the system" is a per-device choice.
export type Theme = 'dark' | 'light' | 'system';
const KEY = 'partslab.theme';
const media = matchMedia('(prefers-color-scheme: light)');

function stored(): Theme {
  const v = localStorage.getItem(KEY);
  return v === 'light' || v === 'system' ? v : 'dark';
}

export const theme = $state<{ choice: Theme }>({ choice: stored() });

export function applyTheme() {
  const light = theme.choice === 'light' || (theme.choice === 'system' && media.matches);
  document.documentElement.classList.toggle('light', light);
  document.querySelector('meta[name="color-scheme"]')?.setAttribute('content', light ? 'light' : 'dark');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#f5f7fa' : '#0b0e13');
}

export function setTheme(t: Theme) {
  theme.choice = t;
  localStorage.setItem(KEY, t);
  applyTheme();
}

media.addEventListener('change', applyTheme);
