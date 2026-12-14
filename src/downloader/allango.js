const axios = require('axios');
const qs = require('querystring');
const axiosCookieJarSupport = require('axios-cookiejar-support').wrapper;
const tough = require('tough-cookie');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const prompts = require('prompts');
const HTMLParser = require('node-html-parser');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');

axiosCookieJarSupport(axios);

function logRequestError(err) {
    const status = err?.response?.status;
    if (status) {
        console.log(`HTTP ${status}: ${err.response.statusText || 'Request failed'}`);
    } else {
        console.log(err?.message || err);
    }
}

function toEpochMs(value) {
    if (value == null || value === '') return NaN;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) return NaN;
        return value < 1e11 ? value * 1000 : value;
    }
    if (typeof value === 'string' && /^\d+(\.\d+)?$/.test(value.trim())) {
        const num = Number(value.trim());
        return num < 1e11 ? num * 1000 : num;
    }
    return Date.parse(value);
}

function getLicenseStatus(license, startOfDayMs, endOfDayMs) {
    const list = (Array.isArray(license) ? license : (license ? [license] : []))
        .filter(l => l && typeof l === 'object');
    if (list.length === 0) return { active: false, tag: '(no license)' };
    if (list.some(l => {
        const validFromMs = toEpochMs(l.validFrom);
        const validToMs = l.validTo == null || l.validTo === '' ? Infinity : toEpochMs(l.validTo);
        return !Number.isNaN(validFromMs) && validFromMs <= endOfDayMs && validToMs >= startOfDayMs;
    })) {
        return { active: true, tag: '' };
    }
    if (!list.some(l => toEpochMs(l.validFrom) <= endOfDayMs)) {
        return { active: false, tag: '(not activated)' };
    }
    return { active: false, tag: '(expired)' };
}

function cleanBookType(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return raw.split(/\s+mit\s+|\s+inklusive\s+/i)[0].trim();
}

function resolveBookType(book, productData, edition) {
    if (edition?.type === 'UHB') {
        const comm = (productData?.commercials || []).find(c => c.npNumber === edition.npNumber);
        const uhbCategory = comm?.commercialCategories?.find(c => /handbuch/i.test(c?.label));
        return uhbCategory?.label || 'Unterrichtshandbuch';
    }
    return cleanBookType(book.bookDescription || productData?.bestandteil || book.bestandteil) || book.isbn || 'Book';
}

function resolveOutDir() {
    const cwdOut = path.resolve('./out');
    try {
        if (fs.existsSync(cwdOut) && fs.statSync(cwdOut).isDirectory()) return cwdOut;
    } catch (_) {}
    const baseDir = process.pkg ? path.dirname(process.execPath) : path.resolve(__dirname, '../..');
    return path.join(baseDir, 'out');
}

function resolveUniquePdfPath(outDir, baseName) {
    let finalName = baseName;
    let counter = 1;
    while (fs.existsSync(path.join(outDir, `${finalName}.pdf`))) {
        finalName = `${baseName} (${counter++})`;
    }
    return {
        finalName,
        destPath: path.join(outDir, `${finalName}.pdf`),
    };
}

async function promptDownloadAnother() {
    const { another } = await prompts([{
        type: 'confirm',
        name: 'another',
        message: 'Download another Allango book?',
        initial: false,
    }]);
    return Boolean(another);
}

async function allango(email, passwd, deleteAllOldTempImages) {
    const cookieJar = new tough.CookieJar();
    const axiosInstance = axios.create({
        jar: cookieJar,
        withCredentials: true,
        timeout: 60000,
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        },
    });

    try {
        await axiosInstance.get('https://www.allango.net/');
    } catch (err) {
        logRequestError(err);
        console.log('allango website loading failed - e600');
        return;
    }

    let keycloakData;
    let authUrl;
    try {
        const keycloakRes = await axiosInstance.get('https://www.allango.net/keycloak-eks.json');
        keycloakData = keycloakRes.data;
        if (
            !keycloakData ||
            typeof keycloakData['auth-server-url'] !== 'string' ||
            typeof keycloakData.realm !== 'string' ||
            !keycloakData.resource
        ) {
            throw new Error('Invalid Keycloak configuration received from Allango.');
        }
        const baseServerUrl = keycloakData['auth-server-url'].endsWith('/')
            ? keycloakData['auth-server-url']
            : keycloakData['auth-server-url'] + '/';
        authUrl = baseServerUrl + 'realms/' + encodeURIComponent(keycloakData.realm);
    } catch (err) {
        logRequestError(err);
        console.log('allango keycloak loading failed - e601');
        return;
    }

    let loginActionUrl;
    try {
        const loginPage = await axiosInstance.get(authUrl + '/protocol/openid-connect/auth', {
            params: {
                client_id: keycloakData.resource,
                redirect_uri: 'https://www.allango.net/',
                scope: 'openid',
                nonce: crypto.randomUUID(),
                state: crypto.randomUUID(),
                response_mode: 'fragment',
                response_type: 'code',
                ui_locales: 'en',
            },
            headers: {
                Referer: 'https://www.allango.net/',
                Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
            },
        });
        const loginPageRoot = HTMLParser.parse(loginPage.data);
        loginActionUrl = loginPageRoot.querySelector('form')?.getAttribute('action');
        if (!loginActionUrl) throw new Error('Keycloak login form action URL not found.');
    } catch (err) {
        logRequestError(err);
        console.log('allango login page loading failed - e602');
        return;
    }

    let authCode;
    try {
        const loginRes = await axiosInstance({
            method: 'post',
            url: loginActionUrl,
            data: qs.stringify({
                username: email,
                password: passwd,
                credentialId: '',
            }),
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
            },
            maxRedirects: 0,
            validateStatus: status => status === 302 || status === 200,
        });

        if (!(loginRes.status === 302 && loginRes.headers.location?.startsWith('https://www.allango.net/'))) {
            console.log('allango login failed - e603');
            const errRoot = HTMLParser.parse(loginRes.data);
            const errEl = errRoot.querySelector('#input-error');
            if (errEl) console.log(errEl.textContent.trim());
            return;
        }

        const authRedirectUri = new URL(loginRes.headers.location);
        const hashParams = new URLSearchParams(authRedirectUri.hash.slice(1));
        authCode = hashParams.get('code');
        if (!authCode) throw new Error('Authorization code missing from redirect URL.');
        console.log('logged in');
    } catch (err) {
        logRequestError(err);
        console.log('allango login failed - e603');
        return;
    }

    let token;
    let tokenExpiresAt = 0;
    try {
        const tokenRes = await axiosInstance.post(
            authUrl + '/protocol/openid-connect/token',
            qs.stringify({
                code: authCode,
                grant_type: 'authorization_code',
                client_id: keycloakData.resource,
                redirect_uri: 'https://www.allango.net/',
            }),
            {
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            }
        );
        token = tokenRes.data;
        tokenExpiresAt = Date.now() + Math.max(0, (token.expires_in || 300) - 30) * 1000;
    } catch (err) {
        logRequestError(err);
        console.log('allango token loading failed - e605');
        return;
    }

    async function getAuthHeader() {
        if (Date.now() >= tokenExpiresAt && token.refresh_token) {
            const refreshRes = await axiosInstance.post(
                authUrl + '/protocol/openid-connect/token',
                qs.stringify({
                    grant_type: 'refresh_token',
                    refresh_token: token.refresh_token,
                    client_id: keycloakData.resource,
                }),
                {
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                }
            );
            token = {
                ...token,
                ...refreshRes.data,
                refresh_token: refreshRes.data?.refresh_token || token.refresh_token,
            };
            tokenExpiresAt = Date.now() + Math.max(0, (token.expires_in || 300) - 30) * 1000;
        }
        return `${token.token_type} ${token.access_token}`;
    }

    console.log('loading library');
    const { showall } = await prompts([{
        type: 'toggle',
        name: 'showall',
        message: 'Show all books (including books not owned)',
        initial: false,
    }]);
    if (showall === undefined) return;

    let products;
    try {
        const libraryRes = await axiosInstance.get(
            `https://www.allango.net/api/search/${showall ? 'book' : 'mybook'}?searchString=&page=1&pagesize=100000`,
            {
                headers: { Authorization: await getAuthHeader() },
            }
        );
        products = libraryRes.data?.resultPage?.content;
    } catch (err) {
        logRequestError(err);
        console.log('allango library loading failed - e606');
        return;
    }

    if (!products || products.length === 0) {
        console.log('no books found');
        return;
    }

    const startOfDayMs = new Date().setHours(0, 0, 0, 0);
    const endOfDayMs = new Date().setHours(23, 59, 59, 999);

    const bookChoices = products
        .filter(item => Array.isArray(item.npNumbers) ? item.npNumbers.length > 0 : Boolean(item.npNumbers))
        .map(item => {
            const desc = cleanBookType(item.bookDescription || item.bestandteil) || item.isbn;
            const licStatus = getLicenseStatus(item.license, startOfDayMs, endOfDayMs);
            return {
                title: `${item.title || item.isbn || 'Book'}: ${desc} (${item.isbn}) ${licStatus.tag}`.trim(),
                active: licStatus.active,
                value: item,
            };
        })
        .sort((a, b) => (Number(b.active) - Number(a.active)) || a.title.localeCompare(b.title));

    if (bookChoices.length === 0) {
        console.log('No downloadable books found.');
        return;
    }

    let keepDownloading = true;
    while (keepDownloading) {
        const { book } = await prompts([{
            type: 'autocomplete',
            name: 'book',
            message: 'Select a book',
            warn: "Disabled options don't have downloadable content",
            choices: bookChoices,
        }]);
        if (!book) return;

        let productData;
        try {
            const productRes = await axiosInstance.get('https://www.allango.net/api/product/' + book.id, {
                headers: { Authorization: await getAuthHeader() },
            });
            productData = productRes.data;
        } catch (err) {
            logRequestError(err);
            console.log('allango book loading failed - e607');
            keepDownloading = await promptDownloadAnother();
            continue;
        }

        // Eksdi license-only editions return a /null PDF asset URL.
        const editionChoices = (productData.editions || [])
            .filter(ed => ed.npNumber && !ed.isLicenseOnly)
            .map(ed => {
                const licStatus = getLicenseStatus(ed.license, startOfDayMs, endOfDayMs);
                const editionDesc = ed.editionDescription || ed.type || ed.npNumber;
                return {
                    title: `${ed.type}: ${editionDesc} (${ed.npNumber}) ${licStatus.tag}`.trim(),
                    active: licStatus.active,
                    value: ed,
                };
            })
            .sort((a, b) => Number(b.active) - Number(a.active));

        if (editionChoices.length === 0) {
            console.log('No downloadable PDF editions available for this book.');
            keepDownloading = await promptDownloadAnother();
            continue;
        }

        const { edition } = await prompts([{
            type: 'autocomplete',
            name: 'edition',
            message: 'Select an edition',
            warn: "Disabled options don't have downloadable content",
            choices: editionChoices,
        }]);
        if (!edition) return;

        let pdfAssetUrl;
        try {
            const assetRes = await axiosInstance.get(
                `https://www.allango.net/api/asset/access/public/pdf/${edition.npNumber}/daupdf`,
                {
                    headers: { Authorization: await getAuthHeader() },
                }
            );
            pdfAssetUrl = assetRes.data?.url;
            if (!pdfAssetUrl || pdfAssetUrl.endsWith('/null')) {
                throw new Error(`Allango did not return a valid PDF URL for ${edition.npNumber}.`);
            }
        } catch (err) {
            logRequestError(err);
            console.log('allango book loading failed - e608');
            keepDownloading = await promptDownloadAnother();
            continue;
        }

        const bookType = resolveBookType(book, productData, edition);
        const cleanTitle = (book.title || book.isbn || 'Book').replace(/\s*-\s*Hybride Ausgabe allango$/i, '').trim();
        const editionDesc = edition.editionDescription || edition.type || edition.npNumber;
        const baseName = `${cleanTitle} - ${bookType} - ${editionDesc}_lossless`
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, '')
            .replace(/\s+/g, ' ')
            .trim();

        let partPath;
        try {
            const outDir = resolveOutDir();
            fs.mkdirSync(outDir, { recursive: true });
            const { finalName, destPath } = resolveUniquePdfPath(outDir, baseName);
            partPath = `${destPath}.part`;

            console.log('Starting download of ' + finalName);
            const pdfRes = await axiosInstance.get(pdfAssetUrl, {
                responseType: 'stream',
                timeout: 600000,
                headers: {
                    Referer: 'https://www.allango.net/dau/' + edition.npNumber,
                },
            });

            const totalBytes = Number(pdfRes.headers['content-length']) || 0;
            let loadedBytes = 0;
            let lastReportedPercent = -10;
            let lastReportedMb = 0;

            const progressTracker = new Transform({
                transform(chunk, _encoding, callback) {
                    loadedBytes += chunk.length;
                    if (totalBytes > 0) {
                        const percent = Math.min(100, Math.floor((loadedBytes / totalBytes) * 100));
                        if (percent >= lastReportedPercent + 10 || (percent === 100 && lastReportedPercent < 100)) {
                            console.log(`PDF download: ${percent}%`);
                            lastReportedPercent = percent;
                        }
                    } else if (loadedBytes - lastReportedMb >= 10 * 1024 * 1024) {
                        console.log(`PDF download: ${Math.floor(loadedBytes / 1024 / 1024)} MiB`);
                        lastReportedMb = loadedBytes;
                    }
                    callback(null, chunk);
                },
            });

            // Stream to a .part file first so interrupted downloads never leave a corrupt PDF.
            await pipeline(pdfRes.data, progressTracker, fs.createWriteStream(partPath));
            fs.renameSync(partPath, destPath);
            console.log(`Downloaded ${finalName}.pdf`);
        } catch (err) {
            try {
                if (partPath && fs.existsSync(partPath)) fs.unlinkSync(partPath);
            } catch (_) {}
            logRequestError(err);
            console.log('allango pdf loading failed - e608');
            keepDownloading = await promptDownloadAnother();
            continue;
        }

        keepDownloading = await promptDownloadAnother();
    }
}

module.exports = allango;
