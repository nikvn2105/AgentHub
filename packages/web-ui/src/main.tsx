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

// Fix iOS standalone PWA black-translucent viewport bug (100% leaves a ~59px black gap at bottom)
(() => {
  const nav = navigator as Navigator & { standalone?: boolean };
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)').matches || nav.standalone === true;
  if (!isStandalone) return;

  const measureSafeTop = (): number => {
    const el = document.createElement('div');
    el.style.cssText = 'position:fixed;top:0;height:env(safe-area-inset-top,0px);visibility:hidden;pointer-events:none;';
    document.body.appendChild(el);
    const px = el.getBoundingClientRect().height;
    el.remove();
    return px;
  };

  const applyAppHeight = () => {
    const safeTop = measureSafeTop();
    const isLandscape = window.innerWidth > window.innerHeight;
    const screenH = isLandscape
      ? Math.min(window.screen.width, window.screen.height)
      : Math.max(window.screen.width, window.screen.height);
    const fullH = safeTop > 0 && screenH > window.innerHeight ? screenH : window.innerHeight;
    const vvH = window.visualViewport?.height;
    const keyboardOpen = typeof vvH === 'number' && vvH > 120 && vvH < fullH - 140;
    const targetH = keyboardOpen ? Math.round(vvH) : fullH;
    document.documentElement.style.setProperty('--app-h', `${targetH}px`);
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
