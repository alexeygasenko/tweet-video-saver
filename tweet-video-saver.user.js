// ==UserScript==
// @name         Tweet Video Saver (X / Twitter)
// @namespace    https://github.com/alexeygasenko/tweet-video-saver
// @version      1.0.0
// @description  Скачивание видео и GIF из постов и процитированных постов X (Twitter). Кнопка загрузки добавляется сразу после кнопки «Поделиться».
// @author       alexeygasenko
// @homepageURL  https://github.com/alexeygasenko/tweet-video-saver
// @supportURL   https://github.com/alexeygasenko/tweet-video-saver/issues
// @downloadURL  https://raw.githubusercontent.com/alexeygasenko/tweet-video-saver/main/tweet-video-saver.user.js
// @updateURL    https://raw.githubusercontent.com/alexeygasenko/tweet-video-saver/main/tweet-video-saver.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @match        https://mobile.x.com/*
// @match        https://mobile.twitter.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_download
// @grant        GM_addStyle
// @grant        unsafeWindow
// @connect      api.fxtwitter.com
// @connect      video.twimg.com
// @connect      pbs.twimg.com
// @connect      x.com
// @connect      twitter.com
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const SCRIPT_ID = 'xvd';
    const BTN_ATTR = 'data-xvd-download-btn';
    const POPOVER_ID = 'xvd-popover';
    const TOAST_CONTAINER_ID = 'xvd-toast-container';
    const SVG_NS = 'http://www.w3.org/2000/svg';
    const MAX_CACHE_SIZE = 2000;

    const pageWindow = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

    /**
     * Cache: tweetId -> {
     *   id: string,
     *   screenName: string,
     *   quotedTweetId: string | null,
     *   videos: Array<{
     *     mediaId: string,
     *     type: 'video' | 'gif',
     *     durationMs: number,
     *     width: number,
     *     height: number,
     *     thumbnailUrl: string,
     *     variants: Array<{ url: string, bitrate: number, width: number, height: number, label: string }>
     *   }>
     * }
     */
    const tweetCache = new Map();
    let scanTimer = null;
    let activePopover = null;
    let activePopoverCleanup = null;

    // -------------------------------------------------------------------------
    // Utility Helpers
    // -------------------------------------------------------------------------

    function setCacheEntry(entry) {
        if (!entry || !entry.id) return;
        const existing = tweetCache.get(entry.id);
        if (existing) {
            const merged = {
                id: entry.id,
                screenName: entry.screenName || existing.screenName || '',
                quotedTweetId: entry.quotedTweetId || existing.quotedTweetId || null,
                videos:
                    entry.videos && entry.videos.length > 0
                        ? entry.videos
                        : existing.videos || [],
            };
            tweetCache.set(entry.id, merged);
        } else {
            if (tweetCache.size >= MAX_CACHE_SIZE) {
                const oldestKey = tweetCache.keys().next().value;
                if (oldestKey !== undefined) tweetCache.delete(oldestKey);
            }
            tweetCache.set(entry.id, {
                id: entry.id,
                screenName: entry.screenName || '',
                quotedTweetId: entry.quotedTweetId || null,
                videos: entry.videos || [],
            });
        }
    }

    function parseStatusIdFromUrl(urlStr) {
        if (!urlStr || typeof urlStr !== 'string') return null;
        const match = urlStr.match(/\/status\/(\d+)/);
        return match ? match[1] : null;
    }

    function parseResolutionFromUrl(url) {
        if (!url || typeof url !== 'string') return { width: 0, height: 0 };
        const m = url.match(/\/(\d{2,4})x(\d{2,4})\//);
        if (!m) return { width: 0, height: 0 };
        return { width: parseInt(m[1], 10) || 0, height: parseInt(m[2], 10) || 0 };
    }

    function formatBitrate(bitrate) {
        if (!bitrate || bitrate <= 0) return '';
        if (bitrate >= 1000000) return (bitrate / 1000000).toFixed(1) + ' Mbps';
        return Math.round(bitrate / 1000) + ' Kbps';
    }

    function formatDuration(ms) {
        if (!ms || ms <= 0) return '';
        const totalSec = Math.round(ms / 1000);
        const mins = Math.floor(totalSec / 60);
        const secs = totalSec % 60;
        return mins + ':' + String(secs).padStart(2, '0');
    }

    function buildVariantLabel(variant, fallbackWidth, fallbackHeight) {
        const w = variant.width || fallbackWidth || 0;
        const h = variant.height || fallbackHeight || 0;
        const res = w && h ? `${w}×${h}` : 'MP4';
        const br = formatBitrate(variant.bitrate);
        return br ? `${res} (${br})` : res;
    }

    function normalizeVariants(rawVariants, fallbackWidth, fallbackHeight) {
        if (!Array.isArray(rawVariants)) return [];
        const seen = new Set();
        const mp4s = [];

        for (const v of rawVariants) {
            if (!v || !v.url) continue;
            const ct = String(v.content_type || v.container || '').toLowerCase();
            const isMp4 =
                ct.includes('mp4') ||
                (v.url.includes('.mp4') && !ct.includes('mpegurl') && !v.url.includes('.m3u8'));
            if (!isMp4) continue;
            if (seen.has(v.url)) continue;
            seen.add(v.url);

            const parsed = parseResolutionFromUrl(v.url);
            const width = v.width || parsed.width || 0;
            const height = v.height || parsed.height || 0;
            const bitrate = Number(v.bitrate) || 0;

            mp4s.push({
                url: v.url,
                bitrate,
                width,
                height,
                label: buildVariantLabel({ width, height, bitrate }, fallbackWidth, fallbackHeight),
            });
        }

        mp4s.sort((a, b) => {
            if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
            return b.width * b.height - a.width * a.height;
        });

        return mp4s;
    }

    function sanitizeFilenamePart(str) {
        return String(str || '')
            .replace(/[^a-zA-Z0-9._-]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 64);
    }

    function buildFilename(item, variant, index, totalCount) {
        const user = sanitizeFilenamePart(item.screenName || 'x_user');
        const id = sanitizeFilenamePart(item.tweetId || Date.now());
        const quoteSuffix = item.source === 'quote' ? '_quote' : '';
        const idxSuffix = totalCount > 1 ? `_${index + 1}` : '';
        const w = variant.width || item.width || 0;
        const h = variant.height || item.height || 0;
        const resSuffix = w && h ? `_${w}x${h}` : '';
        return `${user}_${id}${quoteSuffix}${idxSuffix}${resSuffix}.mp4`;
    }

    // -------------------------------------------------------------------------
    // Layer 1: Passive Network Interception (X GraphQL / REST responses)
    // -------------------------------------------------------------------------

    function unwrapTweetObject(obj) {
        if (!obj || typeof obj !== 'object') return null;
        if (obj.__typename === 'TweetWithVisibilityResults' && obj.tweet) {
            return unwrapTweetObject(obj.tweet);
        }
        if (obj.result && typeof obj.result === 'object') {
            return unwrapTweetObject(obj.result);
        }
        return obj;
    }

    function extractVideosFromMediaArray(mediaList) {
        if (!Array.isArray(mediaList)) return [];
        const videos = [];
        const seenMediaIds = new Set();

        for (const m of mediaList) {
            if (!m || typeof m !== 'object') continue;
            if (m.type !== 'video' && m.type !== 'animated_gif') continue;

            const mediaId = String(m.id_str || m.media_key || m.id || '');
            if (mediaId && seenMediaIds.has(mediaId)) continue;

            const width = m.original_info?.width || m.sizes?.large?.w || 0;
            const height = m.original_info?.height || m.sizes?.large?.h || 0;
            const variants = normalizeVariants(m.video_info?.variants, width, height);
            if (variants.length === 0) continue;

            if (mediaId) seenMediaIds.add(mediaId);
            videos.push({
                mediaId,
                type: m.type === 'animated_gif' ? 'gif' : 'video',
                durationMs: Number(m.video_info?.duration_millis) || 0,
                width: variants[0].width || width,
                height: variants[0].height || height,
                thumbnailUrl: m.media_url_https || m.media_url || '',
                variants,
            });
        }
        return videos;
    }

    function extractVideosFromUnifiedCard(tweetObj) {
        try {
            const bindingValues = tweetObj?.card?.legacy?.binding_values;
            if (!Array.isArray(bindingValues)) return [];
            const unified = bindingValues.find((b) => b && b.key === 'unified_card');
            const rawJson = unified?.value?.string_value;
            if (!rawJson) return [];
            const parsed = JSON.parse(rawJson);
            if (!parsed || !parsed.media_entities) return [];
            return extractVideosFromMediaArray(Object.values(parsed.media_entities));
        } catch (_) {
            return [];
        }
    }

    function extractTweetNode(rawNode) {
        const node = unwrapTweetObject(rawNode);
        if (!node || typeof node !== 'object') return false;

        const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : null;
        const id = node.rest_id || legacy?.id_str || node.id_str;
        if (!id || !/^\d+$/.test(String(id))) return false;
        if (!legacy && !node.extended_entities && !node.card) return false;

        const userResult = unwrapTweetObject(node.core?.user_results?.result || node.core?.user_results);
        const screenName =
            userResult?.core?.screen_name ||
            userResult?.legacy?.screen_name ||
            node.user?.screen_name ||
            '';

        const mediaSources = [
            legacy?.extended_entities?.media,
            legacy?.entities?.media,
            node.extended_entities?.media,
        ];

        let videos = [];
        for (const src of mediaSources) {
            if (Array.isArray(src) && src.length > 0) {
                videos = extractVideosFromMediaArray(src);
                if (videos.length > 0) break;
            }
        }
        if (videos.length === 0) {
            videos = extractVideosFromUnifiedCard(node);
        }

        let quotedTweetId = legacy?.quoted_status_id_str ? String(legacy.quoted_status_id_str) : null;
        if (node.quoted_status_result) {
            const quotedNode = unwrapTweetObject(node.quoted_status_result);
            const qId = quotedNode?.rest_id || quotedNode?.legacy?.id_str;
            if (qId && /^\d+$/.test(String(qId))) {
                quotedTweetId = String(qId);
            }
        }

        setCacheEntry({
            id: String(id),
            screenName: String(screenName || ''),
            quotedTweetId,
            videos,
        });
        return videos.length > 0 || Boolean(quotedTweetId);
    }

    function ingestGraphQLData(payload) {
        if (!payload || typeof payload !== 'object') return;
        let foundInteresting = false;
        const visited = new WeakSet();
        const stack = [payload];

        while (stack.length > 0) {
            const current = stack.pop();
            if (!current || typeof current !== 'object') continue;
            if (visited.has(current)) continue;
            visited.add(current);

            if (Array.isArray(current)) {
                for (let i = 0; i < current.length; i++) {
                    const item = current[i];
                    if (item && typeof item === 'object') stack.push(item);
                }
                continue;
            }

            if (
                current.rest_id ||
                current.__typename === 'Tweet' ||
                current.__typename === 'TweetWithVisibilityResults' ||
                (current.legacy && (current.legacy.extended_entities || current.legacy.quoted_status_id_str))
            ) {
                if (extractTweetNode(current)) {
                    foundInteresting = true;
                }
            }

            for (const key of Object.keys(current)) {
                const val = current[key];
                if (val && typeof val === 'object') {
                    stack.push(val);
                }
            }
        }

        if (foundInteresting) {
            scheduleScan();
        }
    }

    function isLikelyTwitterApiUrl(url) {
        if (!url || typeof url !== 'string') return false;
        return (
            url.includes('/i/api/graphql/') ||
            url.includes('/i/api/2/') ||
            url.includes('/i/api/1.1/') ||
            url.includes('/graphql/')
        );
    }

    function installNetworkHooks() {
        // Hook fetch
        try {
            const origFetch = pageWindow.fetch;
            if (typeof origFetch === 'function' && !origFetch.__xvdHooked) {
                const hookedFetch = function (...args) {
                    const req = args[0];
                    const url = typeof req === 'string' ? req : req && req.url ? req.url : '';
                    const promise = origFetch.apply(this, args);

                    if (isLikelyTwitterApiUrl(url)) {
                        promise
                            .then((res) => {
                                if (!res || !res.ok) return;
                                const ct = (res.headers && res.headers.get('content-type')) || '';
                                if (!ct.includes('json')) return;
                                res
                                    .clone()
                                    .json()
                                    .then((data) => ingestGraphQLData(data))
                                    .catch(() => {});
                            })
                            .catch(() => {});
                    }
                    return promise;
                };
                hookedFetch.__xvdHooked = true;
                pageWindow.fetch = hookedFetch;
            }
        } catch (_) {}

        // Hook XMLHttpRequest
        try {
            const XHR = pageWindow.XMLHttpRequest;
            if (XHR && XHR.prototype && !XHR.prototype.__xvdHooked) {
                const origOpen = XHR.prototype.open;
                const origSend = XHR.prototype.send;

                XHR.prototype.open = function (method, url, ...rest) {
                    this.__xvdUrl = typeof url === 'string' ? url : String(url || '');
                    return origOpen.call(this, method, url, ...rest);
                };

                XHR.prototype.send = function (...args) {
                    if (isLikelyTwitterApiUrl(this.__xvdUrl)) {
                        this.addEventListener(
                            'load',
                            function () {
                                try {
                                    if (this.status < 200 || this.status >= 300) return;
                                    let data = null;
                                    if (this.responseType === 'json' && this.response) {
                                        data = this.response;
                                    } else if (
                                        (!this.responseType || this.responseType === 'text') &&
                                        this.responseText
                                    ) {
                                        data = JSON.parse(this.responseText);
                                    }
                                    if (data) ingestGraphQLData(data);
                                } catch (_) {}
                            },
                            { once: true }
                        );
                    }
                    return origSend.apply(this, args);
                };

                XHR.prototype.__xvdHooked = true;
            }
        } catch (_) {}
    }

    // -------------------------------------------------------------------------
    // Layer 2: On-Demand Fallback Resolver (FxTwitter API + Direct DOM src)
    // -------------------------------------------------------------------------

    function gmRequest(options) {
        return new Promise((resolve, reject) => {
            if (typeof GM_xmlhttpRequest === 'function') {
                GM_xmlhttpRequest({
                    method: options.method || 'GET',
                    url: options.url,
                    responseType: options.responseType || 'text',
                    timeout: options.timeout || 25000,
                    headers: options.headers || {},
                    onprogress: options.onprogress,
                    onload: (res) => {
                        if (res.status >= 200 && res.status < 300) {
                            resolve(res);
                        } else {
                            reject(new Error(`HTTP ${res.status}`));
                        }
                    },
                    onerror: () => reject(new Error('Ошибка сети')),
                    ontimeout: () => reject(new Error('Превышено время ожидания')),
                });
                return;
            }

            // Fallback when running outside Tampermonkey (e.g. test harness)
            fetch(options.url, { method: options.method || 'GET' })
                .then(async (res) => {
                    if (!res.ok) throw new Error(`HTTP ${res.status}`);
                    if (options.responseType === 'blob') {
                        const blob = await res.blob();
                        resolve({ status: res.status, response: blob });
                    } else {
                        const text = await res.text();
                        resolve({ status: res.status, responseText: text });
                    }
                })
                .catch(reject);
        });
    }

    function parseFxTweetObject(fxTweet) {
        if (!fxTweet || !fxTweet.id) return null;
        const mediaCandidates = [];
        if (Array.isArray(fxTweet.media?.videos)) {
            mediaCandidates.push(...fxTweet.media.videos);
        } else if (Array.isArray(fxTweet.media?.all)) {
            for (const item of fxTweet.media.all) {
                if (item && (item.type === 'video' || item.type === 'gif' || item.type === 'animated_gif')) {
                    mediaCandidates.push(item);
                }
            }
        }

        const videos = [];
        for (const vid of mediaCandidates) {
            if (!vid) continue;
            const rawList = [];
            if (Array.isArray(vid.variants)) rawList.push(...vid.variants);
            if (Array.isArray(vid.formats)) rawList.push(...vid.formats);
            if (vid.url) {
                rawList.push({
                    url: vid.url,
                    content_type: vid.format || 'video/mp4',
                    width: vid.width || 0,
                    height: vid.height || 0,
                    bitrate: 0,
                });
            }

            const variants = normalizeVariants(rawList, vid.width, vid.height);
            if (variants.length === 0) continue;

            videos.push({
                mediaId: String(vid.id || ''),
                type: vid.type === 'gif' || vid.type === 'animated_gif' ? 'gif' : 'video',
                durationMs: vid.duration ? Math.round(Number(vid.duration) * 1000) : 0,
                width: variants[0].width || vid.width || 0,
                height: variants[0].height || vid.height || 0,
                thumbnailUrl: vid.thumbnail_url || '',
                variants,
            });
        }

        let quotedTweetId = null;
        if (fxTweet.quote && fxTweet.quote.id) {
            quotedTweetId = String(fxTweet.quote.id);
            parseFxTweetObject(fxTweet.quote);
        }

        const entry = {
            id: String(fxTweet.id),
            screenName: fxTweet.author?.screen_name || '',
            quotedTweetId,
            videos,
        };
        setCacheEntry(entry);
        return tweetCache.get(entry.id);
    }

    async function fetchFromFxTwitter(tweetId) {
        if (!tweetId) return null;
        const url = `https://api.fxtwitter.com/status/${encodeURIComponent(tweetId)}`;
        const res = await gmRequest({
            url,
            headers: { Accept: 'application/json' },
            timeout: 15000,
        });
        const data = JSON.parse(res.responseText);
        if (!data || !data.tweet) return null;
        return parseFxTweetObject(data.tweet);
    }

    function extractDirectDomVideos(container, excludeContainer, source, tweetId) {
        if (!container) return [];
        const results = [];
        const videoEls = container.querySelectorAll('video');
        for (const v of videoEls) {
            if (excludeContainer && excludeContainer.contains(v)) continue;
            const src = v.currentSrc || v.src || '';
            if (src && /^https?:\/\//i.test(src) && !src.startsWith('blob:')) {
                const parsed = parseResolutionFromUrl(src);
                const width = v.videoWidth || parsed.width || 0;
                const height = v.videoHeight || parsed.height || 0;
                results.push({
                    source,
                    tweetId: tweetId || '',
                    screenName: '',
                    mediaId: '',
                    type: src.includes('tweet_video') ? 'gif' : 'video',
                    durationMs: v.duration && Number.isFinite(v.duration) ? Math.round(v.duration * 1000) : 0,
                    width,
                    height,
                    thumbnailUrl: v.poster || '',
                    variants: [
                        {
                            url: src,
                            bitrate: 0,
                            width,
                            height,
                            label: buildVariantLabel({ width, height, bitrate: 0 }, width, height),
                        },
                    ],
                });
            }
        }
        return results;
    }

    async function resolvePostVideos(context) {
        const { container, quotedContainer, outerTweetId, quotedTweetId, hasMainVideo, hasQuotedVideo } = context;

        let outerEntry = outerTweetId ? tweetCache.get(outerTweetId) : null;
        let resolvedQuotedId = quotedTweetId || outerEntry?.quotedTweetId || null;
        let quotedEntry = resolvedQuotedId ? tweetCache.get(resolvedQuotedId) : null;

        const needOuterFetch =
            outerTweetId &&
            ((hasMainVideo && (!outerEntry || outerEntry.videos.length === 0)) ||
                (hasQuotedVideo && !resolvedQuotedId && (!outerEntry || !outerEntry.quotedTweetId)));

        if (needOuterFetch) {
            try {
                outerEntry = await fetchFromFxTwitter(outerTweetId);
                if (outerEntry?.quotedTweetId && !resolvedQuotedId) {
                    resolvedQuotedId = outerEntry.quotedTweetId;
                }
                if (resolvedQuotedId) {
                    quotedEntry = tweetCache.get(resolvedQuotedId) || quotedEntry;
                }
            } catch (_) {}
        }

        const needQuotedFetch =
            resolvedQuotedId &&
            hasQuotedVideo &&
            (!quotedEntry || quotedEntry.videos.length === 0);

        if (needQuotedFetch) {
            try {
                quotedEntry = await fetchFromFxTwitter(resolvedQuotedId);
            } catch (_) {}
        }

        // If outer post was private/failed but we didn't check FxTwitter for outer yet and still have nothing
        if (
            (!outerEntry || outerEntry.videos.length === 0) &&
            (!quotedEntry || quotedEntry.videos.length === 0) &&
            outerTweetId &&
            !needOuterFetch
        ) {
            try {
                outerEntry = await fetchFromFxTwitter(outerTweetId);
                if (outerEntry?.quotedTweetId) {
                    resolvedQuotedId = outerEntry.quotedTweetId;
                    quotedEntry = tweetCache.get(resolvedQuotedId) || null;
                }
            } catch (_) {}
        }

        const items = [];

        if (outerEntry && outerEntry.videos.length > 0) {
            for (const v of outerEntry.videos) {
                items.push({
                    ...v,
                    source: 'main',
                    tweetId: outerEntry.id,
                    screenName: outerEntry.screenName,
                });
            }
        } else if (hasMainVideo) {
            items.push(...extractDirectDomVideos(container, quotedContainer, 'main', outerTweetId));
        }

        if (quotedEntry && quotedEntry.videos.length > 0) {
            for (const v of quotedEntry.videos) {
                items.push({
                    ...v,
                    source: 'quote',
                    tweetId: quotedEntry.id,
                    screenName: quotedEntry.screenName,
                });
            }
        } else if (hasQuotedVideo && quotedContainer) {
            items.push(...extractDirectDomVideos(quotedContainer, null, 'quote', resolvedQuotedId));
        }

        return items;
    }

    // -------------------------------------------------------------------------
    // Download Engine (GM_xmlhttpRequest Blob -> GM_download -> Fetch / Open)
    // -------------------------------------------------------------------------

    function triggerBlobDownload(blob, filename) {
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    }

    async function downloadVideoFile(url, filename, onProgress) {
        // 1. Preferred: GM_xmlhttpRequest blob download (progress + exact filename)
        if (typeof GM_xmlhttpRequest === 'function') {
            try {
                const res = await gmRequest({
                    url,
                    responseType: 'blob',
                    timeout: 180000,
                    onprogress: (e) => {
                        if (onProgress && e && e.lengthComputable && e.total > 0) {
                            onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
                        }
                    },
                });
                if (res && res.response) {
                    triggerBlobDownload(res.response, filename);
                    return;
                }
            } catch (_) {
                // Fall through to GM_download
            }
        }

        // 2. Fallback: GM_download
        if (typeof GM_download === 'function') {
            try {
                await new Promise((resolve, reject) => {
                    GM_download({
                        url,
                        name: filename,
                        saveAs: false,
                        onload: () => resolve(),
                        onerror: (err) => reject(new Error(err?.error || 'GM_download error')),
                        ontimeout: () => reject(new Error('GM_download timeout')),
                    });
                });
                return;
            } catch (_) {
                // Fall through to fetch / window.open
            }
        }

        // 3. Fallback: browser fetch -> blob, else open directly
        try {
            const resp = await fetch(url);
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const blob = await resp.blob();
            triggerBlobDownload(blob, filename);
        } catch (_) {
            window.open(url, '_blank', 'noopener,noreferrer');
        }
    }

    // -------------------------------------------------------------------------
    // DOM Analysis (Supports 2026 XDS/Tailwind & Classic react-native-web X)
    // -------------------------------------------------------------------------

    function findQuotedContainer(article) {
        // 2026 XDS / Tailwind frontend
        const xdsQuoted = article.querySelector('[data-slot="embedded-tweet-frame"]');
        if (xdsQuoted) return xdsQuoted;

        // Classic X explicit testid
        const classicQuoted = article.querySelector('[data-testid="quotedTweet"]');
        if (classicQuoted) return classicQuoted;

        // Classic X embedded role="link" card containing an inner avatar or tweet text/video
        const linkCards = article.querySelectorAll('div[role="link"][tabindex="0"]');
        for (const card of linkCards) {
            if (
                card.querySelector(
                    '[data-testid="Tweet-User-Avatar"], [data-testid="User-Name"], [data-testid="tweetText"], [data-testid="videoPlayer"], [data-testid="videoComponent"], video, img[src*="video_thumb"]'
                )
            ) {
                return card;
            }
        }
        return null;
    }

    function extractOuterTweetId(container, quotedContainer) {
        const isOutsideQuote = (el) => !quotedContainer || !quotedContainer.contains(el);

        // 1. XDS timeline timestamp link (id="...-time")
        const xdsTimeLinks = container.querySelectorAll('a[id$="-time"][href*="/status/"]');
        for (const a of xdsTimeLinks) {
            if (!isOutsideQuote(a)) continue;
            const id = parseStatusIdFromUrl(a.getAttribute('href'));
            if (id) return id;
        }

        // 2. XDS detail page link (aria-current="page")
        const currentLinks = container.querySelectorAll('a[aria-current="page"][href*="/status/"]');
        for (const a of currentLinks) {
            if (!isOutsideQuote(a)) continue;
            const id = parseStatusIdFromUrl(a.getAttribute('href'));
            if (id) return id;
        }

        // 3. Classic X timestamp link (<a href=".../status/..."><time>)
        const timeEls = container.querySelectorAll('time');
        for (const t of timeEls) {
            if (!isOutsideQuote(t)) continue;
            const a = t.closest('a[href*="/status/"]');
            if (a && isOutsideQuote(a)) {
                const id = parseStatusIdFromUrl(a.getAttribute('href'));
                if (id) return id;
            }
        }

        // 4. Any status link outside the quoted container
        const allStatusLinks = container.querySelectorAll('a[href*="/status/"]');
        for (const a of allStatusLinks) {
            if (!isOutsideQuote(a)) continue;
            const id = parseStatusIdFromUrl(a.getAttribute('href'));
            if (id) return id;
        }

        // 5. Fallback to page URL when viewing a status detail or media modal
        return parseStatusIdFromUrl(location.pathname);
    }

    function extractQuotedTweetId(quotedContainer, outerTweetId) {
        if (quotedContainer) {
            // 2026 XDS: [data-slot="embedded-tweet-frame"][data-href="/user/status/ID"]
            const dataHref = quotedContainer.getAttribute('data-href');
            const fromDataHref = parseStatusIdFromUrl(dataHref);
            if (fromDataHref) return fromDataHref;

            // Anchor inside embedded-tweet-frame or Classic quoted card
            const links = quotedContainer.querySelectorAll('a[href*="/status/"]');
            for (const a of links) {
                const id = parseStatusIdFromUrl(a.getAttribute('href'));
                if (id && id !== outerTweetId) return id;
            }
        }

        // Fallback to GraphQL cache link from outer tweet
        if (outerTweetId) {
            const cached = tweetCache.get(outerTweetId);
            if (cached && cached.quotedTweetId) return cached.quotedTweetId;
        }

        return null;
    }

    function elementHasVideoDom(root, excludeContainer) {
        if (!root) return false;
        const isAllowed = (el) => !excludeContainer || !excludeContainer.contains(el);

        // 1. Direct <video> tag
        for (const v of root.querySelectorAll('video')) {
            if (isAllowed(v)) return true;
        }

        // 2. Language-independent video/GIF thumbnail URLs (crucial for quoted posts where <video> isn't mounted yet!)
        for (const img of root.querySelectorAll('img[src]')) {
            if (!isAllowed(img)) continue;
            const src = img.getAttribute('src') || '';
            if (
                src.includes('_video_thumb/') ||
                src.includes('tweet_video_thumb/') ||
                src.includes('video.twimg.com/')
            ) {
                return true;
            }
        }

        // 3. Classic X video player testids
        for (const el of root.querySelectorAll(
            '[data-testid="videoPlayer"], [data-testid="videoComponent"], [data-testid="playButton"]'
        )) {
            if (isAllowed(el)) return true;
        }

        // 4. 2026 XDS video container (e.g. custom poster thumbnail that might not use *_video_thumb URL)
        for (const group of root.querySelectorAll('div[role="group"][data-press-control]')) {
            if (!isAllowed(group)) continue;
            // Distinguish video container from any hypothetical non-video press-control group
            if (
                group.querySelector('video, button[data-slot="xds-button"], img[src*="video_thumb"]') ||
                /video|видео|gif/i.test(group.getAttribute('aria-label') || '')
            ) {
                return true;
            }
        }

        // 5. Explicit /video/ status link
        for (const a of root.querySelectorAll('a[href*="/video/"]')) {
            if (isAllowed(a)) return true;
        }

        return false;
    }

    function findShareButton(container, quotedContainer) {
        const isOutsideQuote = (el) => !quotedContainer || !quotedContainer.contains(el);

        // 1. 2026 XDS / Tailwind frontend (exact attribute verified on x.com)
        for (const el of container.querySelectorAll('[data-engagement-action="share"]')) {
            if (!isOutsideQuote(el)) continue;
            const btn = el.tagName === 'BUTTON' ? el : el.querySelector('button') || el;
            return { shareEl: btn, mode: 'xds' };
        }

        // 2. XDS fallback via SVG sprite #icon-share-ios
        for (const useEl of container.querySelectorAll('use[href="#icon-share-ios"], use[xlink\\:href="#icon-share-ios"]')) {
            if (!isOutsideQuote(useEl)) continue;
            const btn = useEl.closest('button, [role="button"]');
            if (btn && isOutsideQuote(btn)) {
                return { shareEl: btn, mode: 'xds' };
            }
        }

        // 3. Classic X: [data-testid="share"]
        for (const el of container.querySelectorAll('[data-testid="share"]')) {
            if (!isOutsideQuote(el)) continue;
            const btn = el.closest('button, [role="button"]') || el;
            return { shareEl: btn, mode: 'classic' };
        }

        // 4. Classic X: find engagement div[role="group"] and match Share icon path or Bookmark sibling
        const groups = container.querySelectorAll('div[role="group"]');
        for (const group of groups) {
            if (!isOutsideQuote(group)) continue;
            if (group.hasAttribute('data-press-control')) continue; // skip XDS video group

            // Check for classic share SVG path (arrow up out of tray)
            for (const path of group.querySelectorAll('svg path[d]')) {
                const d = path.getAttribute('d') || '';
                if (d.startsWith('M12 2.59l5.7') || d.startsWith('M12 2.59')) {
                    const btn = path.closest('button, [role="button"]');
                    if (btn) return { shareEl: btn, mode: 'classic' };
                }
            }

            // Check sibling after bookmark/removeBookmark
            const bookmark = group.querySelector('[data-testid="bookmark"], [data-testid="removeBookmark"]');
            if (bookmark) {
                const buttons = Array.from(group.querySelectorAll('button, [role="button"]')).filter(
                    (b) => !b.hasAttribute(BTN_ATTR)
                );
                const bmIdx = buttons.indexOf(bookmark.closest('button, [role="button"]') || bookmark);
                if (bmIdx >= 0 && bmIdx < buttons.length - 1) {
                    return { shareEl: buttons[bmIdx + 1], mode: 'classic' };
                }
            }
        }

        return null;
    }

    function getPostContext(container) {
        const quotedContainer = findQuotedContainer(container);
        const outerTweetId = extractOuterTweetId(container, quotedContainer);
        const quotedTweetId = extractQuotedTweetId(quotedContainer, outerTweetId);

        const cachedOuter = outerTweetId ? tweetCache.get(outerTweetId) : null;
        const cachedQuoted = quotedTweetId ? tweetCache.get(quotedTweetId) : null;

        const hasMainVideo =
            elementHasVideoDom(container, quotedContainer) ||
            Boolean(cachedOuter && cachedOuter.videos && cachedOuter.videos.length > 0);

        const hasQuotedVideo =
            (quotedContainer ? elementHasVideoDom(quotedContainer, null) : false) ||
            Boolean(cachedQuoted && cachedQuoted.videos && cachedQuoted.videos.length > 0);

        return {
            container,
            quotedContainer,
            outerTweetId,
            quotedTweetId,
            hasMainVideo,
            hasQuotedVideo,
            hasAnyVideo: hasMainVideo || hasQuotedVideo,
        };
    }

    // -------------------------------------------------------------------------
    // UI Creation (Zero innerHTML — 100% Trusted Types / CSP Safe)
    // -------------------------------------------------------------------------

    function createSvgElement(tag, attrs = {}) {
        const el = document.createElementNS(SVG_NS, tag);
        for (const [k, v] of Object.entries(attrs)) {
            el.setAttribute(k, String(v));
        }
        return el;
    }

    function createDownloadIconSvg(state) {
        const svg = createSvgElement('svg', {
            viewBox: '0 0 24 24',
            fill: 'none',
            stroke: 'currentColor',
            'stroke-width': '1.85',
            'stroke-linecap': 'round',
            'stroke-linejoin': 'round',
            'aria-hidden': 'true',
            width: '1em',
            height: '1em',
            display: 'flex',
        });

        if (state === 'loading') {
            svg.classList.add('xvd-spin');
            svg.appendChild(
                createSvgElement('circle', {
                    cx: '12',
                    cy: '12',
                    r: '8.5',
                    'stroke-opacity': '0.25',
                })
            );
            svg.appendChild(
                createSvgElement('path', {
                    d: 'M12 3.5a8.5 8.5 0 0 1 8.5 8.5',
                })
            );
        } else if (state === 'done') {
            svg.appendChild(
                createSvgElement('path', {
                    d: 'M4.5 12.75l5 5 10-11',
                })
            );
        } else if (state === 'error') {
            svg.appendChild(createSvgElement('path', { d: 'M6 6l12 12' }));
            svg.appendChild(createSvgElement('path', { d: 'M18 6L6 18' }));
        } else {
            // Mirror of X's Share icon: down arrow into tray
            svg.appendChild(createSvgElement('path', { d: 'M12 3.5v11' }));
            svg.appendChild(createSvgElement('path', { d: 'M7.5 10.5L12 15l4.5-4.5' }));
            svg.appendChild(
                createSvgElement('path', {
                    d: 'M4 15.5v2.75A2.25 2.25 0 0 0 6.25 20.5h11.5A2.25 2.25 0 0 0 20 18.25V15.5',
                })
            );
        }

        return svg;
    }

    function setButtonState(btn, state, progressPct) {
        btn.dataset.xvdState = state;
        btn.dataset.xvdBusy = state === 'loading' ? '1' : '0';

        const iconSlot = btn.querySelector('[data-xvd-icon-slot="1"]');
        if (iconSlot) {
            while (iconSlot.firstChild) iconSlot.removeChild(iconSlot.firstChild);
            iconSlot.appendChild(createDownloadIconSvg(state));
        }

        let badge = btn.querySelector('.xvd-progress-badge');
        if (state === 'loading' && typeof progressPct === 'number' && progressPct > 0 && progressPct < 100) {
            if (!badge) {
                badge = document.createElement('span');
                badge.className = 'xvd-progress-badge';
                btn.appendChild(badge);
            }
            badge.textContent = `${progressPct}%`;
        } else if (badge) {
            badge.remove();
        }
    }

    function showToast(message, type = 'info') {
        if (!document.body) return;
        let container = document.getElementById(TOAST_CONTAINER_ID);
        if (!container) {
            container = document.createElement('div');
            container.id = TOAST_CONTAINER_ID;
            document.body.appendChild(container);
        }

        const toast = document.createElement('div');
        toast.className = `xvd-toast xvd-toast-${type}`;
        toast.textContent = message;
        container.appendChild(toast);

        requestAnimationFrame(() => toast.classList.add('xvd-toast-visible'));

        setTimeout(() => {
            toast.classList.remove('xvd-toast-visible');
            setTimeout(() => toast.remove(), 220);
        }, 3200);
    }

    function closePopover() {
        if (activePopover) {
            activePopover.remove();
            activePopover = null;
        }
        if (activePopoverCleanup) {
            activePopoverCleanup();
            activePopoverCleanup = null;
        }
    }

    function isLightTheme() {
        try {
            const bg = getComputedStyle(document.body).backgroundColor || '';
            const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
            if (!m) return false;
            const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
            return lum > 180;
        } catch (_) {
            return false;
        }
    }

    function openPickerPopover(anchorBtn, items, onSelect) {
        closePopover();

        const pop = document.createElement('div');
        pop.id = POPOVER_ID;
        pop.className = isLightTheme() ? 'xvd-popover xvd-popover-light' : 'xvd-popover';
        pop.setAttribute('role', 'menu');

        const stopEvent = (e) => {
            e.stopPropagation();
        };
        pop.addEventListener('click', stopEvent);
        pop.addEventListener('mousedown', stopEvent);
        pop.addEventListener('pointerdown', stopEvent);

        const header = document.createElement('div');
        header.className = 'xvd-popover-header';
        header.textContent = items.length > 1 ? `Выберите видео (${items.length})` : 'Выбор качества';
        pop.appendChild(header);

        items.forEach((item, idx) => {
            const section = document.createElement('div');
            section.className = 'xvd-popover-section';

            const meta = document.createElement('div');
            meta.className = 'xvd-popover-meta';
            const srcLabel =
                item.source === 'quote'
                    ? `Цитата${item.screenName ? ' @' + item.screenName : ''}`
                    : `Пост${item.screenName ? ' @' + item.screenName : ''}`;
            const numLabel = items.length > 1 ? ` · #${idx + 1}` : '';
            const typeLabel = item.type === 'gif' ? ' · GIF' : '';
            const durLabel = item.durationMs ? ` · ${formatDuration(item.durationMs)}` : '';
            meta.textContent = `${srcLabel}${numLabel}${typeLabel}${durLabel}`;
            section.appendChild(meta);

            const variants = item.variants || [];
            const shownVariants = items.length > 1 ? variants.slice(0, 3) : variants;

            for (const variant of shownVariants) {
                const row = document.createElement('button');
                row.type = 'button';
                row.className = 'xvd-popover-item';
                row.textContent = variant.label || 'MP4';
                row.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    closePopover();
                    onSelect([{ item, variant, index: idx }]);
                });
                section.appendChild(row);
            }

            if (items.length === 1 && variants[0]) {
                const copyBtn = document.createElement('button');
                copyBtn.type = 'button';
                copyBtn.className = 'xvd-popover-item xvd-popover-item-muted';
                copyBtn.textContent = 'Скопировать прямую ссылку MP4';
                copyBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    closePopover();
                    if (navigator.clipboard && navigator.clipboard.writeText) {
                        navigator.clipboard
                            .writeText(variants[0].url)
                            .then(() => showToast('Ссылка на MP4 скопирована', 'success'))
                            .catch(() => showToast('Не удалось скопировать ссылку', 'error'));
                    }
                });
                section.appendChild(copyBtn);
            }

            pop.appendChild(section);
        });

        if (items.length > 1) {
            const allBtn = document.createElement('button');
            allBtn.type = 'button';
            allBtn.className = 'xvd-popover-item xvd-popover-all';
            allBtn.textContent = `Скачать все (${items.length}) в лучшем качестве`;
            allBtn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                closePopover();
                const allTasks = items
                    .map((item, idx) =>
                        item.variants && item.variants[0]
                            ? { item, variant: item.variants[0], index: idx }
                            : null
                    )
                    .filter(Boolean);
                onSelect(allTasks);
            });
            pop.appendChild(allBtn);
        }

        document.body.appendChild(pop);
        activePopover = pop;

        // Position near anchor button inside viewport
        const rect = anchorBtn.getBoundingClientRect();
        const popRect = pop.getBoundingClientRect();
        const margin = 8;

        let left = rect.right - popRect.width;
        if (left < margin) left = margin;
        if (left + popRect.width > window.innerWidth - margin) {
            left = Math.max(margin, window.innerWidth - popRect.width - margin);
        }

        let top = rect.bottom + 6;
        if (top + popRect.height > window.innerHeight - margin && rect.top - popRect.height - 6 >= margin) {
            top = rect.top - popRect.height - 6;
        }

        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = `${Math.round(top)}px`;

        const onOutside = (e) => {
            if (!pop.contains(e.target) && !anchorBtn.contains(e.target)) {
                closePopover();
            }
        };
        const onKey = (e) => {
            if (e.key === 'Escape') closePopover();
        };
        const onScroll = () => closePopover();

        setTimeout(() => {
            document.addEventListener('pointerdown', onOutside, true);
            document.addEventListener('keydown', onKey, true);
            window.addEventListener('scroll', onScroll, { passive: true, capture: true });
        }, 0);

        activePopoverCleanup = () => {
            document.removeEventListener('pointerdown', onOutside, true);
            document.removeEventListener('keydown', onKey, true);
            window.removeEventListener('scroll', onScroll, { capture: true });
        };
    }

    async function runDownloadTasks(btn, tasks, totalCount) {
        if (!tasks || tasks.length === 0) return;
        setButtonState(btn, 'loading', 0);

        try {
            for (let i = 0; i < tasks.length; i++) {
                const { item, variant, index } = tasks[i];
                const filename = buildFilename(item, variant, index, totalCount);
                await downloadVideoFile(variant.url, filename, (pct) => {
                    if (tasks.length === 1) {
                        setButtonState(btn, 'loading', pct);
                    }
                });
                if (i < tasks.length - 1) {
                    await new Promise((r) => setTimeout(r, 250));
                }
            }
            setButtonState(btn, 'done');
            showToast(
                tasks.length > 1 ? `Скачано видео: ${tasks.length}` : 'Видео загружено',
                'success'
            );
            setTimeout(() => {
                if (btn.isConnected && btn.dataset.xvdState === 'done') {
                    setButtonState(btn, 'idle');
                }
            }, 2500);
        } catch (err) {
            setButtonState(btn, 'error');
            showToast(`Не удалось скачать видео: ${err?.message || 'ошибка'}`, 'error');
            setTimeout(() => {
                if (btn.isConnected && btn.dataset.xvdState === 'error') {
                    setButtonState(btn, 'idle');
                }
            }, 3000);
        }
    }

    async function handleDownloadTrigger(btn, container, forcePicker) {
        if (btn.dataset.xvdBusy === '1') return;

        closePopover();
        setButtonState(btn, 'loading', 0);

        try {
            const context = getPostContext(container);
            const items = await resolvePostVideos(context);

            if (!items || items.length === 0) {
                setButtonState(btn, 'error');
                showToast('Видео не найдено (возможно, пост закрытый — обновите ленту)', 'error');
                setTimeout(() => {
                    if (btn.isConnected && btn.dataset.xvdState === 'error') {
                        setButtonState(btn, 'idle');
                    }
                }, 3000);
                return;
            }

            if (forcePicker || items.length > 1) {
                setButtonState(btn, 'idle');
                openPickerPopover(btn, items, (selectedTasks) => {
                    runDownloadTasks(btn, selectedTasks, items.length);
                });
                return;
            }

            const single = items[0];
            const best = single.variants && single.variants[0];
            if (!best) {
                throw new Error('Нет доступного MP4-потока');
            }
            await runDownloadTasks(btn, [{ item: single, variant: best, index: 0 }], 1);
        } catch (err) {
            setButtonState(btn, 'error');
            showToast(`Ошибка: ${err?.message || 'неизвестная ошибка'}`, 'error');
            setTimeout(() => {
                if (btn.isConnected && btn.dataset.xvdState === 'error') {
                    setButtonState(btn, 'idle');
                }
            }, 3000);
        }
    }

    function createDownloadButton(shareEl, mode, container, isQuoteOnly) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute(BTN_ATTR, '1');
        btn.dataset.xvdState = 'idle';
        btn.dataset.xvdBusy = '0';

        const tooltipText = isQuoteOnly
            ? 'Скачать видео из цитаты (ПКМ — выбор качества)'
            : 'Скачать видео (ПКМ — выбор качества)';
        btn.setAttribute('aria-label', tooltipText);
        btn.title = tooltipText;

        if (mode === 'xds') {
            // Inherit exact native 2026 XDS button classes & inner pill styling
            btn.className = `${shareEl.className || 'group x-engagement-button transition-colors hover:text-brand text-secondary'} xvd-btn xvd-btn-xds`;
            const sharePill = shareEl.querySelector('span');
            const pill = document.createElement('span');
            pill.className =
                sharePill?.className ||
                'x-engagement-pill h-10 [&>:first-child]:size-5 before:bg-brand/10 w-10 justify-center px-0';
            pill.setAttribute('data-xvd-icon-slot', '1');
            pill.appendChild(createDownloadIconSvg('idle'));
            btn.appendChild(pill);
        } else {
            // Classic react-native-web styling
            btn.className = 'xvd-btn xvd-btn-classic';
            const inner = document.createElement('span');
            inner.className = 'xvd-classic-pill';
            inner.setAttribute('data-xvd-icon-slot', '1');
            inner.appendChild(createDownloadIconSvg('idle'));
            btn.appendChild(inner);
        }

        const blockPropagation = (e) => {
            e.stopPropagation();
        };
        btn.addEventListener('mousedown', blockPropagation);
        btn.addEventListener('pointerdown', blockPropagation);

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            handleDownloadTrigger(btn, container, e.shiftKey);
        });

        btn.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            handleDownloadTrigger(btn, container, true);
        });

        return btn;
    }

    function insertAfterShare(shareEl, mode, btn) {
        if (mode === 'xds') {
            // In XDS, shareEl is directly inside <div class="flex shrink-0 items-center">
            shareEl.insertAdjacentElement('afterend', btn);
            return;
        }

        // In Classic X, shareEl may sit inside a single-child wrapper div in the action bar
        const parent = shareEl.parentElement;
        const group = shareEl.closest('div[role="group"]');
        if (parent && group && parent !== group && parent.children.length === 1) {
            const wrapper = document.createElement('div');
            wrapper.className = parent.className;
            wrapper.setAttribute('data-xvd-wrapper', '1');
            wrapper.appendChild(btn);
            parent.insertAdjacentElement('afterend', wrapper);
        } else {
            shareEl.insertAdjacentElement('afterend', btn);
        }
    }

    function removeInjectedButton(container) {
        const existingWrapper = container.querySelector('[data-xvd-wrapper="1"]');
        if (existingWrapper) {
            existingWrapper.remove();
            return;
        }
        const existingBtn = container.querySelector(`button[${BTN_ATTR}="1"]`);
        if (existingBtn) existingBtn.remove();
    }

    function processContainer(container) {
        const context = getPostContext(container);
        const existingBtn = container.querySelector(`button[${BTN_ATTR}="1"]`);

        if (!context.hasAnyVideo) {
            // Handle React virtualized DOM recycling if this container no longer holds a video
            if (existingBtn && existingBtn.dataset.xvdBusy !== '1') {
                removeInjectedButton(container);
            }
            return;
        }

        const isQuoteOnly = !context.hasMainVideo && context.hasQuotedVideo;
        const shareInfo = findShareButton(container, context.quotedContainer);
        if (!shareInfo) return;

        if (existingBtn) {
            // Update tooltip if quote-only status changed on recycled node
            const tooltipText = isQuoteOnly
                ? 'Скачать видео из цитаты (ПКМ — выбор качества)'
                : 'Скачать видео (ПКМ — выбор качества)';
            if (existingBtn.title !== tooltipText) {
                existingBtn.title = tooltipText;
                existingBtn.setAttribute('aria-label', tooltipText);
            }
            return;
        }

        const dlBtn = createDownloadButton(shareInfo.shareEl, shareInfo.mode, container, isQuoteOnly);
        insertAfterShare(shareInfo.shareEl, shareInfo.mode, dlBtn);
    }

    function scanDOM() {
        scanTimer = null;
        if (!document.body) return;

        // 1. All top-level tweet <article> elements (excluding nested quoted <article>s)
        const articles = document.querySelectorAll('article');
        for (const article of articles) {
            if (
                article.parentElement?.closest('article') ||
                article.closest('[data-slot="embedded-tweet-frame"]')
            ) {
                continue;
            }
            processContainer(article);
        }

        // 2. Media lightbox / modal dialogs that have their own Share button outside an <article>
        const dialogs = document.querySelectorAll('[role="dialog"]');
        for (const dialog of dialogs) {
            if (dialog.querySelector('article')) continue;
            if (
                dialog.querySelector(
                    '[data-engagement-action="share"], [data-testid="share"], use[href="#icon-share-ios"]'
                )
            ) {
                processContainer(dialog);
            }
        }
    }

    function scheduleScan() {
        if (scanTimer !== null) return;
        scanTimer = setTimeout(scanDOM, 120);
    }

    // -------------------------------------------------------------------------
    // Styles
    // -------------------------------------------------------------------------

    function injectStyles() {
        const css = `
            .xvd-btn {
                position: relative;
                cursor: pointer;
            }
            .xvd-btn[data-xvd-state="done"] {
                color: #00ba7c !important;
            }
            .xvd-btn[data-xvd-state="error"] {
                color: #f4212e !important;
            }
            .xvd-btn[data-xvd-state="loading"] {
                color: #1d9bf0 !important;
            }
            .xvd-btn-classic {
                background: transparent;
                border: none;
                padding: 0;
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 34.75px;
                height: 34.75px;
                border-radius: 9999px;
                color: rgb(113, 118, 123);
                transition: color 0.15s ease, background-color 0.15s ease;
            }
            .xvd-btn-classic:hover {
                color: #1d9bf0;
                background-color: rgba(29, 155, 240, 0.1);
            }
            .xvd-classic-pill {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                width: 18.75px;
                height: 18.75px;
                font-size: 18.75px;
            }
            .xvd-progress-badge {
                position: absolute;
                bottom: -2px;
                right: -4px;
                font-size: 9px;
                font-weight: 700;
                line-height: 1;
                padding: 1px 3px;
                border-radius: 4px;
                background: #1d9bf0;
                color: #ffffff;
                pointer-events: none;
                font-family: system-ui, -apple-system, sans-serif;
            }
            @keyframes xvd-rotate {
                from { transform: rotate(0deg); }
                to { transform: rotate(360deg); }
            }
            .xvd-spin {
                animation: xvd-rotate 0.85s linear infinite;
            }
            .xvd-popover {
                position: fixed;
                z-index: 2147483646;
                min-width: 220px;
                max-width: 300px;
                background: #0f1419;
                color: #e7e9ea;
                border: 1px solid rgba(255, 255, 255, 0.16);
                border-radius: 12px;
                box-shadow: 0 8px 28px rgba(0, 0, 0, 0.45);
                overflow: hidden;
                font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 13px;
            }
            .xvd-popover-header {
                padding: 10px 14px 8px;
                font-weight: 700;
                font-size: 13px;
                border-bottom: 1px solid rgba(255, 255, 255, 0.1);
            }
            .xvd-popover-section {
                padding: 6px 0;
                border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            }
            .xvd-popover-section:last-child {
                border-bottom: none;
            }
            .xvd-popover-meta {
                padding: 4px 14px 4px;
                font-size: 11px;
                color: #8b98a5;
                font-weight: 600;
            }
            .xvd-popover-item {
                display: block;
                width: 100%;
                text-align: left;
                background: transparent;
                border: none;
                color: #e7e9ea;
                padding: 8px 14px;
                cursor: pointer;
                font-size: 13px;
                font-family: inherit;
                transition: background-color 0.12s ease;
            }
            .xvd-popover-item:hover {
                background: rgba(29, 155, 240, 0.14);
                color: #1d9bf0;
            }
            .xvd-popover-item-muted {
                color: #8b98a5;
                font-size: 12px;
            }
            .xvd-popover-all {
                font-weight: 700;
                color: #1d9bf0;
                border-top: 1px solid rgba(255, 255, 255, 0.1);
            }
            .xvd-popover-light {
                background: #ffffff;
                color: #0f1419;
                border-color: rgba(15, 20, 25, 0.14);
                box-shadow: 0 8px 28px rgba(15, 20, 25, 0.18);
            }
            .xvd-popover-light .xvd-popover-header,
            .xvd-popover-light .xvd-popover-all {
                border-color: rgba(15, 20, 25, 0.1);
            }
            .xvd-popover-light .xvd-popover-section {
                border-color: rgba(15, 20, 25, 0.08);
            }
            .xvd-popover-light .xvd-popover-meta,
            .xvd-popover-light .xvd-popover-item-muted {
                color: #536471;
            }
            .xvd-popover-light .xvd-popover-item {
                color: #0f1419;
            }
            .xvd-popover-light .xvd-popover-item:hover {
                color: #1d9bf0;
            }
            .xvd-popover-light .xvd-popover-all {
                color: #1d9bf0;
            }
            #${TOAST_CONTAINER_ID} {
                position: fixed;
                bottom: 20px;
                left: 50%;
                transform: translateX(-50%);
                z-index: 2147483647;
                display: flex;
                flex-direction: column;
                gap: 8px;
                pointer-events: none;
            }
            .xvd-toast {
                background: #1d9bf0;
                color: #ffffff;
                padding: 10px 16px;
                border-radius: 8px;
                font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                font-size: 13px;
                font-weight: 600;
                box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
                opacity: 0;
                transform: translateY(8px);
                transition: opacity 0.2s ease, transform 0.2s ease;
            }
            .xvd-toast-visible {
                opacity: 1;
                transform: translateY(0);
            }
            .xvd-toast-success {
                background: #00ba7c;
            }
            .xvd-toast-error {
                background: #f4212e;
            }
        `;

        if (typeof GM_addStyle === 'function') {
            GM_addStyle(css);
        } else {
            const style = document.createElement('style');
            style.id = `${SCRIPT_ID}-styles`;
            style.textContent = css;
            (document.head || document.documentElement).appendChild(style);
        }
    }

    // -------------------------------------------------------------------------
    // Bootstrap
    // -------------------------------------------------------------------------

    installNetworkHooks();

    function initDom() {
        injectStyles();
        scanDOM();

        const observer = new MutationObserver((mutations) => {
            for (const m of mutations) {
                if (m.addedNodes && m.addedNodes.length > 0) {
                    scheduleScan();
                    return;
                }
            }
        });

        observer.observe(document.body || document.documentElement, {
            childList: true,
            subtree: true,
        });

        // Periodic light rescan for SPA navigation / late hydrated thumbnails
        setInterval(scanDOM, 2000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', initDom, { once: true });
    } else {
        initDom();
    }
})();
