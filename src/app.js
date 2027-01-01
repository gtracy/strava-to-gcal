const { google } = require('googleapis');
const jwt = require('jsonwebtoken');
const config = require('./config');
const logger = require('./logger');
const queueService = require('./services/queue');
const authService = require('./services/auth');
const googleCalendarService = require('./services/googleCalendar');
const userRepository = require('./repositories/user-repository');
const emailService = require('./services/email');
const axios = require('axios');
const { TokenRevokedError } = require('./utils/api-errors');

const getJwtSecret = async () => {
    return await config.getJwtSecret() || process.env.JWT_SECRET || 'dev-secret-key-do-not-use-in-prod';
};

const createApiError = (message, statusCode, code, cause) => {
    const err = new Error(message);
    err.statusCode = statusCode;
    if (code) err.code = code;
    if (cause) err.cause = cause;
    return err;
};

const verifySession = async (headers, logContext = {}) => {
    const authHeader = headers?.authorization || headers?.Authorization;
    if (!authHeader) {
        throw createApiError('Please sign in to continue.', 401, 'MISSING_AUTH_HEADER');
    }

    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : authHeader.split(' ')[1];
    if (!token) {
        throw createApiError('Please sign in to continue.', 401, 'MISSING_AUTH_HEADER');
    }

    const secret = await getJwtSecret();
    try {
        const decoded = jwt.verify(token, secret);
        logContext.googleUserId = decoded.googleUserId;
        if (decoded.email) {
            logContext.email = decoded.email;
        }
        return decoded.googleUserId;
    } catch (e) {
        if (e.name === 'TokenExpiredError') {
            try {
                const decoded = jwt.verify(token, secret, { ignoreExpiration: true });
                if (decoded?.googleUserId) logContext.googleUserId = decoded.googleUserId;
                if (decoded?.email) logContext.email = decoded.email;
            } catch (_) {
                // Signature invalid or token malformed despite expiry
            }
            if (e.expiredAt) {
                logContext.tokenExpiredAt = e.expiredAt.toISOString();
            }
            throw createApiError('Your session has expired. Please sign in again.', 401, 'SESSION_EXPIRED', e);
        }

        logContext.authErrorName = e.name;
        logContext.authErrorMessage = e.message;
        throw createApiError('Invalid session. Please sign in again.', 401, 'SESSION_INVALID', e);
    }
};

const verifyRecaptcha = async (token) => {
    const secretKey = process.env.RECAPTCHA_SECRET_KEY;
    if (!secretKey) {
        logger.warn('RECAPTCHA_SECRET_KEY not set, skipping verification (Development mode)');
        return true;
    }
    try {
        const response = await axios.post(`https://www.google.com/recaptcha/api/siteverify?secret=${secretKey}&response=${token}`);
        return response.data.success;
    } catch (err) {
        logger.error({ err }, 'reCAPTCHA verification failed');
        return false;
    }
};

const handleError = (error, context = {}) => {
    // Determine status code based on common error types or our explicit throwing
    const statusCode = error.statusCode || error.response?.status || (error.message?.includes('Unauthorized') ? 401 : 500);
    const errorCode = error.code || (statusCode === 500 ? 'INTERNAL_SERVER_ERROR' : undefined);

    const logPayload = {
        err: error,
        statusCode,
        ...(errorCode && { errorCode }),
        ...context
    };

    // Log expected 4xx client/auth errors at warn; unexpected 5xx at error
    if (statusCode >= 500) {
        logger.error(logPayload, 'Unhandled API Error');
    } else {
        logger.warn(logPayload, 'API Request Error');
    }

    const responseBody = {
        error: statusCode === 500 ? 'Internal Server Error' : error.message
    };
    if (errorCode) {
        responseBody.code = errorCode;
    }

    // Return a safe, sanitized client response
    return {
        statusCode,
        headers: { "Access-Control-Allow-Origin": "*" },
        body: JSON.stringify(responseBody)
    };
};

exports.handler = async (event) => {
    logger.debug({
        routeKey: event.routeKey,
        headers: event.headers ? Object.keys(event.headers) : [],
        hasBody: !!event.body
    }, 'Incoming request');

    const { routeKey, rawQueryString, body, headers } = event;
    const logContext = { routeKey };

    try {
        // --- Auth Endpoints ---

        // Handle CORS Preflight
        if (routeKey.startsWith('OPTIONS')) {
            return {
                statusCode: 200,
                headers: {
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "POST, GET, PATCH, DELETE, OPTIONS",
                    "Access-Control-Allow-Headers": "Content-Type, Authorization"
                },
                body: ''
            };
        }

        // POST /auth/google
        if (routeKey === 'POST /auth/google') {
            const { code, redirectUri } = JSON.parse(body);

            // 1. Exchange Code for Tokens
            const tokens = await authService.exchangeGoogleCode(code, redirectUri); // Contains access_token, refresh_token, id_token

            // Verify Google Calendar permissions scope
            if (tokens.scope && !tokens.scope.includes('https://www.googleapis.com/auth/calendar.events')) {
                logger.warn({ scope: tokens.scope }, 'Google authentication rejected: insufficient calendar permissions');
                return {
                    statusCode: 403,
                    headers: { "Access-Control-Allow-Origin": "*" },
                    body: JSON.stringify({
                        error: 'Google Calendar permission was not granted. Please ensure calendar access is allowed when signing in.'
                    })
                };
            }

            // 2. Verify ID Token from the exchange
            if (!tokens.id_token) {
                const err = new Error('No ID Token in Google token exchange');
                err.statusCode = 401;
                throw err;
            }

            const payload = await authService.verifyGoogleToken(tokens.id_token);
            const googleUserId = payload.sub;
            const email = payload.email;
            logContext.googleUserId = googleUserId;
            logContext.email = email;

            // 3. Save/Update User
            let user = await userRepository.getUserByGoogleId(googleUserId);
            if (!user) {
                user = { googleUserId, email, userCreationTime: new Date().toISOString() };
            }

            user.name = payload.name;
            user.firstName = payload.given_name;

            user.googleAccessToken = tokens.access_token;
            if (tokens.refresh_token) {
                user.googleRefreshToken = tokens.refresh_token;
            }
            // Update timestamp maybe? 

            await userRepository.saveUser(user);
            logger.info({ googleUserId }, 'User authenticated with Google');

            const secret = await getJwtSecret();
            const token = jwt.sign({ googleUserId, email }, secret, { expiresIn: '1d' });

            return {
                statusCode: 200,
                headers: { "Access-Control-Allow-Origin": "*" },
                body: JSON.stringify({ user: { googleUserId, email, name: user.name, firstName: user.firstName, hasStrava: !!user.stravaAthleteId, selectedCalendarId: user.selectedCalendarId, metricPreference: user.metricPreference }, token })
            };
        }

        // POST /auth/strava
        if (routeKey === 'POST /auth/strava') {
            const { code } = JSON.parse(body);

            const authorizedGoogleId = await verifySession(headers, logContext);

            const stravaData = await authService.exchangeStravaCode(code);
            // stravaData: access_token, refresh_token, athlete: { id, ... }

            const user = await userRepository.getUserByGoogleId(authorizedGoogleId);
            if (!user) {
                throw createApiError('User not found', 404, 'USER_NOT_FOUND');
            }
            if (user.email && !logContext.email) logContext.email = user.email;

            user.stravaAccessToken = stravaData.access_token;
            user.stravaRefreshToken = stravaData.refresh_token;
            user.stravaAthleteId = String(stravaData.athlete.id);

            // Set a smart default for metric preference if not explicitly set already
            if (!user.metricPreference) {
                const athletePref = stravaData.athlete.measurement_preference;
                const athleteCountry = stravaData.athlete.country;
                if (athletePref === 'meters') {
                    user.metricPreference = 'km';
                } else if (athletePref === 'feet') {
                    user.metricPreference = 'mi';
                } else if (athleteCountry === 'United States') {
                    user.metricPreference = 'mi';
                } else {
                    user.metricPreference = 'km'; // Fallback
                }
                logger.info({ googleUserId: authorizedGoogleId, preference: user.metricPreference }, 'Assigned smart default metric preference');
            }

            await userRepository.saveUser(user);
            logger.info({ googleUserId: authorizedGoogleId, stravaId: user.stravaAthleteId }, 'User connected Strava');

            const lookbackDays = parseInt(process.env.INITIAL_LOOKBACK_DAYS, 10) || 30;
            try {
                await queueService.enqueueActivityFetch(user.stravaAthleteId, lookbackDays);
                logger.info({ googleUserId: authorizedGoogleId, stravaId: user.stravaAthleteId, days: lookbackDays }, 'Triggered automatic lookback activity fetch on Strava connect');
            } catch (queueErr) {
                logger.error({ errMessage: queueErr.message, googleUserId: authorizedGoogleId, stravaId: user.stravaAthleteId }, 'Failed to enqueue automatic lookback activity fetch');
            }

            return { statusCode: 200, headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ success: true }) };
        }

        // GET /user/status
        if (routeKey === 'GET /user/status') {
            const googleUserId = await verifySession(headers, logContext);

            const user = await userRepository.getUserByGoogleId(googleUserId);
            if (!user) {
                throw createApiError('User not found', 404, 'USER_NOT_FOUND');
            }
            if (user.email && !logContext.email) logContext.email = user.email;

            return {
                statusCode: 200,
                headers: { "Access-Control-Allow-Origin": "*" },
                body: JSON.stringify({
                    connected: !!user?.stravaAthleteId,
                    googleUserId,
                    email: user?.email,
                    name: user?.name,
                    firstName: user?.firstName,
                    selectedCalendarId: user?.selectedCalendarId || 'primary',
                    metricPreference: user?.metricPreference || null
                })
            };
        }

        // GET /user/calendars
        if (routeKey === 'GET /user/calendars') {
            const googleUserId = await verifySession(headers, logContext);

            const user = await userRepository.getUserByGoogleId(googleUserId);
            if (!user) {
                throw createApiError('User not found', 404, 'USER_NOT_FOUND');
            }
            if (user.email && !logContext.email) logContext.email = user.email;

            // Refresh Google Token if needed to call Calendar API
            let googleCredentials;
            try {
                googleCredentials = await authService.refreshGoogleToken(user.googleRefreshToken);
            } catch (e) {
                if (e instanceof TokenRevokedError) {
                    throw createApiError('Your Google Calendar access expired or was revoked. Please sign in again to reconnect.', 401, 'GOOGLE_TOKEN_REVOKED', e);
                }
                throw createApiError('Failed to refresh Google token. Please sign in again.', 401, 'GOOGLE_TOKEN_REFRESH_FAILED', e);
            }

            const googleConfig = await config.getGoogle();
            const googleAuthClient = new google.auth.OAuth2(
                googleConfig.clientId,
                googleConfig.clientSecret
            );
            googleAuthClient.setCredentials(googleCredentials);

            let calendars;
            try {
                calendars = await googleCalendarService.listCalendars(googleAuthClient);
            } catch (error) {
                if (error.code === 403 || error.status === 403 || error.message?.includes('Insufficient Permission')) {
                    logger.warn({ googleUserId, errMessage: error.message }, 'Failed to list calendars due to insufficient permissions');
                    return {
                        statusCode: 403,
                        headers: { "Access-Control-Allow-Origin": "*" },
                        body: JSON.stringify({
                            error: 'insufficient_calendar_permissions',
                            message: 'Google Calendar permission is missing or revoked.'
                        })
                    };
                }
                throw error;
            }
            return { statusCode: 200, headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify(calendars) };
        }

        // POST /user/calendars/strava
        if (routeKey === 'POST /user/calendars/strava') {
            const googleUserId = await verifySession(headers, logContext);

            const user = await userRepository.getUserByGoogleId(googleUserId);
            if (!user) {
                throw createApiError('User not found', 404, 'USER_NOT_FOUND');
            }
            if (user.email && !logContext.email) logContext.email = user.email;

            // Refresh Google Token if needed to call Calendar API
            let googleCredentials;
            try {
                googleCredentials = await authService.refreshGoogleToken(user.googleRefreshToken);
            } catch (e) {
                if (e instanceof TokenRevokedError) {
                    throw createApiError('Your Google Calendar access expired or was revoked. Please sign in again to reconnect.', 401, 'GOOGLE_TOKEN_REVOKED', e);
                }
                throw createApiError('Failed to refresh Google token. Please sign in again.', 401, 'GOOGLE_TOKEN_REFRESH_FAILED', e);
            }

            const googleConfig = await config.getGoogle();
            const googleAuthClient = new google.auth.OAuth2(
                googleConfig.clientId,
                googleConfig.clientSecret
            );
            googleAuthClient.setCredentials(googleCredentials);

            // Create Calendar
            let newCalendar;
            try {
                newCalendar = await googleCalendarService.createCalendar(googleAuthClient, 'Strava');
            } catch (error) {
                if (error.code === 403 || error.status === 403 || error.message?.includes('Insufficient Permission')) {
                    logger.warn({ googleUserId, errMessage: error.message }, 'Failed to create calendar due to insufficient permissions');
                    return {
                        statusCode: 403,
                        headers: { "Access-Control-Allow-Origin": "*" },
                        body: JSON.stringify({
                            error: 'insufficient_calendar_permissions',
                            message: 'Google Calendar permission is missing or revoked.'
                        })
                    };
                }
                throw error;
            }

            // Auto Select it for the user
            user.selectedCalendarId = newCalendar.id;
            await userRepository.saveUser(user);

            return {
                statusCode: 200,
                headers: { "Access-Control-Allow-Origin": "*" },
                body: JSON.stringify({
                    success: true,
                    calendarId: newCalendar.id
                })
            };
        }

        // PATCH /user
        if (routeKey === 'PATCH /user') {
            const googleUserId = await verifySession(headers, logContext);

            const updates = JSON.parse(body);
            const user = await userRepository.getUserByGoogleId(googleUserId);
            if (!user) {
                throw createApiError('User not found', 404, 'USER_NOT_FOUND');
            }
            if (user.email && !logContext.email) logContext.email = user.email;

            if (updates.selectedCalendarId) {
                user.selectedCalendarId = updates.selectedCalendarId;
            }
            if (updates.metricPreference) {
                user.metricPreference = updates.metricPreference;
            }

            await userRepository.saveUser(user);
            return { statusCode: 200, headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ success: true, user }) };
        }

        // DELETE /user
        if (routeKey === 'DELETE /user') {
            const googleUserId = await verifySession(headers, logContext);

            const user = await userRepository.getUserByGoogleId(googleUserId);
            if (!user) {
                logger.info({ googleUserId }, 'User already deleted, returning success for graceful disconnect');
                return {
                    statusCode: 200,
                    headers: { "Access-Control-Allow-Origin": "*" },
                    body: JSON.stringify({ success: true, message: 'Account already deleted' })
                };
            }
            if (user.email && !logContext.email) logContext.email = user.email;

            // Concurrently revoke tokens
            const revocations = [];
            if (user.googleRefreshToken) {
                revocations.push(authService.revokeGoogleToken(user.googleRefreshToken));
            } else if (user.googleAccessToken) {
                revocations.push(authService.revokeGoogleToken(user.googleAccessToken));
            }

            if (user.stravaAccessToken) {
                revocations.push(authService.revokeStravaToken(user.stravaAccessToken));
            }

            await Promise.allSettled(revocations);

            // Delete User Record
            await userRepository.deleteUser(googleUserId);

            logger.info({ googleUserId }, 'User account deleted and access revoked');

            return {
                statusCode: 200,
                headers: { "Access-Control-Allow-Origin": "*" },
                body: JSON.stringify({ success: true, message: 'Account deleted successfully' })
            };
        }
        // POST /admin/sync-fetch
        if (routeKey === 'POST /admin/sync-fetch') {
            const { userId, days } = JSON.parse(body);

            // Basic validation
            if (!userId || !days || isNaN(days) || days <= 0) {
                return { statusCode: 400, headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ error: 'Invalid userId or days' }) };
            }
            if (days > 60) {
                return { statusCode: 400, headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ error: 'Days cannot exceed 60' }) };
            }

            // Verify user exists and is connected to Strava
            const user = await userRepository.getUserByStravaAthleteId(userId.toString());
            if (!user) {
                return { statusCode: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ error: 'User not found for given Strava ID' }) };
            }

            // Enqueue the job
            await queueService.enqueueActivityFetch(userId, days);

            return { statusCode: 200, headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ success: true, message: `Enqueued fetch for last ${days} days` }) };
        }

        // POST /support/contact
        if (routeKey === 'POST /support/contact') {
            const { email, subject, details, captchaToken } = JSON.parse(body);

            // 1. Verify reCAPTCHA
            const isValidCaptcha = await verifyRecaptcha(captchaToken);
            if (!isValidCaptcha) {
                const err = new Error('Invalid reCAPTCHA');
                err.statusCode = 400;
                throw err;
            }

            // 2. Validate Fields
            if (!email || !subject || !details) {
                const err = new Error('Missing required fields');
                err.statusCode = 400;
                throw err;
            }

            // 3. Send Email
            await emailService.sendSupportEmail({
                fromEmail: email,
                subject,
                body: details
            });

            return {
                statusCode: 200,
                headers: { "Access-Control-Allow-Origin": "*" },
                body: JSON.stringify({ success: true, message: 'Support message sent!' })
            };
        }

        // --- Webhook Endpoints ---

        // GET /webhook - Verification
        if (routeKey === 'GET /webhook') {
            logger.info({
                raw: event.rawQueryString,
                parsed: event.queryStringParameters
            }, 'Webhook verification endpoint reached v1.2');

            // API Gateway V2 typically provides parsed query strings in event.queryStringParameters
            const params = new URLSearchParams(event.rawQueryString || '');
            const challenge = event.queryStringParameters?.['hub.challenge'] || params.get('hub.challenge');
            const verifyToken = event.queryStringParameters?.['hub.verify_token'] || params.get('hub.verify_token');
            const mode = event.queryStringParameters?.['hub.mode'] || params.get('hub.mode');

            if (mode && verifyToken) {
                if (mode === 'subscribe' && verifyToken === process.env.STRAVA_VERIFY_TOKEN) {
                    logger.info('Webhook subscription verified!');
                    return {
                        statusCode: 200,
                        body: JSON.stringify({ "hub.challenge": challenge })
                    };
                } else {
                    logger.error({ mode, verifyToken, expectedTokenHasValue: !!process.env.STRAVA_VERIFY_TOKEN }, 'Webhook verification failed: token or mode mismatch');
                    return { statusCode: 403, body: 'Forbidden' };
                }
            } else {
                logger.error({
                    rawQueryString: event.rawQueryString,
                    queryStringParameters: event.queryStringParameters
                }, 'Webhook Verification failed: missing mode or verify_token');
                return { statusCode: 403, body: 'Forbidden' };
            }
        }

        // POST /webhook - Event ingestion
        if (routeKey === 'POST /webhook') {
            const payload = JSON.parse(body);
            logger.info({ payload }, 'Received webhook payload');

            const { object_type, aspect_type, object_id, owner_id, updates } = payload;

            // 1. Find User
            const user = await userRepository.getUserByStravaAthleteId(owner_id);
            if (!user) {
                logger.warn({ owner_id }, 'Received webhook for unknown user, ignoring');
                return { statusCode: 200, body: 'Ignored: User not found' };
            }

            // 2. Handle Athlete Deauthorization or other athlete events
            if (object_type === 'athlete') {
                if (updates?.authorized === 'false') {
                    logger.info({ owner_id }, 'Athlete deauthorized app. Disconnecting Strava...');
                    user.stravaAccessToken = null;
                    user.stravaRefreshToken = null;
                    user.stravaAthleteId = null;
                    await userRepository.saveUser(user);
                }
                return { statusCode: 200, body: 'OK' };
            }

            // 3. Ignore other non-activity events
            if (object_type !== 'activity') {
                logger.debug({ object_type }, 'Ignoring non-activity webhook');
                return { statusCode: 200, body: 'OK' };
            }

            // 4. Enqueue the activity message to ActivitySyncQueue
            await queueService.enqueueActivitySync(owner_id, object_id, aspect_type, updates);

            return { statusCode: 200, body: 'OK' };
        }

        return { statusCode: 404, headers: { "Access-Control-Allow-Origin": "*" }, body: JSON.stringify({ error: 'Not Found' }) };

    } catch (error) {
        return handleError(error, logContext);
    }
};
