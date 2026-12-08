/*
 * AliasPal auto sign-in / sign-up.
 *
 * One press on @ runs: fill -> (CAPTCHA check) -> submit -> read the outcome ->
 * next screen / done / fix-and-retry. Retries are bounded and each one changes
 * something that can actually help:
 *
 *   email refused        -> next temp provider, or a fresh alias
 *   username taken       -> new generated username
 *   password rejected    -> regenerate under a stricter policy parsed from the message
 *   transient error      -> wait, resubmit the same data
 *   value not registered -> refill by replaying keystrokes
 *
 * It deliberately does NOT retry (it stops and says why) on: CAPTCHA, rate limit or
 * lockout, or a saved login the site says is wrong. Retrying those would
 * only lock an account or hammer a site. Generated passwords are saved to the vault
 * BEFORE the form is submitted, so an account can never be created with a password
 * nobody has.
 */
(function (root) {
  'use strict';

  const AP = root.AliasPal;
  const F = root.AliasPalForms;
  const sleep = F.sleep;

  const MAX_SCREENS = 10; // form screens per run (email -> code -> username+password ...)
  const OBSERVE_MS = 10000;
  const OTP_WAIT_MS = 120000;
  const HANDOFF_MS = 5 * 60 * 1000;
  const BACKOFF = [2000, 5000, 9000];

  const short = (s, n) => (String(s).length > n ? String(s).slice(0, n - 1) + '…' : String(s));

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(r || { ok: false, error: 'No response from AliasPal.' });
        });
      } catch (e) {
        resolve({ ok: false, error: (e && e.message) || 'AliasPal is unavailable.' });
      }
    });
  }

  let current = null;
  const isRunning = () => Boolean(current);
  // Typing by the user stops a run, except while we are waiting for them to enter a code.
  const canInterrupt = () => Boolean(current && !current.handoff);
  function cancel() {
    if (current) current.cancelled = true;
  }

  const sig = (c) => [c.email ? 1 : 0, c.username ? 1 : 0, c.passwords.length, c.otp || c.otpSplit.length ? 1 : 0].join('');

  /* ---------- reading the page after a submit ---------- */

  async function observe(job, ctx, before, timeoutMs, afterFailure) {
    const t0 = Date.now();
    const start = new Set(ctx.inputs);
    const vanished = new Set(); // a stale message that disappears and comes back is a fresh, repeated refusal
    while (Date.now() - t0 < timeoutMs) {
      await sleep(250);
      if (job.cancelled) return { type: 'cancelled' };

      const snap = F.errorSnapshot(ctx.scope);
      const again = [];
      for (const t of before.texts.keys()) {
        if (!snap.texts.has(t)) vanished.add(t);
        else if (vanished.has(t)) again.push(t);
      }
      if (again.length) {
        await sleep(150);
        return { type: 'error', text: again.join('. '), invalid: [] };
      }
      const err = F.newErrors(ctx.scope, before);
      if (err.texts.length || err.invalid.length) {
        await sleep(150); // let sibling messages render too
        const e2 = F.newErrors(ctx.scope, before);
        return { type: 'error', text: e2.texts.join('. '), invalid: e2.invalid };
      }
      if (F.captchaPresent(ctx.scope)) return { type: 'captcha' };

      const alive = ctx.inputs.some((i) => i.isConnected && F.isVisible(i));
      if (!alive) {
        const next = F.locateAuth(null);
        if (!next) return { type: 'gone' };
        if (sig(next) !== sig(ctx)) return { type: 'step', ctx: next };
        continue; // same form re-rendered: keep waiting rather than submitting twice
      }
      const next = F.analyzeScope(ctx.scope);
      const fresh = next.inputs.filter((i) => !start.has(i) && F.roleOf(i, next.inputs));
      if (fresh.length) return { type: 'step', ctx: next };
    }
    // The form is still here and the same refusal is still on screen: the page never cleared it, so treat it as repeated.
    const left = F.errorSnapshot(ctx.scope);
    const same = [...before.texts].filter(([t, i]) => left.texts.has(t) && i.red !== false).map(([t]) => t);
    if (afterFailure && same.length && ctx.inputs.some((i) => i.isConnected && F.isVisible(i))) return { type: 'error', text: same.join('. '), invalid: [] };
    return { type: 'timeout' };
  }

  /* ---------- filling a screen ---------- */

  function loginIdentifier(field, entry) {
    const kind = F.fieldKind(field);
    if (kind === 'email') return entry.email || entry.username;
    return /e-?mail/.test(F.labelText(field)) ? entry.email || entry.username : entry.username || entry.email;
  }

  async function put(field, value, typing) {
    let ok = await F.fillValue(field, value, typing);
    if (!ok && !typing) ok = await F.fillValue(field, value, true); // page ignored the bare value change
    return ok;
  }

  async function waitForCode(job, box, ms) {
    const seen = new Set();
    const t0 = Date.now();
    while (Date.now() - t0 < ms && !job.cancelled) {
      const r = await send({ type: 'temp-messages', address: box.address });
      if (r.ok) {
        for (const m of r.messages) {
          if (seen.has(m.id)) continue;
          seen.add(m.id);
          const full = await send({ type: 'temp-read', address: box.address, id: m.id });
          if (full.ok && full.codes && full.codes.length) return full.codes[0];
        }
      }
      await sleep(Math.max(2500, (r && r.pollMs) || 4000));
    }
    return null;
  }

  // -> { anchor, any, handoff }
  async function fillScreen(job, ctx, st, typing, ui) {
    let anchor = null;
    let any = false;
    const d = st.data;
    const L = st.kind === 'login';

    if (ctx.otp || ctx.otpSplit.length) {
      if (!st.tempBox) return { anchor: null, any: false, handoff: true };
      ui.say('Waiting for the verification email…', { ms: 6000 });
      const code = await waitForCode(job, st.tempBox, OTP_WAIT_MS);
      if (job.cancelled) return { anchor: null, any: false };
      if (!code) return { anchor: null, any: false, noCode: true };
      if (ctx.otpSplit.length) {
        const digits = code.split('');
        for (let i = 0; i < ctx.otpSplit.length && i < digits.length; i++) await F.fillValue(ctx.otpSplit[i], digits[i], true);
        anchor = ctx.otpSplit[ctx.otpSplit.length - 1];
      } else {
        await put(ctx.otp, code, typing);
        anchor = ctx.otp;
      }
      return { anchor, any: true };
    }

    if (ctx.email) {
      const v = L ? loginIdentifier(ctx.email, st.entry) : d.email;
      if (v) {
        await put(ctx.email, v, typing);
        anchor = ctx.email;
        any = true;
      }
    }
    if (ctx.username) {
      const v = L ? loginIdentifier(ctx.username, st.entry) : d.username;
      if (v) {
        await put(ctx.username, v, typing);
        anchor = ctx.username;
        any = true;
      }
    }
    if (ctx.passwords.length) {
      const pw = L ? st.entry.password : d.password;
      if (pw) {
        for (const p of ctx.passwords) await put(p, pw, typing); // password + confirmation
        anchor = ctx.passwords[ctx.passwords.length - 1];
        any = true;
      } else {
        return { anchor, any, noPassword: true };
      }
    }
    return { anchor, any };
  }

  async function clearFilled(ctx) {
    for (const f of [ctx.email, ctx.username, ...ctx.passwords].filter(Boolean)) await F.clearField(f);
    await sleep(350); // let the page drop its stale errors before the next snapshot
  }

  /* ---------- deciding what to do about an error ---------- */

  // The site keeps failing for no clear reason. The address might be silently at fault, so go through the
  // remaining email sources (next temp provider, or temp after an alias) before giving up. Null = nothing left.
  async function nextEmail(st, counters, ui, quote) {
    if (st.emailMode === 'temp' && st.data.email) {
      const r = await send({ type: 'temp-rejected', address: st.data.email, rotations: counters.rotations++ });
      if (!r.ok || !r.box) return null;
      st.tempBox = r.box;
      st.data.email = r.box.address;
      counters.transient = 0;
      counters.unknown = 0;
      ui.watchInbox(r.box);
      return { retry: true, note: 'The site keeps failing (' + quote + '). Trying ' + r.box.providerName + ' to be safe…' };
    }
    if (st.emailMode === 'alias' && st.canTemp) {
      const r = await send({ type: 'temp-new' });
      if (!r.ok) return null;
      st.emailMode = 'temp';
      st.tempBox = r.box;
      st.data.email = r.box.address;
      counters.transient = 0;
      counters.unknown = 0;
      ui.watchInbox(r.box);
      return { retry: true, note: 'The site keeps failing (' + quote + '). Trying a temp inbox to be safe…' };
    }
    return null;
  }

  // -> { retry: true, note, delay? } | { retry: false, message }
  async function decide(st, outcome, counters, ui) {
    let text = outcome.text;
    if (!text && outcome.invalid && outcome.invalid.length) {
      const role = F.roleForFocus(outcome.invalid[0]);
      text = role === 'password' ? 'password must be stronger' : role === 'email' ? 'invalid email address' : 'invalid username';
    }
    const cls = AP.classifyError(text, st.kind);
    const quote = '"' + short(text || 'unspecified error', 90) + '"';
    const L = st.kind === 'login';

    if (cls === 'captcha') return { retry: false, message: 'The site wants a CAPTCHA. Solve it and press the site’s button yourself. AliasPal never tries to bypass CAPTCHAs.' };
    if (cls === 'blocked') return { retry: false, message: 'The site is rate-limiting or locking this attempt (' + quote + '). Not retrying, so it does not get worse.' };

    if (L) {
      if (cls === 'transient' && counters.transient < Math.min(st.auto.maxAttempts, 3) - 1) {
        return { retry: true, delay: BACKOFF[counters.transient++], note: 'The site had a hiccup (' + quote + '). Retrying…' };
      }
      if (cls === 'required' && !counters.typing) {
        counters.typing = true;
        return { retry: true, note: 'The page missed the typed value. Retrying with keystrokes…' };
      }
      if (cls === 'unknown' && !counters.unknown++) return { retry: true, delay: 2000, note: 'Unclear response (' + quote + '). Trying once more…' };
      if (cls === 'transient' || cls === 'unknown') return { retry: false, message: 'The site keeps failing (' + quote + '). Try again in a bit.' };
      return {
        retry: false,
        message: 'The site rejected the saved login (' + quote + '). Not retrying, to avoid locking the account. Update it in the AliasPal popup if the password changed.',
      };
    }

    // sign-up
    switch (cls) {
      case 'email': {
        if (st.emailMode === 'temp') {
          const r = await send({ type: 'temp-rejected', address: st.data.email, rotations: counters.rotations++ });
          if (!r.ok || !r.box) {
            return { retry: false, message: r.exhausted ? 'No temp-mail provider was accepted on this site. Use your regular alias instead.' : 'Could not get another inbox: ' + (r.error || 'unknown error') };
          }
          st.tempBox = r.box;
          st.data.email = r.box.address;
          ui.watchInbox(r.box);
          return { retry: true, note: 'Email refused (' + quote + '). Trying ' + r.box.providerName + '…' };
        }
        counters.aliasRefused++;
        if (st.canTemp && counters.aliasRefused >= 2) {
          const r = await send({ type: 'temp-new' });
          if (r.ok) {
            st.emailMode = 'temp';
            st.tempBox = r.box;
            st.data.email = r.box.address;
            ui.watchInbox(r.box);
            return { retry: true, note: 'Aliases keep getting refused (' + quote + '). Switching to a temp inbox…' };
          }
        }
        const e = await AP.createAlias(st.settings, location.hostname);
        st.data.email = e.alias;
        return { retry: true, note: 'Email refused (' + quote + '). Trying a new alias…' };
      }
      case 'username':
        st.data.username = AP.generateUsername();
        return { retry: true, note: 'Username unavailable. Trying another…' };
      case 'password':
        if (!st.data.password) return { retry: false, message: 'The site rejected the password (' + quote + ').' };
        counters.policy++;
        st.policy = AP.escalatePolicy(st.policy, text, counters.policy);
        st.data.password = AP.generatePassword(st.policy);
        return { retry: true, note: 'Password rejected (' + quote + '). Generating one that fits…' };
      case 'required':
        if (counters.typing) return { retry: false, message: 'The form would not accept the filled values (' + quote + ').' };
        counters.typing = true;
        return { retry: true, note: 'The page missed the typed value. Retrying with keystrokes…' };
      case 'transient':
        if (counters.transient >= BACKOFF.length) return (await nextEmail(st, counters, ui, quote)) || { retry: false, message: 'The site keeps failing (' + quote + '). Try again in a bit.' };
        return { retry: true, delay: BACKOFF[counters.transient++], note: 'The site had a hiccup (' + quote + '). Retrying…' };
      default:
        if (counters.unknown++) return (await nextEmail(st, counters, ui, quote)) || { retry: false, message: 'The site said ' + quote + ' and I do not know how to fix that.' };
        return { retry: true, delay: 2000, note: 'Unclear response (' + quote + '). Trying once more…' };
    }
  }

  /* ---------- the driver ---------- */

  async function drive(job, ui, st) {
    const say = ui.say;
    const counters = { transient: 0, unknown: 0, policy: 0, rotations: 0, aliasRefused: 0, typing: false };
    let failed = 0; // retryable failures so far
    let ctx = st.ctx;
    const cap = st.kind === 'login' ? Math.min(st.auto.maxAttempts, 3) : st.auto.maxAttempts;

    const stop = (message, extra) => {
      say(message, { error: true, ms: 9000 });
      return Object.assign({ ok: false, message }, extra);
    };

    for (let screen = 0; screen < MAX_SCREENS + st.auto.maxAttempts; screen++) {
      if (job.cancelled) return stop('Stopped.');
      ctx = F.locateAuth(ctx);
      if (!ctx) return finish(job, ui, st);

      const before = F.errorSnapshot(ctx.scope);
      const filled = await fillScreen(job, ctx, st, counters.typing, ui);
      if (job.cancelled) return stop('Stopped.');

      if (filled.handoff) {
        say('Enter the code that was sent to ' + (st.data.email || 'your email') + '. I will continue after you submit it.', { ms: 20000 });
        const fields = ctx.otpSplit.length ? ctx.otpSplit : [ctx.otp];
        const t0 = Date.now();
        job.handoff = true; // the user is expected to type here, so typing must not cancel the run
        while (Date.now() - t0 < HANDOFF_MS && !job.cancelled && fields.some((f) => f.isConnected && F.isVisible(f))) await sleep(500);
        job.handoff = false;
        if (job.cancelled) return stop('Stopped.');
        continue;
      }
      if (filled.noCode) return stop('No verification code arrived in 2 minutes. Open the AliasPal popup to read the inbox.');
      if (filled.noPassword) {
        say('Email filled. Set up the AliasPal vault (toolbar icon) so I can also create and save a password, then press @ again.', { error: true, ms: 9000 });
        return { ok: true, filled: true };
      }
      if (!filled.any) return stop('I could not find anything to fill on this screen.');

      await sleep(500); // let validate-on-input/blur forms react
      let outcome;
      const early = F.newErrors(ctx.scope, before);
      if (early.texts.length || early.invalid.length) {
        outcome = { type: 'error', text: early.texts.join('. '), invalid: early.invalid };
      } else {
        if (F.captchaPresent(ctx.scope)) {
          return stop('Filled everything in. The site shows a CAPTCHA, so please solve it and press the site’s button yourself.', { ok: true, filled: true });
        }
        if (!st.auto.submit) {
          say('Filled. Press the site’s button to continue.', { ms: 5000 });
          return { ok: true, filled: true };
        }
        if (st.kind === 'signup' && st.data.password && ctx.passwords.length) {
          const saved = await send({
            type: 'vault-save',
            entry: { id: st.entryId, username: st.data.username || st.data.email, email: st.data.email, password: st.data.password, source: st.emailMode, pending: true },
          });
          if (!saved.ok) return stop('Could not save the new password to the vault, so I did not submit. ' + (saved.locked ? 'Unlock the vault in the toolbar popup and press @ again.' : saved.error || ''));
          st.entryId = saved.entry.id;
        }
        say(screen ? 'Continuing…' : st.kind === 'login' ? 'Logging in…' : 'Creating the account…', { ms: 4000 });
        await F.submit(ctx, filled.anchor);
        outcome = await observe(job, ctx, before, OBSERVE_MS, failed > 0);
      }

      switch (outcome.type) {
        case 'cancelled':
          return stop('Stopped.');
        case 'gone':
          return finish(job, ui, st);
        case 'step':
          ctx = outcome.ctx;
          continue;
        case 'captcha':
          return stop('The site shows a CAPTCHA. Solve it and press the site’s button yourself. AliasPal never tries to bypass CAPTCHAs.');
        case 'timeout':
          say('Submitted. The site has not responded yet.', { ms: 6000 });
          return { ok: true, uncertain: true };
        case 'error': {
          failed++;
          const d = await decide(st, outcome, counters, ui);
          if (!d.retry) return stop(d.message);
          if (failed >= cap) return stop('Gave up after ' + failed + ' attempts. Last message: "' + short(outcome.text || 'unspecified', 90) + '"');
          say('Attempt ' + (failed + 1) + '/' + cap + ': ' + d.note, { ms: 5000 });
          await clearFilled(ctx);
          if (d.delay) await sleep(d.delay);
          continue;
        }
      }
    }
    return stop('That took more screens than expected, so I stopped.');
  }

  async function finish(job, ui, st) {
    if (st.kind === 'signup') {
      if (st.entryId) await send({ type: 'vault-confirm', id: st.entryId });
      ui.say(
        st.data.password
          ? 'Account created. Login saved to your vault' + (st.emailMode === 'temp' ? '. Watching the temp inbox for mail.' : '.')
          : 'Done.',
        { ms: 7000 }
      );
    } else {
      ui.say('Logged in.', { ms: 4000 });
    }
    return { ok: true, done: true };
  }

  /* ---------- entry point ---------- */

  // mode: 'auto' | 'login' | 'signup' | 'signup-alias' | 'signup-temp'
  async function run(opts) {
    if (current) {
      cancel();
      return { ok: false, cancelled: true };
    }
    const job = (current = { cancelled: false });
    const ui = opts.ui;
    ui.busy(true);
    try {
      const auto = await AP.getAutoSettings();
      const ctx = F.analyzeForm(opts.el);
      const v = await send({ type: 'vault-find' });
      const entries = v.ok ? v.entries || [] : [];
      const vaultReady = Boolean(v.ok && v.exists && !v.locked);

      let kind;
      if (opts.mode === 'login') kind = 'login';
      else if (opts.mode !== 'auto') kind = 'signup';
      else if (ctx.kind === 'signup') kind = 'signup';
      else if (entries.length) kind = 'login';
      else if (v.exists && v.locked) {
        ui.say('Your vault is locked. Click the AliasPal toolbar icon to unlock it, then press @ again.', { error: true, ms: 8000 });
        return { ok: false };
      } else if (ctx.kind === 'login') {
        ui.say('No saved login for this site. Use the ▾ menu to sign up with an alias or a temp inbox.', { error: true, ms: 8000 });
        ui.openMenu();
        return { ok: false };
      } else kind = 'signup';

      if (kind === 'login') {
        if (!entries.length) {
          ui.say(v.exists && v.locked ? 'Your vault is locked. Click the AliasPal toolbar icon to unlock it.' : 'No saved login for this site.', { error: true, ms: 7000 });
          return { ok: false };
        }
        const st = { kind, auto, ctx, entry: entries[0], data: {}, emailMode: null };
        ui.say('Logging in as ' + short(entries[0].email || entries[0].username, 40) + '…', { ms: 3000 });
        return await drive(job, ui, st);
      }

      // sign-up: pick the email source
      const settings = await AP.getSettings();
      const aliasOk = AP.isConfigured(settings);
      let emailMode = opts.mode === 'signup-temp' ? 'temp' : opts.mode === 'signup-alias' ? 'alias' : auto.signupEmail === 'auto' ? (aliasOk ? 'alias' : 'temp') : auto.signupEmail;
      if (emailMode === 'alias' && !aliasOk) {
        if (opts.mode === 'signup-alias' || auto.signupEmail === 'alias') {
          ui.say('Set your email in the AliasPal popup first, or choose "Sign up with temp inbox".', { error: true, ms: 8000 });
          return { ok: false };
        }
        emailMode = 'temp';
      }
      const st = {
        kind,
        auto,
        ctx,
        settings,
        emailMode,
        canTemp: auto.signupEmail === 'auto' || emailMode === 'temp',
        data: { email: '', username: AP.generateUsername(), password: null },
        policy: { length: 18, lower: true, upper: true, digits: true, symbols: true },
        tempBox: null,
        entryId: null,
      };
      if (vaultReady) st.data.password = AP.generatePassword(st.policy);

      if (emailMode === 'temp') {
        ui.say('Creating a temp inbox…', { ms: 3000 });
        const r = await send({ type: 'temp-new' });
        if (!r.ok) {
          ui.say('Could not create a temp inbox. ' + (r.error || ''), { error: true, ms: 8000 });
          return { ok: false };
        }
        st.tempBox = r.box;
        st.data.email = r.box.address;
        ui.watchInbox(r.box);
      } else {
        st.data.email = (await AP.createAlias(settings, location.hostname)).alias;
      }
      ui.say('Signing up with ' + short(st.data.email, 40) + '…', { ms: 3000 });
      return await drive(job, ui, st);
    } catch (e) {
      ui.say('AliasPal: ' + ((e && e.message) || 'something went wrong'), { error: true, ms: 7000 });
      return { ok: false, error: e && e.message };
    } finally {
      current = null;
      ui.busy(false);
    }
  }

  root.AliasPalAuto = { run, cancel, isRunning, canInterrupt };
})(typeof globalThis !== 'undefined' ? globalThis : self);
