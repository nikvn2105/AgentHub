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

// Only override standalone 100vh while iOS software keyboard is actually open
(() => {
  const nav = navigator as Navigator & { standalone?: boolean };
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches || nav.standalone === true;
  if (!isStandalone || !window.visualViewport) return;

  const syncKeyboardHeight = () => {
    const vvH = window.visualViewport?.height ?? window.innerHeight;
    if (vvH > 120 && vvH < window.innerHeight - 120) {
      document.documentElement.style.setProperty('--kb-h', `${Math.round(vvH)}px`);
    } else {
      document.documentElement.style.removeProperty('--kb-h');
    }
  };

  syncKeyboardHeight();
  window.visualViewport.addEventListener('resize', syncKeyboardHeight);
  window.addEventListener('orientationchange', () => window.setTimeout(syncKeyboardHeight, 150));
})();

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
