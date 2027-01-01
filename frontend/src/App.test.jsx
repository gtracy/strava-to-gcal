import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import axios from 'axios';
import App from './App';
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('axios');

// Mock the Google OAuth hook
vi.mock('@react-oauth/google', () => ({
    useGoogleLogin: () => vi.fn(),
    GoogleOAuthProvider: ({ children }) => <div>{children}</div>
}));

const makeJwt = (payload) => {
    const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const body = btoa(JSON.stringify(payload));
    return `${header}.${body}.sig`;
};

describe('App', () => {
    beforeEach(() => {
        localStorage.clear();
        vi.clearAllMocks();
    });

    it('renders without crashing', () => {
        render(
            <MemoryRouter>
                <App />
            </MemoryRouter>
        );
        expect(screen.getByText(/Continue with Google/i)).toBeInTheDocument();
    });

    it('proactively logs out and shows message when stored JWT is expired', async () => {
        const expiredToken = makeJwt({ googleUserId: '123', exp: Math.floor(Date.now() / 1000) - 60 });
        localStorage.setItem('strava_gcal_user', JSON.stringify({ googleUserId: '123', email: 'test@example.com' }));
        localStorage.setItem('strava_gcal_token', expiredToken);

        render(
            <MemoryRouter>
                <App />
            </MemoryRouter>
        );

        await waitFor(() => {
            expect(screen.getByRole('alert')).toHaveTextContent('Your session has expired. Please sign in again.');
        });
        expect(axios.get).not.toHaveBeenCalled();
        expect(localStorage.getItem('strava_gcal_token')).toBeNull();
    });

    it('shows reconnect message when calendars API returns GOOGLE_TOKEN_REVOKED', async () => {
        const validToken = makeJwt({ googleUserId: '123', exp: Math.floor(Date.now() / 1000) + 3600 });
        localStorage.setItem('strava_gcal_user', JSON.stringify({ googleUserId: '123', email: 'test@example.com' }));
        localStorage.setItem('strava_gcal_token', validToken);

        axios.get.mockRejectedValueOnce({
            response: {
                status: 401,
                data: {
                    code: 'GOOGLE_TOKEN_REVOKED',
                    error: 'Your Google Calendar access expired or was revoked. Please sign in again to reconnect.'
                }
            }
        });

        render(
            <MemoryRouter>
                <App />
            </MemoryRouter>
        );

        await waitFor(() => {
            expect(screen.getByRole('alert')).toHaveTextContent(
                'Your Google Calendar access expired or was revoked. Please sign in again to reconnect.'
            );
        });
        expect(localStorage.getItem('strava_gcal_token')).toBeNull();
    });
});
