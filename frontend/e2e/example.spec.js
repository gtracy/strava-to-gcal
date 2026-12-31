import { test, expect } from '@playwright/test';

const IGNORED_CONSOLE_ERRORS = [
    /requestStorageAccess/i,
];

test.describe('Production smoke tests', () => {
    test.beforeEach(async ({ page }) => {
        await page.route('**/config.json', async (route) => {
            await route.fulfill({
                status: 200,
                contentType: 'application/json',
                body: JSON.stringify({
                    VITE_API_URL: 'http://localhost:3000',
                    VITE_GOOGLE_CLIENT_ID: 'ci-test-google-client-id',
                    VITE_STRAVA_CLIENT_ID: 'ci-test-strava-client-id',
                }),
            });
        });
    });

    test('boots without runtime console errors and renders the sign-in screen', async ({ page }) => {
        const pageErrors = [];
        const consoleErrors = [];
        const gaWarnings = [];

        page.on('pageerror', (err) => {
            pageErrors.push(err.message);
        });

        page.on('console', (msg) => {
            const text = msg.text();
            if (msg.type() === 'error') {
                const isIgnored = IGNORED_CONSOLE_ERRORS.some((re) => re.test(text));
                if (!isIgnored) {
                    consoleErrors.push(text);
                }
            } else if (msg.type() === 'warning' && /GA4/i.test(text)) {
                gaWarnings.push(text);
            }
        });

        await page.goto('/');
        await expect(page).toHaveTitle(/Clocking Sweat/);
        await expect(page.getByRole('button', { name: /Continue with Google/i })).toBeVisible();
        await expect(page.getByText(/Something went wrong/i)).toHaveCount(0);

        // Exercise client-side route navigation (triggers GA4 pageview tracking)
        await page.getByRole('link', { name: /help & support/i }).click();
        await expect(page).toHaveURL(/\/support/);
        await expect(page.getByText(/Something went wrong/i)).toHaveCount(0);

        expect(pageErrors, `Uncaught page errors: ${pageErrors.join('\n')}`).toEqual([]);
        expect(consoleErrors, `Console errors: ${consoleErrors.join('\n')}`).toEqual([]);
        expect(gaWarnings, `GA4 warnings: ${gaWarnings.join('\n')}`).toEqual([]);
    });
});
