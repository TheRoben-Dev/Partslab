import { mount } from 'svelte';
import './app.css';
import App from './App.svelte';
import { isDesktop } from './lib/platform';
import { applyTheme } from './lib/theme.svelte';

applyTheme();

mount(App, { target: document.getElementById('app')! });

if (!isDesktop && 'serviceWorker' in navigator) {
  // Offline app shell for the PWA (vite-plugin-pwa, autoUpdate).
  void import('virtual:pwa-register').then(({ registerSW }) => registerSW({ immediate: true }));
}
