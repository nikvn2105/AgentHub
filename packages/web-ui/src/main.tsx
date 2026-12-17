import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from './App';
import './index.css';

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Ignore SW registration failure in dev or non-HTTPS environments
    });
  });
}

// Keep standalone iOS PWA flush with the exact visual viewport (never overshoots or clips MobileNav)
(() => {
  const nav = navigator as Navigator & { standalone?: boolean };
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches || nav.standalone === true;
  if (!isStandalone) return;

  const applyAppHeight = () => {
    const vvH = window.visualViewport?.height;
    const h = typeof vvH === 'number' && vvH > 120 ? Math.round(vvH) : window.innerHeight;
    document.documentElement.style.setProperty('--app-h', `${h}px`);
  };

  applyAppHeight();
  window.addEventListener('resize', applyAppHeight);
  window.addEventListener('orientationchange', () => window.setTimeout(applyAppHeight, 150));
  window.visualViewport?.addEventListener('resize', applyAppHeight);
})();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
