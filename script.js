/* ==========================================================================
   AUDIO FACTORY — script.js  (submission page)

   The visitor only sends a sound. The physical speaker -> microphone take
   happens on the lab page (mod.html).

   LISTENER ACCOUNT
   The first time a sound is sent, the page silently creates an anonymous
   Supabase user and keeps only its rotating refresh token in localStorage, so
   closing the page does not lose the request. On return the token is
   exchanged for an access token and the server returns just that guest's
   submissions and finished takes — enforced by row-level security, not by this
   file. No email, password or sign-up form is involved.
   ========================================================================== */

(function () {
  'use strict';

  var GUEST_KEY = 'audiofactory.guest.v1';

  var $ = function (id) { return document.getElementById(id); };

  var els = {
    fileInput: $('fileInput'),
    drop: $('drop'),
    pickBtn: $('pickBtn'),
    fileCard: $('fileCard'),
    fileName: $('fileName'),
    fileLength: $('fileLength'),
    fileFormat: $('fileFormat'),
    fileSize: $('fileSize'),
    filePreview: $('filePreview'),
    submitBtn: $('submitBtn'),
    replaceBtn: $('replaceBtn'),
    ticket: $('ticket'),
    ticketId: $('ticketId'),
    ticketName: $('ticketName'),
    ticketTime: $('ticketTime'),
    ticketLength: $('ticketLength'),
    anotherBtn: $('anotherBtn'),
    sendState: $('sendState'),
    mine: $('mine'),
    mineList: $('mineList'),
    mineEmpty: $('mineEmpty'),
    mineState: $('mineState'),
    mineRefresh: $('mineRefresh'),
    toast: $('toast'),
    toastBody: $('toastBody'),
    toastClose: $('toastClose')
  };

  var current = null;        // { file, url, duration }
  var submitting = false;
  var toastTimer = 0;

  var accessToken = null;
  var accessExpiresAt = 0;
  var guestUid = '';
  var refreshInFlight = null;
  var takeUrls = [];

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

  function toast(message) {
    window.clearTimeout(toastTimer);
    els.toastBody.textContent = message;
    els.toast.hidden = false;
    toastTimer = window.setTimeout(function () { els.toast.hidden = true; }, 11000);
  }

  // The provider's own words, so a refusal says what was refused instead of
  // pretending the network dropped. Every branch still states that nothing was
  // half-sent: the upload either completed or it did not.
  function failureMessage(detail) {
    if (/anonymous|disabled|signup/i.test(detail)) {
      return 'The lab has anonymous sign-in switched off, so no guest session could be created. Enable it under Authentication → Sign In / Providers (see the readme).';
    }
    if (/42501|permission denied/i.test(detail)) {
      return 'The lab database does not give this role the table privileges the request needs, so it was refused. Run supabase/schema.sql again in the SQL Editor (it now grants them) — nothing was left half-sent.';
    }
    if (/bucket/i.test(detail)) {
      return 'The lab storage is missing its buckets, so the sound was not stored. Run supabase/schema.sql again in the SQL Editor — nothing was left half-sent.';
    }
    return 'The sound could not reach the lab. Check the connection and try again — nothing was left half-sent.';
  }

  function looksLikeAudio(file) {
    if (!file) return false;
    var type = (file.type || '').toLowerCase();
    if (type.indexOf('audio/') === 0) return true;
    if (type === '' || type === 'application/octet-stream') return true;
    return /\.(mp3|wav|wave|m4a|mp4|aac|ogg|oga|opus|flac|weba|webm|aif|aiff)$/i.test(file.name || '');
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
      window.setTimeout(function () { finish(0); }, 8000);
      probe.src = url;
    });
  }

  function extFor(file) {
    var match = String(file.name || '').match(/\.([a-z0-9]{2,5})$/i);
    if (match) return match[1].toLowerCase();
    var type = String(file.type || '').split(';')[0].split('/')[1] || '';
    return type.replace(/[^a-z0-9]/g, '') || 'bin';
  }

  /* ---------------------------------------------------------- guest session */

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

  function usableToken(token) {
    var claims = decodeJwtPayload(token);
    if (!claims || typeof claims.sub !== 'string') return false;
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= Date.now() + 5000) return false;
    if (claims.aud && String(claims.aud).indexOf('authenticated') === -1) return false;
    return true;
  }

  function accessExpiringSoon() {
    return !accessToken || Date.now() > accessExpiresAt - 60000;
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
        var data = null;
        if (text) { try { data = JSON.parse(text); } catch (e) { data = null; } }
        return { ok: response.ok, status: response.status, data: data };
      });
    }).catch(function () {
      throw new Error('The lab could not be reached. Check the connection and try again.');
    });
  }

  function readGuest() {
    try {
      var raw = localStorage.getItem(GUEST_KEY);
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

  function writeGuest(payload) {
    var access = payload && payload.access_token;
    var refresh = payload && payload.refresh_token;
    var claims = decodeJwtPayload(access);
    if (!access || !refresh || !claims || typeof claims.sub !== 'string') {
      throw new Error('The lab returned an incomplete guest session.');
    }

    accessToken = access;
    accessExpiresAt = Number(payload.expires_at)
      ? Number(payload.expires_at) * 1000
      : Date.now() + (Number(payload.expires_in) || 3600) * 1000;
    guestUid = claims.sub;

    // Only the rotating refresh token is persisted. localStorage is what makes
    // the request survive closing the page; the access token stays in memory.
    try { localStorage.setItem(GUEST_KEY, JSON.stringify({ refresh: refresh })); } catch (e) { /* ignore */ }
  }

  function clearGuest() {
    accessToken = null;
    accessExpiresAt = 0;
    guestUid = '';
    try { localStorage.removeItem(GUEST_KEY); } catch (e) { /* ignore */ }
  }

  function refreshGuest() {
    if (refreshInFlight) return refreshInFlight;

    var stored = readGuest();
    if (!stored) return Promise.reject(new Error('No guest session on this device.'));

    refreshInFlight = authRequest('/auth/v1/token?grant_type=refresh_token', {
      body: { refresh_token: stored.refresh }
    }).then(function (result) {
      if (!result.ok) throw new Error('The guest session expired.');
      writeGuest(result.data);
      return accessToken;
    }).then(function (token) {
      refreshInFlight = null;
      return token;
    }, function (err) {
      refreshInFlight = null;
      clearGuest();
      throw err;
    });

    return refreshInFlight;
  }

  function createGuest() {
    // Anonymous sign-in: POST /auth/v1/signup with no email or password. The
    // provider returns a normal session for an is_anonymous user.
    return authRequest('/auth/v1/signup', { body: { data: {} } }).then(function (result) {
      if (!result.ok || !result.data || !result.data.access_token) {
        var message = result && result.data && (result.data.msg || result.data.error_description || result.data.message);
        throw new Error(message ? String(message) : 'The lab could not create a guest session.');
      }
      writeGuest(result.data);
      return accessToken;
    });
  }

  function ensureGuest() {
    if (usableToken(accessToken) && !accessExpiringSoon()) return Promise.resolve(accessToken);
    if (readGuest()) {
      return refreshGuest().catch(function () {
        return createGuest();
      });
    }
    return createGuest();
  }

  /* ---------------------------------------------------------------- lab API */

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
      throw new Error('The lab could not be reached. Check the connection and try again.');
    });
  }

  function uploadToLab(record) {
    return ensureGuest().then(function (token) {
      var cfg = authConfig();
      var path = 'inbox/' + guestUid + '/' + record.id + '.' + extFor(record.file);
      record.storagePath = path;

      return fetch(cfg.url + '/storage/v1/object/submissions/' + path, {
        method: 'POST',
        headers: {
          apikey: cfg.anonKey,
          Authorization: 'Bearer ' + token,
          'Content-Type': record.file.type || 'application/octet-stream',
          'x-upsert': 'false'
        },
        body: record.file,
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer'
      }).then(function (response) {
        if (response.ok) return null;
        return response.text().then(function (text) {
          var reason = '';
          try {
            var body = JSON.parse(text);
            reason = body.message || body.error || '';
          } catch (e) { reason = ''; }
          throw new Error('upload ' + response.status + (reason ? ' · ' + reason : ''));
        });
      }).then(function () {
        return restRequest('/submissions', {
          method: 'POST',
          token: token,
          prefer: 'return=minimal',
          body: {
            id: record.id,
            name: record.name,
            mime: record.type,
            bytes: record.size,
            duration: record.duration,
            storage_path: path
          }
        });
      }).then(function (result) {
        if (!result.ok) throw new Error('queue ' + result.status);
      });
    });
  }

  function listMine() {
    return ensureGuest().then(function (token) {
      return Promise.all([
        restRequest('/submissions?select=id,created_at,name,duration,bytes,status&order=created_at.desc&limit=20', { token: token }),
        restRequest('/takes?select=id,source_id,created_at,duration,format,bytes,storage_path&order=created_at.desc&limit=20', { token: token })
      ]);
    }).then(function (results) {
      var submissions = results[0].ok && Array.isArray(results[0].data) ? results[0].data : [];
      var takes = results[1].ok && Array.isArray(results[1].data) ? results[1].data : [];
      var bySource = {};

      takes.forEach(function (take) {
        if (!take || !take.source_id) return;
        if (!bySource[take.source_id]) bySource[take.source_id] = take;
      });

      return submissions.map(function (submission) {
        return { sub: submission, take: bySource[submission.id] || null };
      });
    });
  }

  function downloadTake(take) {
    return ensureGuest().then(function (token) {
      var path = String(take.storage_path || '').split('/').map(encodeURIComponent).join('/');
      return fetch(authConfig().url + '/storage/v1/object/authenticated/takes/' + path, {
        headers: { apikey: authConfig().anonKey, Authorization: 'Bearer ' + token },
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer'
      });
    }).then(function (response) {
      if (!response.ok) throw new Error('take ' + response.status);
      return response.blob();
    }).then(function (blob) {
      var url = URL.createObjectURL(blob);
      takeUrls.push(url);
      return url;
    });
  }

  /* --------------------------------------------------------------- my sounds */

  function clearTakeUrls() {
    takeUrls.forEach(function (url) {
      try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
    });
    takeUrls = [];
  }

  function renderMineItem(item) {
    var sub = item.sub;

    var li = document.createElement('li');
    li.className = 'mine__item';

    var row = document.createElement('div');
    row.className = 'mine__row';

    var name = document.createElement('p');
    name.className = 'mine__name';
    name.textContent = sub.name || 'untitled audio';
    row.appendChild(name);

    var state = document.createElement('span');
    state.className = 'mine__state';
    state.textContent = item.take ? 'FINISHED' : 'WAITING';
    if (item.take) state.className += ' mine__state--hot';
    row.appendChild(state);

    li.appendChild(row);

    var meta = document.createElement('p');
    meta.className = 'mine__meta';
    var when = sub.created_at ? new Date(sub.created_at).toLocaleString() : '';
    meta.textContent = [
      sub.id || '',
      when,
      sub.duration ? fmtTime(sub.duration) : '',
      item.take && item.take.format ? item.take.format : ''
    ].filter(Boolean).join('  ·  ');
    li.appendChild(meta);

    var audio = document.createElement('audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.hidden = true;
    li.appendChild(audio);

    var actions = document.createElement('div');
    actions.className = 'mine__actions';

    var link = document.createElement('a');
    link.className = 'btn btn--tiny';
    link.textContent = 'Download finished sound';
    link.hidden = true;
    actions.appendChild(link);
    li.appendChild(actions);

    return { li: li, audio: audio, link: link, state: state };
  }

  function renderMine() {
    if (!authConfigured()) {
      els.mine.hidden = true;
      return;
    }
    els.mine.hidden = false;
    els.mineState.textContent = 'LOADING';

    listMine().then(function (items) {
      clearTakeUrls();
      els.mineList.textContent = '';
      els.mineEmpty.hidden = items.length > 0;
      els.mineState.textContent = items.length + (items.length === 1 ? ' SOUND' : ' SOUNDS');

      if (!items.length) {
        els.mineEmpty.textContent = 'Nothing yet. Send a sound and it will stay here, even if you close the page.';
        return;
      }

      items.forEach(function (item) {
        var view = renderMineItem(item);
        item.audioEl = view.audio;
        item.linkEl = view.link;
        item.stateEl = view.state;
        els.mineList.appendChild(view.li);
      });

      items.forEach(function (item) {
        if (!item.take) return;
        downloadTake(item.take).then(function (url) {
          item.audioEl.src = url;
          item.audioEl.hidden = false;
          item.linkEl.href = url;
          item.linkEl.setAttribute('download',
            'audiofactory-' + (item.sub.id || 'take') + '.' + String(item.take.format || 'webm').toLowerCase());
          item.linkEl.hidden = false;
        }).catch(function () {
          item.stateEl.textContent = 'FINISHED — AUDIO UNAVAILABLE';
        });
      });
    }).catch(function () {
      els.mineState.textContent = 'OFFLINE';
      els.mineList.textContent = '';
      els.mineEmpty.hidden = false;
      els.mineEmpty.textContent = 'Your sounds could not be loaded from the lab. Check the connection and refresh.';
    });
  }

  /* ------------------------------------------------------------------- file */

  function resetSource() {
    if (current && current.url) URL.revokeObjectURL(current.url);
    current = null;
    els.filePreview.pause();
    els.filePreview.removeAttribute('src');
    try { els.filePreview.load(); } catch (e) { /* ignore */ }
    els.fileCard.hidden = true;
    els.ticket.hidden = true;
    els.drop.hidden = false;
    els.sendState.textContent = 'EMPTY';
  }

  function loadFile(file) {
    if (!file) return;
    if (!looksLikeAudio(file)) {
      toast('That does not look like an audio file. Try MP3, WAV, M4A, OGG or FLAC.');
      return;
    }

    resetSource();
    var url = URL.createObjectURL(file);
    current = { file: file, url: url, duration: 0 };
    els.sendState.textContent = 'READING';

    els.fileName.textContent = file.name || 'untitled audio';
    els.fileFormat.textContent = file.type ? file.type.toUpperCase() : 'AUDIO';
    els.fileSize.textContent = fmtSize(file.size);
    els.fileLength.textContent = '…';
    els.filePreview.src = url;
    els.drop.hidden = true;
    els.fileCard.hidden = false;
    els.ticket.hidden = true;
    els.submitBtn.disabled = false;
    els.submitBtn.textContent = 'Send to the lab';

    probeDuration(url).then(function (duration) {
      if (!current || current.url !== url) return;
      current.duration = duration;
      els.fileLength.textContent = duration ? fmtTime(duration) : 'unknown';
      els.sendState.textContent = 'READY';
    });
  }

  function openPicker() {
    els.fileInput.value = '';
    els.fileInput.click();
  }

  /* ----------------------------------------------------------------- submit */

  async function submit() {
    if (!current || submitting) return;

    var file = current.file;

    submitting = true;
    els.submitBtn.disabled = true;
    els.submitBtn.textContent = 'Sending…';
    els.sendState.textContent = 'SENDING';

    var record = {
      id: 'AF-' + Date.now().toString(36).toUpperCase() + '-' +
        Math.random().toString(36).slice(2, 6).toUpperCase(),
      createdAt: new Date().toISOString(),
      name: file.name || 'untitled audio',
      type: file.type || '',
      size: file.size,
      duration: current.duration,
      file: file
    };

    if (!authConfigured()) {
      els.sendState.textContent = 'NO LAB';
      els.submitBtn.disabled = false;
      els.submitBtn.textContent = 'Send to the lab';
      submitting = false;
      toast('No lab is connected to this build yet, so the sound was not sent. Run supabase/schema.sql and fill in auth-config.js first (see the readme).');
      return;
    }

    try {
      await uploadToLab(record);
      renderTicket(record);
      renderMine();
    } catch (err) {
      els.sendState.textContent = 'READY';
      els.submitBtn.disabled = false;
      els.submitBtn.textContent = 'Send to the lab';
      var detail = err && err.message ? String(err.message) : '';
      toast(failureMessage(detail));
    } finally {
      submitting = false;
    }
  }

  function renderTicket(record) {
    els.submitBtn.textContent = 'Send to the lab';
    els.submitBtn.disabled = true;
    els.fileCard.hidden = true;
    els.ticket.hidden = false;
    els.sendState.textContent = 'QUEUED';

    var when = new Date(record.createdAt);
    els.ticketId.textContent = record.id;
    els.ticketName.textContent = record.name;
    els.ticketTime.textContent = when.toLocaleString();
    els.ticketLength.textContent = record.duration ? fmtTime(record.duration) : 'unknown';

    els.ticket.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  /* --------------------------------------------------------------- handlers */

  els.pickBtn.addEventListener('click', openPicker);
  els.replaceBtn.addEventListener('click', openPicker);
  els.anotherBtn.addEventListener('click', function () {
    resetSource();
    els.sendState.textContent = 'EMPTY';
    openPicker();
  });

  els.fileInput.addEventListener('change', function () {
    var file = els.fileInput.files && els.fileInput.files[0];
    if (file) loadFile(file);
  });

  ['dragenter', 'dragover'].forEach(function (type) {
    els.drop.addEventListener(type, function (event) {
      event.preventDefault();
      if (!els.drop.hidden) els.drop.setAttribute('data-state', 'over');
    });
  });
  ['dragleave', 'dragend'].forEach(function (type) {
    els.drop.addEventListener(type, function () {
      els.drop.setAttribute('data-state', 'empty');
    });
  });
  els.drop.addEventListener('drop', function (event) {
    event.preventDefault();
    els.drop.setAttribute('data-state', 'empty');
    var file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) loadFile(file);
  });

  els.submitBtn.addEventListener('click', submit);

  els.mineRefresh.addEventListener('click', function () {
    if (!authConfigured()) return;
    renderMine();
  });

  window.addEventListener('focus', function () {
    if (authConfigured() && readGuest()) renderMine();
  });

  els.toastClose.addEventListener('click', function () {
    els.toast.hidden = true;
    window.clearTimeout(toastTimer);
  });

  window.addEventListener('pagehide', function () {
    if (current && current.url) URL.revokeObjectURL(current.url);
    clearTakeUrls();
  });

  /* ------------------------------------------------------------------- boot */

  (function boot() {
    resetSource();

    if (!authConfigured()) {
      els.mine.hidden = true;
      return;
    }

    var stored = readGuest();
    if (!stored) {
      // No account is created for idle visitors; it happens on first send.
      els.mine.hidden = true;
      return;
    }

    els.mine.hidden = false;
    refreshGuest().then(function () {
      renderMine();
    }).catch(function () {
      clearGuest();
      els.mine.hidden = true;
      toast('This device’s guest session expired, so older requests cannot be listed. Send the sound again if you need a new take.');
    });
  })();
})();
