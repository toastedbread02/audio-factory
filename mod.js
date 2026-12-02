/* ==========================================================================
   AUDIO FACTORY — mod.js  (lab console)

   Two jobs:
   1. Read sounds submitted on the send page from this browser's IndexedDB
      (or take a file from disk), then decode them with Web Audio.
   2. Play the decoded sound out of the real speaker while MediaRecorder
      captures ONLY the microphone, and hand back the resulting take.

   AUTHENTICATION
   Credentials are verified by a real auth service (Supabase Auth / GoTrue over
   its public REST API) and the session carries a signed, short-lived token.
   Only the rotating refresh token is written (this tab, sessionStorage); the
   access token stays in memory and is exchanged on every load. The static page
   still cannot protect its own markup: anyone can read or modify this file. The
   gate proves who is at the keyboard; genuinely private data must live behind a
   server that checks the token on every request.
   ========================================================================== */

(function () {
  'use strict';

  var AUTH_KEY = 'audiofactory.auth.v2';        // rotating refresh token only
  var LEGACY_AUTH_KEY = 'audiofactory.auth.v1';  // old record: access token + email
  var LOG_KEY = 'audiofactory.log.v1';
  var IDLE_MS = 20 * 60 * 1000;

  var AudioCtx = window.AudioContext || window.webkitAudioContext;
  var $ = function (id) { return document.getElementById(id); };

  var els = {
    // auth
    loginPanel: $('loginPanel'),
    loginForm: $('loginForm'),
    loginEmail: $('loginEmail'),
    password: $('password'),
    loginBtn: $('loginBtn'),
    loginError: $('loginError'),
    loginState: $('loginState'),
    authSetup: $('authSetup'),
    dashboard: $('dashboard'),
    sessionState: $('sessionState'),
    sessionEmail: $('sessionEmail'),
    sessionExpiry: $('sessionExpiry'),
    logoutBtn: $('logoutBtn'),
    // stats
    statQueue: $('statQueue'),
    statCount: $('statCount'),
    statTime: $('statTime'),
    statLast: $('statLast'),
    // queue
    queueList: $('queueList'),
    queueEmpty: $('queueEmpty'),
    queueState: $('queueState'),
    loadDiskBtn: $('loadDiskBtn'),
    refreshQueueBtn: $('refreshQueueBtn'),
    modFileInput: $('modFileInput'),
    // recorder
    recState: $('recState'),
    srcName: $('srcName'),
    srcMeta: $('srcMeta'),
    recElapsed: $('recElapsed'),
    recTotal: $('recTotal'),
    recBar: $('recBar'),
    recBarFill: $('recBarFill'),
    recStart: $('recStart'),
    recStop: $('recStop'),
    recLive: $('recLive'),
    recLiveTime: $('recLiveTime'),
    recMeter: $('recMeter'),
    // take
    takePanel: $('takePanel'),
    takeHeadline: $('takeHeadline'),
    takeAudio: $('takeAudio'),
    takeDuration: $('takeDuration'),
    takeFormat: $('takeFormat'),
    takeSize: $('takeSize'),
    takeDownload: $('takeDownload'),
    takeSend: $('takeSend'),
    takeAgain: $('takeAgain'),
    takeQueueBtn: $('takeQueueBtn'),
    // log
    logBody: $('logBody'),
    logEmpty: $('logEmpty'),
    exportBtn: $('exportBtn'),
    clearBtn: $('clearBtn'),
    // toast
    toast: $('toast'),
    toastBody: $('toastBody'),
    toastClose: $('toastClose')
  };

  var sessionTimer = 0;
  var submitting = false;
  var queueItems = [];

  var current = null;        // { name, buffer, requestId }
  var lastTake = null;       // the take waiting to be sent back to the listener
  var lastRead = [];         // the takes as they were last read from the lab
  var audioCtx = null;
  var micStream = null;
  var micNodes = [];
  var recorder = null;
  var chunks = [];
  var analyser = null;
  var levelData = null;
  var rafId = 0;
  var guardId = 0;
  var session = null;
  var resultUrl = null;
  var recStartedAt = 0;
  var busy = false;
  var toastTimer = 0;

  var accessToken = null;      // short-lived token, memory only
  var accessExpiresAt = 0;
  var identity = null;         // verified email from the service, memory only
  var refreshInFlight = null;  // only one refresh at a time
  var idleTimer = 0;
  var idleWatching = false;

  var MIME_CANDIDATES = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/ogg',
    'audio/mp4;codecs=mp4a.40.2',
    'audio/mp4',
    'audio/aac',
    'audio/wav'
  ];

  var EXT_BY_MIME = {
    'audio/webm': 'webm',
    'audio/ogg': 'ogg',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/mpeg': 'mp3',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/wave': 'wav',
    'audio/flac': 'flac',
    'audio/opus': 'opus',
    'audio/3gpp': '3gp'
  };

  var FORMAT_LABEL = {
    'audio/webm': 'WEBM / OPUS',
    'audio/ogg': 'OGG / OPUS',
    'audio/mp4': 'MP4 / AAC',
    'audio/aac': 'AAC',
    'audio/wav': 'WAV',
    'audio/mpeg': 'MP3'
  };

  /* ------------------------------------------------------------------ utils */

  function fmtTime(seconds) {
    var total = Math.max(0, Math.floor(Number(seconds) || 0));
    var m = Math.floor(total / 60);
    var s = total % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function fmtSize(bytes) {
    if (!bytes) return '—';
    var mb = bytes / (1024 * 1024);
    return mb >= 1 ? mb.toFixed(2) + ' MB' : Math.max(1, Math.round(bytes / 1024)) + ' KB';
  }

  function stamp() {
    var d = new Date();
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' +
      p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }

  function extForMime(mime) {
    var base = String(mime || '').split(';')[0].trim().toLowerCase();
    if (EXT_BY_MIME[base]) return EXT_BY_MIME[base];
    var sub = (base.split('/')[1] || '').replace(/[^a-z0-9]/g, '');
    return sub || 'webm';
  }

  function labelForMime(mime) {
    var base = String(mime || '').split(';')[0].trim().toLowerCase();
    return FORMAT_LABEL[base] || base.toUpperCase() || 'UNKNOWN';
  }

  function toast(message) {
    window.clearTimeout(toastTimer);
    els.toastBody.textContent = message;
    els.toast.hidden = false;
    toastTimer = window.setTimeout(function () { els.toast.hidden = true; }, 11000);
  }

  /* --------------------------------------------------------------- lab data */

  // Every read and write below is decided by Postgres row-level security
  // (supabase/schema.sql). There is deliberately no local fallback: without a
  // session, or without moderator rights, these calls return nothing.

  function restRequest(path, options) {
    var cfg = authConfig();
    var opts = options || {};
    var headers = { apikey: cfg.anonKey, Accept: 'application/json' };
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
    if (opts.prefer) headers.Prefer = opts.prefer;

    var init = {
      method: opts.method || 'GET',
      headers: headers,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer'
    };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);

    return fetch(cfg.url + '/rest/v1' + path, init).then(function (response) {
      return response.text().then(function (text) {
        var data = null;
        if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
        return { ok: response.ok, status: response.status, data: data };
      });
    }).catch(function () {
      throw new Error('The lab service could not be reached. Check the connection and auth-config.js.');
    });
  }

  function storageUrl(path) {
    return authConfig().url + '/storage/v1' + path;
  }

  function encodePath(path) {
    return String(path || '').split('/').map(encodeURIComponent).join('/');
  }

  function sessionUid(token) {
    var claims = decodeJwtPayload(token);
    return claims && typeof claims.sub === 'string' ? claims.sub : '';
  }

  // The allowlist lives in public.moderators; Postgres answers this RPC. A
  // visitor who edits the page still cannot read another person's sound.
  function isModerator(token) {
    return restRequest('/rpc/is_moderator', { method: 'POST', token: token, body: {} }).then(function (result) {
      if (!result.ok) return false;
      return result.data === true;
    });
  }

  function listRequests() {
    return ensureAccess().then(function (token) {
      return restRequest('/submissions?select=id,created_at,name,mime,bytes,duration,storage_path&status=eq.queued&order=created_at.desc', { token: token });
    }).then(function (result) {
      if (!result.ok || !Array.isArray(result.data)) return [];
      return result.data;
    }).catch(function () { return []; });
  }

  function fetchSubmission(item) {
    return ensureAccess().then(function (token) {
      return fetch(storageUrl('/object/authenticated/submissions/' + encodePath(item.storage_path)), {
        headers: { apikey: authConfig().anonKey, Authorization: 'Bearer ' + token },
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer'
      });
    }).then(function (response) {
      if (!response.ok) throw new Error('download ' + response.status);
      return response.blob();
    });
  }

  function removeRequest(id) {
    return ensureAccess().then(function (token) {
      return restRequest('/submissions?id=eq.' + encodeURIComponent(id), { method: 'DELETE', token: token });
    }).then(function (result) { return result.ok; }).catch(function () { return false; });
  }

  function readTakes() {
    return ensureAccess().then(function (token) {
      return restRequest('/takes?select=id,created_at,source_id,source_name,duration,format,bytes,storage_path,published&order=created_at.desc&limit=80', { token: token });
    }).then(function (result) {
      return result.ok && Array.isArray(result.data) ? result.data : [];
    }).catch(function () { return []; });
  }

  function saveTake(blob, meta) {
    return ensureAccess().then(function (token) {
      var uid = sessionUid(token);
      if (!uid) throw new Error('no account id');
      var path = uid + '/' + meta.id + '.' + meta.ext;
      meta.storagePath = path;

      return fetch(storageUrl('/object/takes/' + encodePath(path)), {
        method: 'POST',
        headers: {
          apikey: authConfig().anonKey,
          Authorization: 'Bearer ' + token,
          'Content-Type': blob.type || 'application/octet-stream',
          'x-upsert': 'false'
        },
        body: blob,
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer'
      }).then(function (response) {
        if (!response.ok) throw new Error('take upload ' + response.status);
        return restRequest('/takes', {
          method: 'POST',
          token: token,
          prefer: 'return=minimal',
          body: {
            id: meta.id,
            source_id: meta.sourceId || null,
            source_name: meta.sourceName,
            duration: meta.duration,
            format: meta.format,
            bytes: meta.bytes,
            storage_path: path
          }
        });
      }).then(function (result) {
        if (!result.ok) throw new Error('take row ' + result.status);
      });
    });
  }

  // The take is only a draft in this room until the moderator sends it back.
  // The listener's half of supabase/schema.sql filters on `published`, so a
  // take that did not turn out well never leaves the lab.
  function publishTake(take) {
    return ensureAccess().then(function (token) {
      return restRequest('/takes?id=eq.' + encodeURIComponent(take.id) + '&select=id,published', {
        method: 'PATCH',
        token: token,
        prefer: 'return=representation',
        body: { published: true }
      }).then(function (result) {
        // A row-level-security refusal comes back as no row, not as an error:
        // never tell the listener it was sent when nothing was published.
        if (!result.ok || !Array.isArray(result.data) || result.data.length !== 1) {
          throw new Error('send back ' + (result.status || 'no row'));
        }
        if (!take.sourceId) return null;
        // The request leaves the queue only once its take is sent back.
        return restRequest('/submissions?id=eq.' + encodeURIComponent(take.sourceId), {
          method: 'PATCH',
          token: token,
          prefer: 'return=minimal',
          body: { status: 'done' }
        }).catch(function () { return null; });
      });
    });
  }

  function deleteTakes() {
    return readTakes().then(function (list) {
      return ensureAccess().then(function (token) {
        var prefixes = list.map(function (entry) { return String(entry.storage_path || ''); }).filter(Boolean);
        var cleared = prefixes.length
          ? fetch(storageUrl('/object/takes'), {
              method: 'DELETE',
              headers: {
                apikey: authConfig().anonKey,
                Authorization: 'Bearer ' + token,
                'Content-Type': 'application/json'
              },
              body: JSON.stringify({ prefixes: prefixes }),
              cache: 'no-store',
              credentials: 'omit',
              referrerPolicy: 'no-referrer'
            }).catch(function () { /* the rows still get deleted */ })
          : Promise.resolve();

        return cleared.then(function () {
          var uid = sessionUid(token);
          if (!uid) throw new Error('no account id');
          return restRequest('/takes?moderator=eq.' + encodeURIComponent(uid), { method: 'DELETE', token: token });
        });
      });
    }).then(function (result) {
      return !!(result && result.ok);
    }).catch(function () { return false; });
  }

  /* --------------------------------------------------------------- session */

  function authConfig() {
    var raw = window.AUDIO_FACTORY_AUTH || {};
    return {
      url: String(raw.url || '').trim().replace(/\/+$/, ''),
      anonKey: String(raw.anonKey || '').trim()
    };
  }

  function authConfigured() {
    var cfg = authConfig();
    return /^https?:\/\//i.test(cfg.url) && cfg.anonKey.length > 20;
  }

  function authRequest(path, options) {
    var cfg = authConfig();
    var opts = options || {};
    var headers = { apikey: cfg.anonKey, 'Content-Type': 'application/json' };
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    var init = {
      method: opts.method || 'POST',
      headers: headers,
      cache: 'no-store',
      credentials: 'omit',
      referrerPolicy: 'no-referrer'
    };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);

    return fetch(cfg.url + path, init).then(function (response) {
      return response.text().then(function (text) {
        var data = {};
        if (text) {
          try { data = JSON.parse(text); } catch (e) { data = {}; }
        }
        return { ok: response.ok, status: response.status, data: data };
      });
    }).catch(function () {
      throw new Error('The authentication service could not be reached. Check the connection and auth-config.js.');
    });
  }

  function authErrorMessage(result) {
    var data = result.data || {};
    var raw = data.error_description || data.msg || data.message || data.error || '';
    var text = String(raw);
    if (result.status === 429) return 'Too many attempts. Wait a minute, then try again.';
    if (/invalid login credentials|invalid_grant|invalid password/i.test(text)) return 'Wrong email or password.';
    if (/email not confirmed/i.test(text)) return 'This account has not confirmed its email address yet.';
    if (/user not found/i.test(text)) return 'No account exists with that email in this project.';
    if (/signups not allowed|signup.*disabled/i.test(text)) return 'Public sign-up is disabled. Use the moderator account created in the auth project.';
    return text || ('Sign-in failed (' + result.status + ').');
  }

  function readSession() {
    // Only the refresh token is persisted. It rotates on every use, so a copy
    // taken from storage is invalidated by the next legitimate refresh.
    try {
      var raw = sessionStorage.getItem(AUTH_KEY);
      if (!raw) return null;
      var data = JSON.parse(raw);
      // A current project's refresh token is a short opaque string (about a
      // dozen characters), not a JWT — never judge it by its length. The
      // provider is the authority on whether it is still valid.
      if (!data || typeof data.refresh !== 'string' || !data.refresh) return null;
      return { refresh: data.refresh };
    } catch (e) {
      return null;
    }
  }

  function writeSession(payload) {
    var refresh = payload && payload.refresh_token;
    var access = payload && payload.access_token;
    if (!refresh || !access) throw new Error('The auth service returned an incomplete session.');

    accessToken = access;
    accessExpiresAt = Number(payload.expires_at)
      ? Number(payload.expires_at) * 1000
      : Date.now() + (Number(payload.expires_in) || 3600) * 1000;

    // The access token never touches storage; only the rotating refresh token does.
    try { sessionStorage.setItem(AUTH_KEY, JSON.stringify({ refresh: refresh })); } catch (e) { /* ignore */ }
    return { access: access, refresh: refresh };
  }

  function clearSession() {
    accessToken = null;
    accessExpiresAt = 0;
    identity = null;
    try { sessionStorage.removeItem(AUTH_KEY); } catch (e) { /* ignore */ }
  }

  function decodeJwtPayload(token) {
    try {
      var part = String(token || '').split('.')[1];
      if (!part) return null;
      var base64 = part.replace(/-/g, '+').replace(/_/g, '/');
      var padded = base64 + '==='.slice(0, (4 - base64.length % 4) % 4);
      var binary = atob(padded);
      var encoded = '';
      for (var i = 0; i < binary.length; i++) {
        encoded += '%' + ('00' + binary.charCodeAt(i).toString(16)).slice(-2);
      }
      var claims = JSON.parse(decodeURIComponent(encoded));
      return claims && typeof claims === 'object' ? claims : null;
    } catch (e) {
      return null;
    }
  }

  // A cheap client-side check only: the signature is verified by the server,
  // never here. This just avoids keeping a token that is already stale.
  function usableToken(token) {
    var claims = decodeJwtPayload(token);
    if (!claims || typeof claims.exp !== 'number') return false;
    if (claims.exp * 1000 <= Date.now() + 5000) return false;
    if (claims.aud && String(claims.aud).indexOf('authenticated') === -1) return false;
    return true;
  }

  function accessExpiringSoon() {
    return !accessToken || Date.now() > accessExpiresAt - 60000;
  }

  function signIn(email, password) {
    return authRequest('/auth/v1/token?grant_type=password', {
      body: { email: email, password: password }
    }).then(function (result) {
      if (!result.ok) throw new Error(authErrorMessage(result));
      var sessionNow = writeSession(result.data);
      if (!usableToken(sessionNow.access)) throw new Error('The auth service returned an unusable token.');
      return sessionNow;
    });
  }

  function refreshSession(stored) {
    if (refreshInFlight) return refreshInFlight;

    var refresh = stored && stored.refresh;
    if (!refresh) return Promise.reject(new Error('Your session ended. Sign in again.'));

    refreshInFlight = authRequest('/auth/v1/token?grant_type=refresh_token', {
      body: { refresh_token: refresh }
    }).then(function (result) {
      if (!result.ok) throw new Error('Session refresh failed.');
      var sessionNow = writeSession(result.data);
      if (!usableToken(sessionNow.access)) throw new Error('Session refresh failed.');
      return sessionNow;
    }).then(function (sessionNow) {
      refreshInFlight = null;
      return sessionNow;
    }, function (err) {
      refreshInFlight = null;
      throw err;
    });

    return refreshInFlight;
  }

  function ensureAccess() {
    var stored = readSession();
    if (!stored) return Promise.reject(new Error('Your session ended. Sign in again.'));
    if (!accessExpiringSoon()) return Promise.resolve(accessToken);
    return refreshSession(stored).then(function (sessionNow) {
      return sessionNow.access;
    });
  }

  function fetchUser() {
    return ensureAccess().then(function (token) {
      return authRequest('/auth/v1/user', { method: 'GET', token: token });
    }).then(function (result) {
      if (result.ok) {
        var user = result.data || {};
        if (!user.id || !user.email) throw new Error('The auth service returned an unexpected user.');
        identity = String(user.email).toLowerCase();
        return { id: user.id, email: user.email };
      }
      if (result.status === 401 || result.status === 403) {
        clearSession();
        return null;
      }
      throw new Error(authErrorMessage(result));
    });
  }

  function revokeToken(token) {
    if (!token) return Promise.resolve();
    return authRequest('/auth/v1/logout', { token: token, body: {} }).catch(function () {
      /* the local sign-out already happened */
    });
  }

  function renderSessionIdentity(user) {
    var email = (user && user.email) || identity || 'moderator';
    els.sessionEmail.textContent = email;
    els.sessionState.textContent = 'SIGNED IN';
    els.sessionExpiry.textContent = '· verified session';
  }

  function touchActivity() {
    if (!idleWatching) return;
    window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(function () {
      if (session) return; // never sign out in the middle of a take
      var token = accessToken;
      stopIdleWatch();
      clearSession();
      showLogin('Signed out after 20 minutes without activity.');
      revokeToken(token);
    }, IDLE_MS);
  }

  function startIdleWatch() {
    stopIdleWatch();
    idleWatching = true;
    document.addEventListener('pointerdown', touchActivity, true);
    document.addEventListener('keydown', touchActivity, true);
    touchActivity();
  }

  function stopIdleWatch() {
    idleWatching = false;
    window.clearTimeout(idleTimer);
    document.removeEventListener('pointerdown', touchActivity, true);
    document.removeEventListener('keydown', touchActivity, true);
  }

  function showLogin(message) {
    stopIdleWatch();
    window.clearInterval(sessionTimer);
    els.dashboard.hidden = true;
    els.authSetup.hidden = true;
    els.loginPanel.hidden = false;
    els.loginState.textContent = 'LOCKED';
    if (message) {
      els.loginError.textContent = message;
      els.loginError.hidden = false;
    } else {
      els.loginError.hidden = true;
    }
    window.setTimeout(function () { els.loginEmail.focus(); }, 30);
  }

  function showAuthSetup() {
    window.clearInterval(sessionTimer);
    els.dashboard.hidden = true;
    els.loginPanel.hidden = true;
    els.authSetup.hidden = false;
    els.loginState.textContent = 'UNCONFIGURED';
  }

  function watchSession() {
    if (els.dashboard.hidden) return;
    fetchUser().then(function (user) {
      if (!user) {
        showLogin('Your session expired. Sign in again.');
        return;
      }
      renderSessionIdentity(user);
    }).catch(function (err) {
      showLogin(err && err.message ? err.message : 'Your session is no longer valid. Sign in again.');
    });
  }

  function showDashboard(user, session) {
    els.loginPanel.hidden = true;
    els.authSetup.hidden = true;
    els.dashboard.hidden = false;
    els.password.value = '';
    els.loginError.hidden = true;
    els.loginState.textContent = 'SIGNED IN';

    // The old build logged takes in localStorage; that log is gone.
    try { localStorage.removeItem(LOG_KEY); } catch (e) { /* ignore */ }

    renderSessionIdentity(user);
    refreshQueue();
    renderLog();
    updateRecControls();

    window.clearInterval(sessionTimer);
    sessionTimer = window.setInterval(watchSession, 60000);
    startIdleWatch();
  }

  /* ----------------------------------------------------------------- queue */

  function renderQueue() {
    listRequests().then(function (items) {
      queueItems = items;

      els.queueList.textContent = '';
      els.queueEmpty.hidden = items.length > 0;
      els.queueState.textContent = items.length + ' IN QUEUE';
      els.statQueue.textContent = String(items.length);

      items.forEach(function (item) {
        var li = document.createElement('li');
        li.className = 'qitem';
        if (current && current.requestId === item.id) li.className += ' qitem--loaded';

        var main = document.createElement('div');
        main.className = 'qitem__main';

        var name = document.createElement('p');
        name.className = 'qitem__name';
        name.textContent = item.name || 'untitled audio';
        main.appendChild(name);

        var meta = document.createElement('p');
        meta.className = 'qitem__meta';
        var when = item.created_at ? new Date(item.created_at).toLocaleString() : '—';
        meta.textContent = [
          item.id || '',
          when,
          item.duration ? fmtTime(item.duration) : 'unknown length',
          fmtSize(Number(item.bytes) || 0)
        ].filter(Boolean).join('  ·  ');
        main.appendChild(meta);

        var actions = document.createElement('div');
        actions.className = 'qitem__actions';

        var load = document.createElement('button');
        load.type = 'button';
        load.className = 'btn btn--tiny';
        load.textContent = 'Load';
        load.setAttribute('data-load', item.id || '');

        var remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'btn btn--tiny btn--danger';
        remove.textContent = 'Remove';
        remove.setAttribute('data-remove', item.id || '');

        actions.appendChild(load);
        actions.appendChild(remove);

        li.appendChild(main);
        li.appendChild(actions);
        els.queueList.appendChild(li);
      });
    });
  }

  function refreshQueue() {
    if (!els.dashboard.hidden) renderQueue();
  }

  /* --------------------------------------------------------------- recorder */

  function setRecState(text) {
    els.recState.textContent = text;
  }

  function updateRecControls() {
    els.recStart.disabled = busy || !current || !!session;
    els.recStop.disabled = !session;
    els.recStart.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  function setProgress(ratio) {
    var r = Math.min(1, Math.max(0, ratio || 0));
    els.recBarFill.style.transform = 'scaleX(' + r + ')';
    els.recBar.setAttribute('aria-valuenow', String(Math.round(r * 100)));
  }

  function setLive(on) {
    els.recLive.hidden = !on;
    if (!on) {
      els.recMeter.style.width = '0%';
      els.recLiveTime.textContent = '0:00';
    }
  }

  function renderSource() {
    if (!current) {
      els.srcName.textContent = 'No sound loaded';
      els.srcMeta.textContent = 'Load a submitted sound or a file from disk to arm the recorder.';
      els.recTotal.textContent = '0:00';
      setRecState('NO SOURCE');
      updateRecControls();
      return;
    }
    var buffer = current.buffer;
    var channels = buffer.numberOfChannels === 1 ? 'mono' : buffer.numberOfChannels + ' ch';
    els.srcName.textContent = current.name;
    els.srcMeta.textContent = fmtTime(buffer.duration) + '  ·  ' + Math.round(buffer.sampleRate) + ' Hz  ·  ' + channels +
      (current.requestId ? '  ·  ' + current.requestId : '  ·  from disk');
    els.recTotal.textContent = fmtTime(buffer.duration);
    els.recElapsed.textContent = '0:00';
    setProgress(0);
    setRecState('READY');
    updateRecControls();
  }

  function decodeBuffer(arrayBuffer) {
    var ctx = new AudioCtx();
    var promise = new Promise(function (resolve, reject) {
      var settled = false;
      var ok = function (buf) { if (!settled) { settled = true; resolve(buf); } };
      var fail = function (err) { if (!settled) { settled = true; reject(err || new Error('decode failed')); } };
      try {
        var maybe = ctx.decodeAudioData(arrayBuffer.slice(0), ok, fail);
        if (maybe && typeof maybe.then === 'function') maybe.then(ok, fail);
      } catch (err) {
        fail(err);
      }
    });
    return promise.then(function (buf) {
      try { ctx.close(); } catch (e) { /* ignore */ }
      return buf;
    }, function (err) {
      try { ctx.close(); } catch (e) { /* ignore */ }
      throw err;
    });
  }

  function loadSound(name, blob, requestId) {
    if (busy || session) {
      toast('Stop the current recording before loading another sound.');
      return;
    }
    if (!AudioCtx) {
      toast('This browser has no Web Audio API, so the recorder cannot run here.');
      return;
    }

    busy = true;
    setRecState('DECODING');
    updateRecControls();

    blob.arrayBuffer().then(function (buf) {
      return decodeBuffer(buf);
    }).then(function (audioBuffer) {
      if (!audioBuffer || !audioBuffer.length) throw new Error('empty audio');
      current = { name: name || 'untitled audio', buffer: audioBuffer, requestId: requestId || null };
      clearTake();
      renderSource();
      renderQueue();
      var recorderPanel = document.querySelector('[aria-labelledby="recTitle"]');
      if (recorderPanel) recorderPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }).catch(function () {
      setRecState(current ? 'READY' : 'NO SOURCE');
      toast('That sound could not be decoded in this browser. MP3, WAV and M4A are the safest formats.');
    }).then(function () {
      busy = false;
      updateRecControls();
    });
  }

  function clearTake() {
    if (resultUrl) {
      URL.revokeObjectURL(resultUrl);
      resultUrl = null;
    }
    els.takeAudio.pause();
    els.takeAudio.removeAttribute('src');
    try { els.takeAudio.load(); } catch (e) { /* ignore */ }
    els.takePanel.hidden = true;
    els.takeDownload.removeAttribute('href');
    els.takeDownload.removeAttribute('download');
    lastTake = null;
    els.takeSend.disabled = true;
    els.takeSend.textContent = 'Send it back to the listener';
  }

  function attachMeter(ctx, stream) {
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.72;
    levelData = new Uint8Array(analyser.fftSize);

    var micNode = ctx.createMediaStreamSource(stream);
    var mute = ctx.createGain();
    mute.gain.value = 0;

    micNode.connect(analyser);
    analyser.connect(mute);
    mute.connect(ctx.destination);
    micNodes = [micNode, mute];
  }

  function cleanupAudio() {
    if (guardId) { window.clearTimeout(guardId); guardId = 0; }
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch (e) { /* ignore */ }
      recorder = null;
    }
    if (session && session.node) {
      try { session.node.stop(); } catch (e) { /* ignore */ }
      try { session.node.disconnect(); } catch (e) { /* ignore */ }
    }
    if (micStream) {
      micStream.getTracks().forEach(function (track) {
        try { track.stop(); } catch (e) { /* ignore */ }
      });
      micStream = null;
    }
    for (var i = 0; i < micNodes.length; i++) {
      try { micNodes[i].disconnect(); } catch (e) { /* ignore */ }
    }
    micNodes = [];
    analyser = null;
    levelData = null;
    if (audioCtx) {
      var ctx = audioCtx;
      audioCtx = null;
      try {
        var closing = ctx.close();
        if (closing && closing.catch) closing.catch(function () {});
      } catch (e) { /* ignore */ }
    }
    session = null;
  }

  function pickMime() {
    if (!window.MediaRecorder) return null;
    if (typeof window.MediaRecorder.isTypeSupported !== 'function') return '';
    for (var i = 0; i < MIME_CANDIDATES.length; i++) {
      try {
        if (window.MediaRecorder.isTypeSupported(MIME_CANDIDATES[i])) return MIME_CANDIDATES[i];
      } catch (e) { /* ignore */ }
    }
    return null;
  }

  function acquireMic() {
    var preferred = {
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      video: false
    };
    return navigator.mediaDevices.getUserMedia(preferred).catch(function (err) {
      var name = err && err.name;
      if (name === 'OverconstrainedError' || name === 'TypeError' || name === 'NotSupportedError') {
        return navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      }
      throw err;
    });
  }

  function reportMicError(err) {
    var name = (err && err.name) || '';
    var message;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      message = 'Microphone permission was denied, so nothing was recorded. Allow the microphone for this site in your browser settings, then press start recording again.';
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      message = 'No microphone was found on this device. Connect or enable one, then try again.';
    } else if (name === 'NotReadableError' || name === 'TrackStartError') {
      message = 'The microphone is busy or blocked by another app. Close the other app or tab using it, then try again.';
    } else {
      message = 'The microphone could not be opened (' + (name || 'unknown error') + '). Nothing was recorded.';
    }
    toast(message);
  }

  function tick() {
    if (!session) return;
    var ctx = session.ctx;
    var elapsed = Math.min(session.duration, Math.max(0, ctx.currentTime - session.startAt));

    els.recElapsed.textContent = fmtTime(elapsed);
    els.recLiveTime.textContent = fmtTime(elapsed);
    setProgress(session.duration ? elapsed / session.duration : 0);

    if (analyser && levelData) {
      analyser.getByteTimeDomainData(levelData);
      var sum = 0;
      for (var i = 0; i < levelData.length; i++) {
        var v = (levelData[i] - 128) / 128;
        sum += v * v;
      }
      var rms = Math.sqrt(sum / levelData.length);
      els.recMeter.style.width = Math.min(100, Math.round(Math.pow(rms, 0.55) * 150)) + '%';
    }

    rafId = requestAnimationFrame(tick);
  }

  function probeDuration(url) {
    return new Promise(function (resolve) {
      var probe = new Audio();
      var done = false;
      var finish = function (value) {
        if (done) return;
        done = true;
        probe.removeAttribute('src');
        resolve(Number.isFinite(value) && value > 0 ? value : 0);
      };
      probe.preload = 'metadata';
      probe.onloadedmetadata = function () { finish(probe.duration); };
      probe.onerror = function () { finish(0); };
      window.setTimeout(function () { finish(0); }, 6000);
      probe.src = url;
    });
  }

  async function finalizeRecording() {
    var measured = recStartedAt ? (performance.now() - recStartedAt) / 1000 : 0;
    var mime = (recorder && recorder.mimeType) || 'audio/webm';
    var blob = new Blob(chunks, { type: mime });
    chunks = [];

    var elapsed = 0;
    if (session) elapsed = Math.max(0, session.ctx.currentTime - session.startAt);

    cleanupAudio();
    setLive(false);
    setProgress(1);
    setRecState('ENCODING');

    if (!blob.size) {
      busy = false;
      setRecState(current ? 'READY' : 'NO SOURCE');
      toast('The recorder returned an empty file. Nothing was saved — try again and keep this tab in the foreground.');
      updateRecControls();
      return;
    }

    resultUrl = URL.createObjectURL(blob);
    var probed = await probeDuration(resultUrl);
    var duration = probed || (measured > 0 ? measured : elapsed);
    var ext = extForMime(blob.type || mime);
    var name = 'audiofactory-take-' + stamp() + '.' + ext;

    els.takeAudio.src = resultUrl;
    els.takeDuration.textContent = fmtTime(duration);
    els.takeFormat.textContent = labelForMime(blob.type || mime);
    els.takeSize.textContent = fmtSize(blob.size);
    els.takeHeadline.textContent = 'ROOM TAKE — ' + (current ? current.name : 'sound');
    els.takeDownload.href = resultUrl;
    els.takeDownload.setAttribute('download', name);
    lastTake = null;
    els.takeSend.disabled = true;
    els.takeSend.textContent = 'Send it back to the listener';
    els.takePanel.hidden = false;
    els.takePanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    busy = false;
    setRecState('TAKE READY');
    updateRecControls();

    var meta = {
      id: 'take-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6),
      sourceId: current ? current.requestId : null,
      sourceName: current ? current.name : 'unknown',
      duration: Math.round(duration * 10) / 10,
      format: ext.toUpperCase(),
      ext: ext,
      bytes: blob.size
    };

    saveTake(blob, meta).then(function () {
      lastTake = meta;
      els.takeSend.disabled = false;
      renderLog();
    }).catch(function () {
      lastTake = null;
      els.takeSend.disabled = true;
      toast('The take stayed on this device: it did not reach the lab, so it is not in the log and cannot be sent back yet. Check the connection, then record it again.');
      renderLog();
    });
  }

  function endRecording(reason) {
    if (!session || session.ending) return;
    session.ending = true;
    setRecState(reason === 'manual' ? 'STOPPING' : 'PLAYBACK END');
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (session.node) {
      try { session.node.stop(); } catch (e) { /* ignore */ }
    }
    setLive(false);
    if (recorder && recorder.state === 'recording') {
      try { recorder.stop(); } catch (e) { finalizeRecording(); }
    } else {
      finalizeRecording();
    }
  }

  async function startRecording() {
    if (!current || session || busy) return;

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
      toast('This browser cannot open a microphone from a page. Use HTTPS (or localhost) in a current Chrome, Safari, Firefox or Edge.');
      return;
    }
    if (!window.MediaRecorder) {
      toast('MediaRecorder is not available in this browser, so the take cannot be saved.');
      return;
    }
    var mime = pickMime();
    if (mime === null) {
      toast('This browser reports no usable audio recording format. Try Chrome, Safari or Firefox.');
      return;
    }

    clearTake();
    busy = true;
    setRecState('ARMING');
    setProgress(0);
    els.recElapsed.textContent = '0:00';
    updateRecControls();

    var ctx;
    try {
      ctx = new AudioCtx({ latencyHint: 'interactive' });
    } catch (e) {
      try { ctx = new AudioCtx(); } catch (e2) {
        busy = false;
        setRecState('READY');
        toast('An audio context could not be created in this browser.');
        updateRecControls();
        return;
      }
    }
    audioCtx = ctx;

    try {
      if (ctx.state === 'suspended') await ctx.resume();
    } catch (e) { /* retried after the mic is granted */ }

    try {
      micStream = await acquireMic();
      var tracks = micStream.getAudioTracks ? micStream.getAudioTracks() : [];
      if (!tracks.length) throw new Error('no audio track');
    } catch (err) {
      cleanupAudio();
      busy = false;
      setRecState(current ? 'READY' : 'NO SOURCE');
      setLive(false);
      updateRecControls();
      reportMicError(err);
      return;
    }

    try {
      if (ctx.state !== 'running') await ctx.resume();
    } catch (e) { /* the source starts when the context resumes */ }

    try {
      recorder = new window.MediaRecorder(micStream, mime ? { mimeType: mime } : undefined);
    } catch (err) {
      try {
        recorder = new window.MediaRecorder(micStream);
      } catch (err2) {
        cleanupAudio();
        busy = false;
        setRecState(current ? 'READY' : 'NO SOURCE');
        updateRecControls();
        toast('The microphone stream could not be recorded in a supported container. Try another browser.');
        return;
      }
    }

    attachMeter(ctx, micStream);

    chunks = [];
    recorder.ondataavailable = function (event) {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };
    recorder.onerror = function (event) {
      var err = event && event.error;
      cleanupAudio();
      busy = false;
      setLive(false);
      setRecState(current ? 'READY' : 'NO SOURCE');
      updateRecControls();
      toast('The recording stopped early: ' + ((err && err.name) || 'recorder error') + '. Nothing was saved.');
    };
    recorder.onstop = function () { finalizeRecording(); };

    try {
      recorder.start(250);
    } catch (err) {
      cleanupAudio();
      busy = false;
      setRecState(current ? 'READY' : 'NO SOURCE');
      updateRecControls();
      toast('The recorder could not start. Nothing was recorded.');
      return;
    }

    recStartedAt = performance.now();

    session = {
      ctx: ctx,
      duration: current.buffer.duration,
      startAt: ctx.currentTime + 0.12,
      node: null,
      ending: false
    };

    var node = ctx.createBufferSource();
    node.buffer = current.buffer;
    node.connect(ctx.destination); // the physical speaker path
    node.onended = function () {
      if (session && !session.ending) endRecording('playback');
    };
    session.node = node;
    node.start(session.startAt);

    busy = false;
    setLive(true);
    setRecState('RECORDING');
    updateRecControls();
    els.recLiveTime.textContent = '0:00';
    rafId = requestAnimationFrame(tick);

    guardId = window.setTimeout(function () {
      guardId = 0;
      if (!session || session.ctx.state === 'running') return;
      toast('The browser kept audio playback suspended, so no take was made. Check that silent mode is off and press start recording again.');
      cleanupAudio();
      busy = false;
      setLive(false);
      setProgress(0);
      setRecState(current ? 'READY' : 'NO SOURCE');
      updateRecControls();
    }, 3000);
  }

  /* ------------------------------------------------------------------- log */

  function renderLog() {
    readTakes().then(function (list) {
      lastRead = list;
      els.logBody.textContent = '';
      els.logEmpty.hidden = list.length > 0;

      var total = 0;
      var last = '—';

      list.forEach(function (entry, index) {
        var duration = Number(entry.duration) || 0;
        total += duration;

        var when = '';
        var date = entry.created_at ? new Date(entry.created_at) : null;
        if (date && !isNaN(date.getTime())) {
          when = date.toLocaleString();
          if (index === 0) last = when;
        }

        var cells = [
          String(entry.id || 'take-' + (index + 1)),
          when || '—',
          String(entry.source_name || 'unknown'),
          fmtTime(duration),
          String(entry.format || '—'),
          fmtSize(Number(entry.bytes) || 0)
        ];

        var tr = document.createElement('tr');
        cells.forEach(function (value, cellIndex) {
          var td = document.createElement('td');
          td.textContent = value;
          if (cellIndex === 0) td.style.color = '#f3efe6';
          tr.appendChild(td);
        });

        var sent = document.createElement('td');
        if (entry.published) {
          sent.textContent = 'SENT';
        } else {
          var send = document.createElement('button');
          send.type = 'button';
          send.className = 'btn btn--tiny';
          send.textContent = 'Send back';
          send.setAttribute('data-send', entry.id || '');
          sent.appendChild(send);
        }
        tr.appendChild(sent);
        els.logBody.appendChild(tr);
      });

      els.statCount.textContent = String(list.length);
      els.statTime.textContent = fmtTime(total);
      els.statLast.textContent = last;
    }).catch(function () {
      els.logBody.textContent = '';
      els.logEmpty.hidden = false;
    });
  }

  /* -------------------------------------------------------------- handlers */

  els.loginForm.addEventListener('submit', function (event) {
    event.preventDefault();
    if (submitting) return;

    if (!authConfigured()) {
      showAuthSetup();
      return;
    }

    var email = els.loginEmail.value.trim();
    var password = els.password.value;

    if (!email || !password) {
      els.loginError.textContent = 'Enter the moderator email and password.';
      els.loginError.hidden = false;
      return;
    }

    submitting = true;
    els.loginBtn.disabled = true;
    els.loginBtn.textContent = 'Checking…';
    els.loginError.hidden = true;
    els.loginState.textContent = 'CHECKING';

    signIn(email, password).then(function () {
      return fetchUser();
    }).then(function (user) {
      if (!user) throw new Error('Signed in, but the session could not be verified. Try again.');
      return isModerator(accessToken).then(function (allowed) {
        if (allowed) {
          showDashboard(user);
          return;
        }
        var token = accessToken;
        clearSession();
        revokeToken(token);
        throw new Error('That account is not a moderator of this lab.');
      });
    }).catch(function (err) {
      clearSession();
      els.password.value = '';
      showLogin(err && err.message ? err.message : 'Sign-in failed.');
    }).then(function () {
      submitting = false;
      els.loginBtn.disabled = false;
      els.loginBtn.textContent = 'Log in';
    });
  });

  els.logoutBtn.addEventListener('click', function () {
    if (session) {
      toast('Stop the take before logging out: the microphone is still recording.');
      return;
    }
    var token = accessToken;
    stopIdleWatch();
    window.clearInterval(sessionTimer);
    clearSession();
    showLogin();
    revokeToken(token);
  });

  els.queueList.addEventListener('click', function (event) {
    var button = event.target.closest ? event.target.closest('button') : null;
    if (!button) return;

    var loadId = button.getAttribute('data-load');
    var removeId = button.getAttribute('data-remove');

    if (loadId) {
      var item = queueItems.filter(function (entry) { return entry.id === loadId; })[0];
      if (!item) {
        toast('That queued sound is no longer in the list. Refresh the queue.');
        return;
      }
      fetchSubmission(item).then(function (blob) {
        loadSound(item.name, blob, item.id);
      }).catch(function () {
        toast('That sound could not be downloaded from the lab. Refresh the queue and try again.');
      });
    }

    if (removeId) {
      removeRequest(removeId).then(function (ok) {
        if (!ok) {
          toast('That request could not be removed.');
        }
        renderQueue();
      });
    }
  });

  els.loadDiskBtn.addEventListener('click', function () {
    els.modFileInput.value = '';
    els.modFileInput.click();
  });

  els.modFileInput.addEventListener('change', function () {
    var file = els.modFileInput.files && els.modFileInput.files[0];
    if (file) loadSound(file.name, file, null);
  });

  els.refreshQueueBtn.addEventListener('click', renderQueue);

  els.recStart.addEventListener('click', startRecording);
  els.recStop.addEventListener('click', function () {
    if (session) endRecording('manual');
  });

  els.takeAgain.addEventListener('click', function () {
    if (!current) return;
    clearTake();
    startRecording();
  });

  els.takeQueueBtn.addEventListener('click', function () {
    var queuePanel = document.querySelector('[aria-labelledby="queueTitle"]');
    if (queuePanel) queuePanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  els.takeSend.addEventListener('click', function () {
    if (!lastTake || busy) return;
    els.takeSend.disabled = true;
    els.takeSend.textContent = 'Sending…';
    publishTake(lastTake).then(function () {
      els.takeSend.textContent = 'Sent to the listener';
      toast('Sent back. The listener can now play and download this take as their finished sound.');
      renderLog();
    }).catch(function () {
      els.takeSend.disabled = false;
      els.takeSend.textContent = 'Send it back to the listener';
      toast('The take stayed in the lab: it was not sent back. Check the connection and press send again.');
    });
  });

  els.logBody.addEventListener('click', function (event) {
    var button = event.target.closest ? event.target.closest('button[data-send]') : null;
    if (!button) return;
    var take = lastRead.filter(function (entry) { return entry.id === button.getAttribute('data-send'); })[0];
    if (!take) {
      toast('That take is no longer in the log. Refresh the log and try again.');
      return;
    }
    button.disabled = true;
    publishTake(take).then(function () {
      toast('Sent back. The listener gets this take as their finished sound.');
      renderLog();
    }).catch(function () {
      button.disabled = false;
      toast('That take stayed in the lab: it was not sent back. Check the connection and try again.');
    });
  });

  els.exportBtn.addEventListener('click', function () {
    readTakes().then(function (takes) {
      var payload = {
        app: 'AUDIO FACTORY',
        kind: 'lab-take-log',
        exported: new Date().toISOString(),
        note: 'Metadata only, from your own account: no audio, no other person\'s submissions.',
        takes: takes
      };
      var blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      var url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = 'audiofactory-take-log.json';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
    }).catch(function () {
      toast('The take log could not be loaded from the lab.');
    });
  });

  els.clearBtn.addEventListener('click', function () {
    var ok = window.confirm('Delete your takes from the lab? This removes your own log entries and their audio files. It does not touch the submitted queue or anyone else\'s account.');
    if (!ok) return;
    deleteTakes().then(function (ok) {
      if (!ok) toast('The takes could not be deleted from the lab.');
      renderLog();
    });
  });

  els.toastClose.addEventListener('click', function () {
    els.toast.hidden = true;
    window.clearTimeout(toastTimer);
  });

  window.addEventListener('focus', refreshQueue);

  // Session health is handled by watchSession(), started by showDashboard().

  window.addEventListener('pagehide', function () {
    if (resultUrl) URL.revokeObjectURL(resultUrl);
    cleanupAudio();
  });

  /* ------------------------------------------------------------------ boot */

  (function boot() {
    // GitHub Pages cannot send X-Frame-Options, so break out of (or stay inert
    // inside) a third-party frame instead of trusting a header we cannot set.
    if (window.top !== window.self) {
      try { window.top.location = window.self.location.href; } catch (e) { /* stay inert */ }
      return;
    }

    // A credential must never arrive in the address bar or leak as a referrer.
    if (location.search || location.hash) {
      try { history.replaceState(null, '', location.pathname); } catch (e) { /* ignore */ }
    }

    // The v1 record held a full access token and the moderator email.
    try { sessionStorage.removeItem(LEGACY_AUTH_KEY); } catch (e) { /* ignore */ }

    if (!authConfigured()) {
      showAuthSetup();
      updateRecControls();
      return;
    }

    var stored = readSession();
    if (!stored) {
      showLogin();
      updateRecControls();
      return;
    }

    els.loginState.textContent = 'VERIFYING';

    // Every load exchanges the refresh token for a fresh access token, so no
    // bearer token is ever read back out of storage.
    refreshSession(stored).then(function () {
      return fetchUser();
    }).then(function (user) {
      if (!user) {
        clearSession();
        showLogin('Your session is no longer valid. Sign in again.');
        return;
      }
      return isModerator(accessToken).then(function (allowed) {
        if (allowed) {
          showDashboard(user);
          return;
        }
        var token = accessToken;
        clearSession();
        revokeToken(token);
        showLogin('That account is not a moderator of this lab.');
      });
    }).catch(function (err) {
      clearSession();
      var message = err && err.message ? err.message : 'Your session could not be verified. Sign in again.';
      showLogin(/could not be reached/i.test(message) ? message : 'Your session is no longer valid. Sign in again.');
    }).then(function () {
      updateRecControls();
    });
  })();
})();
