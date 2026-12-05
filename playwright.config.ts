import { defineConfig, devices } from '@playwright/test';

/**
 * Configuración Playwright del E2E sintético.
 *
 * - Todo ocurre contra 127.0.0.1:3100 (servidor de pruebas) y el emulador Firestore 127.0.0.1:8080.
 * - Un único worker: las pruebas comparten el mismo emulador y la misma semilla.
 * - Sin reintentos automáticos: un fallo debe verse como tal, no enmascararse.
 * - Evidencias en test-results/ y playwright-report/ (gitignored); screenshots y trazas
 *   solo en fallo.
 */
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'app.spec.ts',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: 0,
  reporter: [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  outputDir: 'test-results',
  use: {
    baseURL: process.env.E2E_BASE_URL || 'http://127.0.0.1:3100',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    ...(process.env.E2E_CHROMIUM_EXECUTABLE ? { launchOptions: { executablePath: process.env.E2E_CHROMIUM_EXECUTABLE } } : {}),
    locale: 'es-ES',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
