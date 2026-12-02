# AUDIO FACTORY

**that makes your sounds feel high**

Two sides of one physical audio lab.

- **Listeners** open `index.html`, upload a sound, and get a request ID. They never
  play or record anything themselves.
- **The lab** opens `mod.html`, loads the submitted sound, plays it out loud
  through the device's speaker, and records the room with the device's
  microphone. The take is the finished sound: a real acoustic recording of a
  speaker, not a filter.

`example.mp3` in the root is the example of a finished sound: the main page plays
it as "what you get back", and the lab records it during testing.

```
index.html   send page — upload, ticket, finished-sound example
style.css    send page styles
script.js    upload into the private inbox, metadata, ticket
mod.html     lab console — queue, recorder, take
mod.css      lab styles
mod.js       session, server-side queue, physical recorder, take log
auth-config.js  public auth settings — project URL + anon key only
supabase/schema.sql  moderator allowlist, RLS on submissions/takes, private buckets
example.mp3  example of a finished sound (also the test source)
```

---

## The workflow

```
listener                          lab (you)
────────                          ──────────
upload a sound                    open mod.html, log in
      │                                 │
      ▼                                 ▼
request stored locally  ────────▶  queue: load the sound
                                        │
                                        ▼
                                  speaker plays it out loud
                                  microphone records the room
                                        │
                                        ▼
                                  finished sound → download
                                        │
                                        ▼
                                  send it back to the listener
```

On the send page the visitor only chooses a file and confirms. There is no
recorder, no microphone prompt and no audio processing in their browser.

---

## Run it locally

The microphone requires a secure context, so serve the folder over HTTP:

```bash
python3 -m http.server 8000 --bind 127.0.0.1
# open http://127.0.0.1:8000/
```

No build step, no dependencies, no package manager.

---

## Deploy to GitHub Pages

1. Push this folder to a repository.
2. **Settings → Pages**.
3. **Source:** *Deploy from a branch*.
4. **Branch:** `main`, folder `/ (root)`. Save.
5. The site appears at `https://<user>.github.io/<repo>/`; the lab is at
   `https://<user>.github.io/<repo>/mod.html`.

Every path is relative, so a project subpath works. No `.nojekyll` needed.

---

## How the lab records

The recorder in `mod.js` is the whole product:

1. **Queue** — the lab page reads `public.submissions` over your project's REST
   API with your session token, or takes a file from disk.
2. **Decode** — `file.arrayBuffer()` → `AudioContext.decodeAudioData()` →
   `AudioBuffer`.
3. **Arm the microphone** — only after pressing *start recording*:
   `getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false,
   autoGainControl: false } })`. Echo cancellation is off deliberately: it would
   subtract the speaker sound the lab is trying to capture.
4. **Record the microphone** — `new MediaRecorder(micStream)`. The mic stream is
   the recorder's only input.
5. **Play through the speaker** — `AudioBufferSourceNode → AudioContext.destination`,
   i.e. the real speaker. That node is never connected to the recorder, a stream
   destination or an effect.
6. **Synchronise** — the recorder starts first, playback is scheduled 120 ms later
   on the audio clock, so the take opens with a little room tone.
7. **Stop** — automatically when the buffer ends, or immediately on *stop*.
8. **Finalise** — chunks become a `Blob` typed by `MediaRecorder.mimeType`; the
   download extension follows that type (`.webm`, `.m4a`, `.ogg`), never assumed.
9. **Clean up** — every mic track is stopped, the analyser graph disconnected, the
   `AudioContext` closed. Logging out is refused while a take is running.

The level meter is an `AnalyserNode` on the microphone behind a zero-gain sink, so
it can measure the input without any chance of feedback.

---

## Where submissions actually live

The listener's sound goes into your Supabase project, not into this repository:

- `index.html` first creates (or restores) a silent guest session, uploads to
  the **private `submissions` bucket** as `inbox/<guest-uid>/<ticket>.<ext>`, then
  inserts the matching row in `public.submissions`. The guest cannot read the
  inbox audio back.
- `mod.html` lists that queue and downloads the audio through
  `/storage/v1/object/authenticated/…` with your session token.
- A listener can read only its own submission rows and the **published take**
  made from them, including that take's audio
  (`public.listener_may_read_take`). Another guest gets nothing.
- A recorded take is a **draft in the room**: it is written unpublished, so the
  listener still sees `WAITING`. The moderator listens to it and presses **Send
  it back to the listener** (or **Send back** in the take log); that one
  `update` publishes the row, the request leaves the queue, and only then can
  the guest play and download it. Record another take instead and nothing is
  sent.
- Every rule lives in `supabase/schema.sql`: a guest may insert a queued row and
  upload only into its own inbox folder; a signed-in non-moderator is not a
  moderator and gets an empty queue; a moderator gets the queue, and only the
  moderator who made a take can read or delete it.
- Editing any of this in the browser changes nothing, because Postgres answers
  every request after row-level security.

With no project configured the send page says so and sends nothing — it never
pretends a local file was delivered.

`example.mp3` is still the finished-sound example on the main page and the test
source for the recorder.

---

## Authentication — how it works and how to get in

The console uses **Supabase Auth** (GoTrue) through its public REST API. No SDK,
no backend of your own, and no password or secret in the site.

1. You enter your moderator **email + password** on `/mod`.
2. The page POSTs them to `https://<project>.supabase.co/auth/v1/token`.
3. Supabase checks the password against its own user store and returns a signed
   access token, a refresh token and an expiry. A wrong password is rejected by
   the server, not by JavaScript.
4. The page calls `/auth/v1/user` to confirm the token, then asks Postgres
   `public.is_moderator()` whether this account is on the allowlist. The list
   lives in a table, not in the published site.
5. The access token stays in memory; only the rotating refresh token is written
   to this tab's `sessionStorage`. A reload exchanges it for a fresh access
   token, 20 idle minutes or logout clears it, and the token is revoked at the
   provider.
6. Only then do the queue, recorder and take log appear.

### Getting in — one-time setup

1. Create a free project at [supabase.com](https://supabase.com).
2. **SQL Editor → New query**: paste `supabase/schema.sql`, replace the
   placeholder moderator email with yours, and run it. It creates the moderator
   allowlist, the queue, the take log and the private `submissions` / `takes`
   buckets, all with row-level security — and it grants the API's
   `authenticated` role the table privileges those policies are checked against,
   which a new project does not always add on its own. **If sending answers
   `permission denied for table submissions`, run the same file again.** Run it
   again for this build too: a take now starts unpublished, and the moderator's
   **Send it back** needs the `update` policy the same file adds.
3. **Authentication → Users → Add user**: that same email, with the password you
   want to log in with, and the email confirmed (there is no mail flow here).
4. **Authentication → Providers → Email**: switch **off** “Allow new users to
   sign up”. This keeps strangers from creating an email account at all.
5. **Authentication → Sign In / Providers → Anonymous sign-ins**: switch it
   **on**. This is what lets the send page issue a silent guest account per
   listener; until it is on, sending stops with a clear message.
6. **Project Settings → API**: copy the **Project URL** and the **anon public** key.

7. Fill in `auth-config.js` (two public values only):

   ```js
   window.AUDIO_FACTORY_AUTH = {
     url: 'https://YOUR-PROJECT.supabase.co',
     anonKey: 'YOUR-ANON-PUBLIC-KEY'
   };
   ```

8. Commit, deploy, open `/mod`, and sign in with the credentials from step 3.

If `auth-config.js` is still empty the page shows these same setup steps instead of
a login form — it never pretends to be configured.

### Listeners are guests (no sign-up, no lost requests)

- The first time a sound is sent, `script.js` calls `POST /auth/v1/signup` with
  no email or password. Supabase creates an anonymous user and returns a normal
  session; the visitor sees nothing.
- Only the rotating refresh token is kept, in `localStorage`
  (`audiofactory.guest.v1`). Closing the tab, closing the browser and coming
  back exchanges it for a fresh access token; the access token stays in memory.
- `submissions.listener` records the guest, so **Your sounds** on the send page
  lists that guest's requests: `WAITING` until the lab sends a take back, then
  `FINISHED` with playback and a download of the take.
- RLS means the guest sees only its own rows and its own take file. A second
  guest gets an empty list and a 403 on the object, even with the storage path.
- Limits, by design: clearing site data, a different browser, a private window or
  an expired refresh token starts a new guest, and the old requests cannot be
  recovered — there is no email or password to prove ownership. Anonymous users
  are real Supabase users and accumulate; prune them from Authentication → Users
  or with a periodic SQL job if that matters.

### What this does and does not protect

- **Real:** the password is verified by a server, credentials are not in the site,
  the session is a short-lived signed token renewed from a rotating refresh
  token, and Postgres decides everything else — who is a moderator, which row is
  readable, whose take is whose. A visitor without a session cannot read a
  submission even with the code in hand, a non-moderator cannot read the queue,
  a guest cannot read another guest's sound or take, and a second moderator
  cannot read your takes.
- **Not real:** the page cannot hide its own markup, and it does not try. Anyone
  can read the console file; with no session it is an empty shell. Never put a
  secret in this repository — the anon key is public by design, and every check
  that matters is a policy in `supabase/schema.sql`.
- The anon key is public by design. **Never** put a `service_role` key in this
  repository; it bypasses every row-level security policy.
- Free Supabase projects pause when idle; sign-in fails until the project is
  resumed.
- Rate limits apply to repeated failed logins; the page surfaces them.

---

## Security model in one paragraph

GitHub Pages serves every file to everyone, so this build assumes the page is
public. Nothing in it is worth stealing: the console is an empty shell until a
server-verified moderator session exists, and then it only shows what
`supabase/schema.sql` lets that account see. The moderator allowlist, the queue,
the uploaded audio and the take log all live in Postgres and Storage under
row-level security — not in `auth-config.js`, not in IndexedDB. The only
credentials in browser storage are two rotating refresh tokens: the moderator's
in `sessionStorage` and the listener's guest token in `localStorage`, and each
can only ask for what RLS allows. Edit the page, edit `auth-config.js`, even
copy the whole repository: without a session (or from the wrong guest or a
non-moderator account) every request comes back empty or refused.

## How `/mod` is delivered and hardened

GitHub Pages serves `mod.html` as a plain public file from a CDN: there is no
route protection and no way to say "only moderators may download this page".
What this build does about that:

- A strict `Content-Security-Policy` meta tag on both pages limits scripts,
  styles and network calls to this origin plus Supabase (`https://*.supabase.co`),
  and disables forms, base URLs and framing tricks, so an injected script cannot
  quietly send the token somewhere else.
- `Cache-Control: no-store`, `Referrer-Policy: no-referrer` and
  `Robots: noindex, nofollow, noarchive` keep the console out of caches,
  referrers and search results.
- Any query string or fragment is stripped from the address bar on load, so a
  stray `?access_token=…` can never be recorded in history or a referrer.
- The page refuses to run inside someone else's frame (frame-busting), because
  Pages cannot send `X-Frame-Options` or a `frame-ancestors` header.
- **The public file is the design, not a gap.** Since Pages cannot restrict a
  download, the console is built as a shell: with no session it reads nothing,
  and a non-moderator session reads nothing. All authority is in Postgres.
- If you want the page itself to be unreadable too, serve it from something
  that authenticates before serving it (a host with access rules, or a small
  function that checks the token first). GitHub Pages alone cannot do that.

---

## Example file

`example.mp3` (16.35 s) is used three ways: the finished-sound example on the main
page, the default test source in the lab, and the file the automated harness
submits and re-records. It is a normal MP3, not a pre-processed demo.

---

## Privacy

- The send page never asks for a microphone and never asks for an email or
  password. It creates a silent guest, uploads one file into the private inbox,
  and can read only that guest's own requests and the finished take made from
  them — never the inbox audio, never anyone else's rows.
- Only a signed-in moderator can read the inbox. The bucket is private and the
  database enforces it on every request.
- The guest's rotating refresh token is kept in `localStorage` so the request
  survives closing the page. It is scoped by RLS to that guest's own rows;
  clearing site data ends the session and with it access to the old requests.
- The lab asks for the microphone only after *start recording*, keeps the red live
  indicator on while it is open, and releases the tracks when the take ends.
- Takes are written to a private bucket under your own account id; another
  moderator cannot read or delete them.
- Microphone permission can be revoked at any time in browser settings; denial is
  handled with a message and the loaded sound is kept so you can retry.
- The short-lived access token is held in memory only. Only the rotating refresh
  token is kept in that tab's `sessionStorage`; it is cleared on logout and
  revoked at the auth provider, and a reload mints a new pair.

---

## Browser support

| Browser | Playback | Recording |
| --- | --- | --- |
| Chrome / Edge (desktop, Android) | yes | WebM / Opus |
| Safari 14.1+ (macOS, iOS) | yes | MP4 / AAC (`.m4a`) |
| Firefox | yes | Ogg / Opus |

If no MediaRecorder container is supported the lab says so and records nothing.

### Physical limits (not bugs)

- Phone speakers are quiet and bass-light; that is what the microphone hears.
- On iOS, playback can route to the earpiece while the mic is active. If the take
  is unexpectedly quiet, unplug headphones and raise the volume.
- The silent switch can mute playback while the mic still captures room tone.
- Container encoding is the only processing applied.

---

## What was verified

**Security and listener suite — 28/28** (headless Chrome against a local mock
that implements the same GoTrue, PostgREST and Storage endpoints, including the
row-level rules from `supabase/schema.sql`):

- both shipped pages carry a strict CSP with no loopback allowance;
- unconfigured build shows setup steps instead of a login form;
- configured build shows an email + password gate;
- wrong password rejected by the server, no session written;
- sign-in stores exactly one key, `refresh`, with no access token (no `eyJ…` JWT)
  anywhere in `sessionStorage` or `localStorage`;
- reload exchanges the refresh token for a new access token (the stored refresh
  token rotates) without asking again;
- the send page silently creates an anonymous guest on first send: the row and
  object are owned by `u-guest-…` under `inbox/<guest>/`, and only a rotating
  refresh token lands in `localStorage` (no JWT in storage);
- navigating away, closing the page and reopening it restores the guest, refreshes
  its token and lists the request as `WAITING`;
- the queue on `/mod` is that server row, loaded over HTTP from the private
  bucket;
- the physical take still works behind the gate: about 258 KB, 16.4 s, and it is
  written to `takes/<uid>/` plus one `takes` row owned by the account;
- an unsent take stays hidden from the listener: `WAITING`, zero download links;
- pressing **Send back** in the take log publishes the row on the server, and
  only then does the guest who sent that sound see `FINISHED` with a playable
  258 KB take and a working download (`audiofactory-AF-….webm`);
- logout clears the refresh token; a reload stays locked;
- a valid account outside the server allowlist is refused;
- a forged or revoked refresh token is rejected, cleared and the page locks;
- `?access_token=…` pasted into the URL is stripped on load;
- **direct API checks, bypassing the page entirely:** with no session the REST
  API returns an empty queue and the bucket refuses the audio (403); a
  non-moderator gets an empty queue and is refused when writing a take (403); a
  moderator reads the row and the 353,914-byte upload; a second guest gets zero
  submissions, zero takes and a 403 on the take file;
- 390 px: login gate and setup panel fit with no overflow;
- no uncaught JS errors and no CSP violations;
- every moderator/non-moderator session was revoked at the provider (zero left
  alive); the listener's guest session stays alive, as intended.

The test pages add only the mock's loopback origin to `connect-src`; the shipped
files keep the strict policy, which is why the first check inspects them directly.

**Not verified here:**

- **`supabase/schema.sql` was not executed against a real Postgres by this
  build.** The mock mirrors its rules, so the policies are the design and are
  covered by the direct API checks, but the SQL itself has not run here. Run it
  once in the SQL editor and check that a non-moderator account sees an empty
  queue. The live project was probed directly since: anonymous guest creation
  worked and both buckets existed, and the one refusal was the missing table
  `GRANT` that the file now adds.
- The moderator half of a live Supabase project (server-verified email +
  password, a real take upload). The listener half was exercised against the live
  project: a fresh guest sent a file, the row landed, and a reload listed it
  again. That run also caught a real bug — a current project's refresh token is
  a dozen characters, not a JWT, and an old length check discarded it on every
  return visit, so a listener's sound disappeared. It is fixed, and the local
  run against the real provider now restores the request after a reload.
- A true browser restart: the harness navigated away and back in the same profile,
  which exercises the `localStorage` restore path but not a full process restart.
- Real acoustics on a physical phone or tablet; Safari/MP4 and Firefox/Ogg
  recording.
- Push notification when a take is ready: the listener sees it on return, on
  focus or with **Refresh**.
- The design beyond layout measurements — this page was not visually reviewed.

---

AUDIO FACTORY — that makes your sounds feel high.
