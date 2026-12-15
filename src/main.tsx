import { Capacitor } from '@capacitor/core';
import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './ui/ErrorBoundary.tsx';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
);

// Register the lightweight PWA service worker for the optional hosted-web-app route.
// Capacitor APK builds continue to load the bundled local assets.
// Service workers are useful for the hosted PWA, but should stay disabled
// inside Capacitor's native WebView to avoid stale shell/plugin-injection issues.
if (import.meta.env.PROD && !Capacitor.isNativePlatform() && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch((error) => {
      console.warn('Solis Isle service worker registration failed:', error);
    });
  });
}
