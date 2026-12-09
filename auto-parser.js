(function () {
    'use strict';

    if (window.lampa_auto_parser_loaded) return;
    window.lampa_auto_parser_loaded = true;

    var STORAGE_KEY_CACHE = 'auto_parser_mirrors_cache_v1';
    var STORAGE_KEY_UPDATED = 'auto_parser_mirrors_updated_v1';

    var CHECK_TIMEOUT = 4500;
    var DISCOVERY_TIMEOUT = 6000;
    var RECHECK_INTERVAL_MS = 15 * 60 * 1000;
    var ACTIVITY_MIN_GAP_MS = 2 * 60 * 1000;
    var DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;
    var CONCURRENCY = 3;

    // Verified baseline public JacRed/Jackett mirrors (priority order)
    var DEFAULT_PARSERS = [
        'https://jacred.xyz',
        'https://jr.maxvol.pro',
        'https://jacred.su',
        'https://ru.jac.black',
        'https://jac-red.ru',
        'https://jac.red'
    ];

    // Community sources that maintain fresh lists of public Lampa parsers
    var DISCOVERY_SOURCES = [
        'https://lampame.github.io/main/pubtorr/pubtorr.js',
        'https://bylampa.github.io/jackett.js'
    ];

    var state = {
        checking: false,
        discovering: false,
        lastOkAt: 0
    };

    function notify(msg) {
        try {
            if (typeof Lampa !== 'undefined' && Lampa.Noty && typeof Lampa.Noty.show === 'function') {
                Lampa.Noty.show(String(msg));
            }
        } catch (e) {}
    }

    function normalizeUrl(url) {
        if (!url || typeof url !== 'string') return '';
        var u = url.trim().replace(/\/+$/, '');
        if (!u) return '';
        if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
        // Validate basic host shape, reject spaces, quotes, localhost/LAN IPs
        if (!/^https?:\/\/[a-z0-9.-]+\.[a-z]{2,}(:\d{2,5})?$/i.test(u)) return '';
        if (/^https?:\/\/(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(u)) return '';
        return u;
    }

    function getHostName(url) {
        return String(url || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    }

    function dedupeUrls(list) {
        var seen = {};
        var out = [];
        for (var i = 0; i < list.length; i++) {
            var clean = normalizeUrl(list[i]);
            if (!clean) continue;
            var hostKey = getHostName(clean).toLowerCase();
            if (!seen[hostKey]) {
                seen[hostKey] = true;
                out.push(clean);
            }
        }
        return out;
    }

    function getCachedMirrors() {
        try {
            var raw = Lampa.Storage.get(STORAGE_KEY_CACHE, '');
            if (Array.isArray(raw)) return dedupeUrls(raw);
            if (typeof raw === 'string' && raw) {
                var parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) return dedupeUrls(parsed);
            }
        } catch (e) {}
        return [];
    }

    function saveCachedMirrors(urls) {
        try {
            var clean = dedupeUrls(urls);
            Lampa.Storage.set(STORAGE_KEY_CACHE, JSON.stringify(clean));
            Lampa.Storage.set(STORAGE_KEY_UPDATED, String(Date.now()));
        } catch (e) {}
    }

    function getAllMirrors() {
        var cached = getCachedMirrors();
        return dedupeUrls(DEFAULT_PARSERS.concat(cached));
    }

    function httpGetText(url, timeoutMs, onOk, onFail) {
        var done = false;
        var net = null;
        var timer = setTimeout(function () {
            if (done) return;
            done = true;
            try { if (net && net.clear) net.clear(); } catch (e) {}
            onFail('timeout');
        }, timeoutMs + 400);

        function finishOk(text) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            onOk(text);
        }

        function finishFail(err) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            onFail(err || 'error');
        }

        try {
            if (typeof Lampa !== 'undefined' && typeof Lampa.Reguest === 'function') {
                net = new Lampa.Reguest();
                if (typeof net.timeout === 'function') net.timeout(timeoutMs);
                net.silent(
                    url,
                    function (data) {
                        var text = typeof data === 'string' ? data : '';
                        if (!text && data && typeof data === 'object') {
                            try { text = JSON.stringify(data); } catch (e) {}
                        }
                        finishOk(text);
                    },
                    function (err) {
                        finishFail(err);
                    },
                    false,
                    { dataType: 'text' }
                );
                return;
            }
        } catch (e) {}

        // Fallback to XMLHttpRequest if Lampa.Reguest is unavailable
        try {
            var xhr = new XMLHttpRequest();
            xhr.open('GET', url, true);
            xhr.timeout = timeoutMs;
            xhr.onload = function () {
                if (xhr.status >= 200 && xhr.status < 300) {
                    finishOk(xhr.responseText || '');
                } else {
                    finishFail('http_' + xhr.status);
                }
            };
            xhr.onerror = function () { finishFail('xhr_error'); };
            xhr.ontimeout = function () { finishFail('xhr_timeout'); };
            xhr.send();
        } catch (e) {
            finishFail('no_transport');
        }
    }

    function isValidJackettResponse(text) {
        if (!text || typeof text !== 'string') return false;
        // Must look like Jackett JSON with Results array, not an HTML error page
        var trimmed = text.trim();
        if (trimmed.charAt(0) !== '{') return false;
        if (trimmed.indexOf('"Results"') === -1) return false;
        try {
            var obj = JSON.parse(trimmed);
            return !!(obj && Array.isArray(obj.Results));
        } catch (e) {
            // Fallback for truncated/huge responses: still require JSON structure
            return trimmed.indexOf('"Results":[') !== -1 || trimmed.indexOf('"Results": [') !== -1;
        }
    }

    function testParser(baseUrl, onResult) {
        var clean = normalizeUrl(baseUrl);
        if (!clean) {
            onResult({ ok: false, url: clean, ms: 99999 });
            return;
        }
        var started = Date.now();
        var testUrl = clean + '/api/v2.0/indexers/all/results?Query=matrix';
        httpGetText(
            testUrl,
            CHECK_TIMEOUT,
            function (text) {
                var elapsed = Date.now() - started;
                if (isValidJackettResponse(text)) {
                    onResult({ ok: true, url: clean, ms: elapsed, size: text.length });
                } else {
                    onResult({ ok: false, url: clean, ms: elapsed });
                }
            },
            function () {
                onResult({ ok: false, url: clean, ms: Date.now() - started });
            }
        );
    }

    function extractMirrorsFromSource(text) {
        if (!text || typeof text !== 'string') return [];
        var found = [];
        // 1. Extract url: '...' / url: "..." entries near jackett/jacred keywords
        var reField = /url\s*:\s*['"]([^'"\s]+)['"]/gi;
        var m;
        while ((m = reField.exec(text)) !== null) {
            var val = m[1];
            if (/jac|maxvol|torr|trs\.my\.to|prowlarr/i.test(val) && !/github\.io|cub\.red|lampa\.mx|\.js$/i.test(val)) {
                found.push(val);
            }
        }
        // 2. Extract explicit jacred/jac/maxvol domains in strings
        var reHost = /['"]((?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:jacred|jac-red|jac\.red|jac\.black|maxvol)[a-z0-9.-]*(?::\d{2,5})?)['"]/gi;
        while ((m = reHost.exec(text)) !== null) {
            if (!/\.js$/i.test(m[1])) {
                found.push(m[1]);
            }
        }
        return dedupeUrls(found);
    }

    function discoverMirrors(force, onDone) {
        if (state.discovering) {
            if (onDone) onDone(getAllMirrors());
            return;
        }
        try {
            var lastUpd = parseInt(Lampa.Storage.get(STORAGE_KEY_UPDATED, '0'), 10) || 0;
            if (!force && lastUpd && (Date.now() - lastUpd < DISCOVERY_TTL_MS)) {
                if (onDone) onDone(getAllMirrors());
                return;
            }
        } catch (e) {}

        state.discovering = true;
        var remaining = DISCOVERY_SOURCES.length;
        var discovered = [];

        if (remaining === 0) {
            state.discovering = false;
            if (onDone) onDone(getAllMirrors());
            return;
        }

        function finishOne() {
            remaining--;
            if (remaining <= 0) {
                state.discovering = false;
                if (discovered.length > 0) {
                    saveCachedMirrors(discovered);
                }
                if (onDone) onDone(getAllMirrors());
            }
        }

        for (var i = 0; i < DISCOVERY_SOURCES.length; i++) {
            (function (srcUrl) {
                httpGetText(
                    srcUrl,
                    DISCOVERY_TIMEOUT,
                    function (text) {
                        var list = extractMirrorsFromSource(text);
                        for (var j = 0; j < list.length; j++) discovered.push(list[j]);
                        finishOne();
                    },
                    function () {
                        finishOne();
                    }
                );
            })(DISCOVERY_SOURCES[i]);
        }
    }

    function applyParser(url, silent) {
        var clean = normalizeUrl(url);
        if (!clean) return;
        try {
            Lampa.Storage.set('parser_use', true);
            Lampa.Storage.set('parser_torrent_type', 'jackett');
            Lampa.Storage.set('jackett_url', clean);
            Lampa.Storage.set('jackett_key', '');
            state.lastOkAt = Date.now();
        } catch (e) {}
        if (!silent) {
            notify('Парсер: ' + getHostName(clean));
        }
    }

    function findBestWorkingParser(mirrors, onDone) {
        var list = dedupeUrls(mirrors);
        if (list.length === 0) {
            onDone(null);
            return;
        }

        var idx = 0;
        var active = 0;
        var finished = false;
        var winner = null;

        function launchNext() {
            if (finished) return;
            if (idx >= list.length) {
                if (active === 0) {
                    finished = true;
                    onDone(winner);
                }
                return;
            }

            while (!finished && active < CONCURRENCY && idx < list.length) {
                (function (candidateUrl) {
                    active++;
                    testParser(candidateUrl, function (res) {
                        active--;
                        if (!finished && res.ok) {
                            // First fast valid server wins immediately
                            winner = res;
                            finished = true;
                            onDone(winner);
                            return;
                        }
                        launchNext();
                    });
                })(list[idx++]);
            }
        }

        launchNext();
    }

    function ensureWorkingParser(force, silent, onDone) {
        if (state.checking) {
            if (onDone) onDone(false);
            return;
        }
        state.checking = true;

        var current = '';
        try {
            current = normalizeUrl(Lampa.Storage.get('jackett_url', ''));
        } catch (e) {}

        function runFallbackSearch() {
            var mirrors = getAllMirrors();
            // Skip already-failed current URL during fallback unless forced
            if (!force && current) {
                var curHost = getHostName(current).toLowerCase();
                mirrors = mirrors.filter(function (u) {
                    return getHostName(u).toLowerCase() !== curHost;
                });
            }

            findBestWorkingParser(mirrors, function (best) {
                if (best && best.url) {
                    state.checking = false;
                    applyParser(best.url, silent);
                    if (onDone) onDone(true, best);
                    return;
                }

                // If all cached mirrors failed, try refreshing mirror list from community sources once
                discoverMirrors(true, function (freshMirrors) {
                    findBestWorkingParser(freshMirrors, function (freshBest) {
                        state.checking = false;
                        if (freshBest && freshBest.url) {
                            applyParser(freshBest.url, silent);
                            if (onDone) onDone(true, freshBest);
                        } else {
                            if (!silent) {
                                notify('Автопарсер: нет доступных серверов (проверьте интернет)');
                            }
                            if (onDone) onDone(false, null);
                        }
                    });
                });
            });
        }

        if (!force && current) {
            testParser(current, function (res) {
                if (res.ok) {
                    state.checking = false;
                    state.lastOkAt = Date.now();
                    if (onDone) onDone(false, res);
                } else {
                    runFallbackSearch();
                }
            });
        } else {
            runFallbackSearch();
        }
    }

    function addSettingsControls() {
        try {
            if (typeof Lampa === 'undefined' || !Lampa.SettingsApi || typeof Lampa.SettingsApi.addParam !== 'function') return;

            Lampa.SettingsApi.addParam({
                component: 'parser',
                param: {
                    name: 'auto_parser_check_now',
                    type: 'button'
                },
                field: {
                    name: 'Автопарсер: найти лучший сервер',
                    description: 'Проверить зеркала и переключиться на самый быстрый живой JacRed'
                },
                onChange: function () {
                    notify('Ищу рабочий парсер...');
                    ensureWorkingParser(true, false);
                }
            });

            Lampa.SettingsApi.addParam({
                component: 'parser',
                param: {
                    name: 'auto_parser_refresh_list',
                    type: 'button'
                },
                field: {
                    name: 'Автопарсер: обновить список зеркал',
                    description: 'Загрузить свежие адреса парсеров из комьюнити-источников'
                },
                onChange: function () {
                    notify('Обновляю список зеркал...');
                    discoverMirrors(true, function (list) {
                        notify('Зеркал в базе: ' + list.length);
                    });
                }
            });
        } catch (e) {}
    }

    function startPlugin() {
        addSettingsControls();

        // Background mirror list refresh (at most once per 24h)
        setTimeout(function () {
            discoverMirrors(false);
        }, 8000);

        // Startup health check (only switches if current parser is dead)
        setTimeout(function () {
            ensureWorkingParser(false, false);
        }, 2000);

        // Periodic silent health check every 15 minutes
        setInterval(function () {
            ensureWorkingParser(false, true);
        }, RECHECK_INTERVAL_MS);

        // Check when user opens Torrents activity
        try {
            if (Lampa.Listener && typeof Lampa.Listener.follow === 'function') {
                Lampa.Listener.follow('activity', function (e) {
                    if (e && e.type === 'start' && e.component === 'torrents') {
                        if (Date.now() - state.lastOkAt > ACTIVITY_MIN_GAP_MS) {
                            ensureWorkingParser(false, false, function (switched) {
                                if (switched && Lampa.Activity && typeof Lampa.Activity.replace === 'function') {
                                    try {
                                        var act = Lampa.Activity.active();
                                        if (act && act.component === 'torrents') {
                                            Lampa.Activity.replace(act);
                                        }
                                    } catch (err) {}
                                }
                            });
                        }
                    }
                });
            }
        } catch (e) {}
    }

    // Export internals only for automated Node.js tests
    if (typeof module !== 'undefined' && module.exports) {
        module.exports = {
            normalizeUrl: normalizeUrl,
            dedupeUrls: dedupeUrls,
            isValidJackettResponse: isValidJackettResponse,
            extractMirrorsFromSource: extractMirrorsFromSource,
            ensureWorkingParser: ensureWorkingParser,
            discoverMirrors: discoverMirrors,
            getAllMirrors: getAllMirrors,
            _state: state
        };
        return;
    }

    try {
        if (window.appready) {
            startPlugin();
        } else if (window.Lampa && Lampa.Listener && typeof Lampa.Listener.follow === 'function') {
            Lampa.Listener.follow('app', function (e) {
                if (e && e.type === 'ready') startPlugin();
            });
        }
    } catch (e) {}
})();
