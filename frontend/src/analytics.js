import ReactGAImport from 'react-ga4';

/**
 * Resolve the GA4 client across both dev/Vitest ESM interop and Vite 8 (Rolldown)
 * strict Node-mode CJS interop, where default-importing a Babel-compiled CJS module
 * yields `{ default: GA4Instance, ReactGAImplementation }` instead of `GA4Instance`.
 */
export function resolveGA4Client(mod = ReactGAImport) {
  if (mod && typeof mod.initialize === 'function') {
    return mod;
  }
  if (mod?.default && typeof mod.default.initialize === 'function') {
    return mod.default;
  }
  return null;
}

const gaClient = resolveGA4Client();

export function initAnalytics(measurementId) {
  try {
    if (gaClient && typeof gaClient.initialize === 'function') {
      gaClient.initialize(measurementId);
    } else {
      console.warn('GA4 client unavailable: initialize is not a function');
    }
  } catch (err) {
    console.warn('Failed to initialize GA4:', err);
  }
}

export function trackPageView(page) {
  try {
    if (gaClient && typeof gaClient.send === 'function') {
      gaClient.send({ hitType: 'pageview', page });
    }
  } catch (err) {
    console.warn('Failed to send GA4 pageview:', err);
  }
}

export function trackEvent(params) {
  try {
    if (gaClient && typeof gaClient.event === 'function') {
      gaClient.event(params);
    }
  } catch (err) {
    console.warn('Failed to send GA4 event:', err);
  }
}
