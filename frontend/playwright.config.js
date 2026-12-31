import { defineConfig, devices } from '@playwright/test';

const usePreview = Boolean(process.env.CI || process.env.PLAYWRIGHT_PREVIEW);
const port = usePreview ? 4173 : 5173;
const baseURL = `http://localhost:${port}`;

export default defineConfig({
    testDir: './e2e',
    fullyParallel: true,
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 2 : 0,
    workers: process.env.CI ? 1 : undefined,
    reporter: process.env.CI ? 'list' : [['html', { open: 'never' }]],
    use: {
        baseURL,
        trace: 'on-first-retry',
    },
    projects: [
        {
            name: 'chromium',
            use: { ...devices['Desktop Chrome'] },
        },
    ],
    webServer: {
        command: usePreview
            ? `npm run preview -- --port ${port} --strictPort`
            : `npm run dev -- --port ${port}`,
        url: baseURL,
        reuseExistingServer: !process.env.CI,
    },
});
