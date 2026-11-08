// Sound for the vault game (/game). The site loads no audio files, so every sound is made here with Web Audio:
// oscillators, noise and filters, all through one volume and a gentle limiter. Browsers keep sound off until a click,
// key or tap, so nothing is set up until the first sound asked for (the game's start). Without Web Audio every call
// just does nothing. Muting is kept in this browser.
'use strict';

(() => {
    const MUTE_KEY = 'sbb-game-muted';
    const VOLUME = 0.45;
    const Ctx = window.AudioContext || window.webkitAudioContext;

    let muted = false, ac = null, bus = null;
    try { muted = localStorage.getItem(MUTE_KEY) === '1'; } catch (e) { muted = false; }

    // ---- building blocks: each takes a context, the node to play into and a start time ----
    const noises = new WeakMap();
    // One second of noise per context: plain, and a crunchy one (each value held for a few samples and rounded to a few
    // levels, like a cheap old sampler).
    const noise = (c, crunchy) => {
        let pair = noises.get(c);
        if (!pair) {
            pair = [false, true].map((crunch) => {
                const b = c.createBuffer(1, c.sampleRate, c.sampleRate), d = b.getChannelData(0);
                let v = 0;
                for (let i = 0; i < d.length; i++) {
                    if (!crunch || i % 12 === 0) v = Math.random() * 2 - 1;
                    d[i] = crunch ? Math.round(v * 3) / 3 : v;
                }
                return b;
            });
            noises.set(c, pair);
        }
        return pair[crunchy ? 1 : 0];
    };
    // A gain that rises to `vol`, holds until `hold`, then fades out by `end` (seconds after t).
    const env = (c, out, t, vol, attack, hold, end) => {
        const g = c.createGain();
        g.gain.setValueAtTime(0, t);
        g.gain.linearRampToValueAtTime(vol, t + attack);
        if (hold > attack) g.gain.setValueAtTime(vol, t + hold);
        g.gain.exponentialRampToValueAtTime(0.0001, t + end);
        g.connect(out);
        return g;
    };
    const filter = (c, out, type, freq, q) => {
        const f = c.createBiquadFilter();
        f.type = type;
        f.frequency.value = freq;
        f.Q.value = q || 0.7;
        f.connect(out);
        return f;
    };
    // An oscillator whose pitch slides from f0 to f1 over `glide` seconds (the whole sound if not given).
    const tone = (c, out, t, o) => {
        const osc = c.createOscillator();
        osc.type = o.type || 'sine';
        osc.frequency.setValueAtTime(o.f0, t);
        if (o.f1) osc.frequency.exponentialRampToValueAtTime(o.f1, t + (o.glide || o.dur));
        osc.connect(env(c, out, t, o.vol, o.attack || 0.004, o.hold || 0, o.dur));
        osc.start(t);
        osc.stop(t + o.dur + 0.02);
        return osc;
    };
    // Noise through a filter that slides from f0 to f1.
    const hiss = (c, out, t, o) => {
        const src = c.createBufferSource();
        const f = filter(c, env(c, out, t, o.vol, o.attack || 0.002, o.hold || 0, o.dur), o.type || 'bandpass', o.f0, o.q);
        if (o.f1) {
            f.frequency.setValueAtTime(o.f0, t);
            f.frequency.exponentialRampToValueAtTime(o.f1, t + (o.glide || o.dur));
        }
        src.buffer = noise(c, o.crunchy);
        src.loop = true;
        src.connect(f);
        src.start(t, Math.random() * 0.5);
        src.stop(t + o.dur + 0.02);
    };
    // Wobbles a setting `rate` times a second, `depth` either way.
    const lfo = (c, t, dur, param, rate, depth) => {
        const osc = c.createOscillator(), g = c.createGain();
        osc.frequency.value = rate;
        g.gain.value = depth;
        osc.connect(g);
        g.connect(param);
        osc.start(t);
        osc.stop(t + dur);
    };
    // A small bell for coins: a sine with a fainter, out-of-tune overtone.
    const chime = (c, out, t, f, dur, vol) => {
        tone(c, out, t, { f0: f, dur, vol });
        tone(c, out, t, { f0: f * 2.76, dur: dur * 0.4, vol: vol * 0.35 });
    };

    // ---- the extra layer when you get hit, one for each kind of trouble ----
    const HITS = {
        candle: (c, out, t) => {
            // A hollow "tok", like knocking on a stick.
            tone(c, out, t, { type: 'triangle', f0: 720, f1: 520, dur: 0.12, vol: 0.3 });
            hiss(c, out, t, { f0: 1800, q: 2, dur: 0.04, vol: 0.2 });
        },
        bear: (c, out, t) => {
            // A growl: a low buzz, muffled, shaken in volume.
            const shake = c.createGain();
            shake.gain.value = 0.6;
            shake.connect(out);
            lfo(c, t, 0.5, shake.gain, 23, 0.4);
            tone(c, filter(c, shake, 'lowpass', 700, 2), t + 0.02, { type: 'sawtooth', f0: 95, f1: 70, dur: 0.45, vol: 0.5, attack: 0.04, hold: 0.2 });
        },
        bot: (c, out, t) => {
            // Robot chatter: a square wave jumping between pitches.
            const osc = tone(c, filter(c, out, 'lowpass', 2500), t + 0.02, { type: 'square', f0: 1200, dur: 0.3, vol: 0.09, hold: 0.22 });
            [700, 1500, 500, 1100, 350].forEach((f, i) => osc.frequency.setValueAtTime(f, t + 0.02 + (i + 1) * 0.045));
        },
        rug: (c, out, t) => {
            // A whoosh: noise swelling up through a rising filter.
            hiss(c, out, t, { f0: 300, f1: 2600, q: 1.2, dur: 0.5, vol: 0.45, attack: 0.18 });
        },
        cloud: (c, out, t) => {
            // A zap: a buzzy wave diving down, with crackle.
            tone(c, filter(c, out, 'lowpass', 3500), t, { type: 'sawtooth', f0: 1600, f1: 90, dur: 0.22, vol: 0.18 });
            hiss(c, out, t, { crunchy: true, type: 'highpass', f0: 3000, dur: 0.3, vol: 0.12 });
        },
        sandwich: (c, out, t) => {
            // Nom nom: two quick squishy bites.
            [0.02, 0.15].forEach((at) => {
                tone(c, out, t + at, { type: 'triangle', f0: 320, f1: 140, dur: 0.08, vol: 0.35 });
                hiss(c, out, t + at, { type: 'lowpass', f0: 1600, f1: 400, dur: 0.07, vol: 0.25 });
            });
        },
    };

    // ---- the sounds ----
    const SOUNDS = {
        start: (c, out, t) => {
            // A quick rising arpeggio (C E G C) with a soft square an octave up for sparkle; the last note rings.
            const lp = filter(c, out, 'lowpass', 5000);
            [523, 659, 784, 1047].forEach((f, i) => {
                const at = t + i * 0.065, last = i === 3;
                tone(c, out, at, { type: 'triangle', f0: f * 0.96, f1: f, glide: 0.025, dur: last ? 0.38 : 0.14, vol: 0.45 });
                tone(c, lp, at, { type: 'square', f0: f * 2, dur: last ? 0.2 : 0.07, vol: 0.05 });
            });
            chime(c, out, t + 0.2, 2093, 0.3, 0.1);
        },
        hop: (c, out, t, i) => {
            // A soft rising "bip", a touch higher every other step and never quite the same twice, with a tiny tap.
            const f = (i % 2 ? 400 : 440) * (0.97 + Math.random() * 0.06);
            tone(c, out, t, { f0: f, f1: f * 1.6, glide: 0.05, dur: 0.09, vol: 0.12 + Math.random() * 0.025 });
            hiss(c, out, t, { type: 'lowpass', f0: 2000, dur: 0.025, vol: 0.05 });
        },
        pickup: (c, out, t) => {
            // "Boop-beep": a round note, then a brighter one a fifth up.
            tone(c, out, t, { type: 'triangle', f0: 600, f1: 660, glide: 0.03, dur: 0.1, vol: 0.38 });
            tone(c, out, t + 0.09, { type: 'triangle', f0: 940, f1: 988, glide: 0.02, dur: 0.16, vol: 0.36 });
            tone(c, out, t + 0.09, { f0: 1976, dur: 0.08, vol: 0.07 });
        },
        deliver: (c, out, t, n) => {
            // The vault door: a metal "ka", then a heavy "chunk" (a deep thud, a low buzz and a muffled bang).
            hiss(c, out, t, { f0: 3200, q: 4, dur: 0.04, vol: 0.35 });
            tone(c, filter(c, out, 'lowpass', 1500), t, { type: 'square', f0: 340, f1: 300, dur: 0.04, vol: 0.08 });
            const at = t + 0.06;
            tone(c, out, at, { f0: 150, f1: 42, glide: 0.2, dur: 0.32, vol: 0.75 });
            tone(c, filter(c, out, 'lowpass', 900), at, { type: 'square', f0: 170, f1: 85, dur: 0.14, vol: 0.18 });
            hiss(c, out, at, { type: 'lowpass', f0: 1400, f1: 200, dur: 0.16, vol: 0.4 });
            // Coins: a bell arpeggio (G B D G), a semitone higher for each friend saved after the first, up to 8.
            const up = Math.pow(2, Math.min(Math.max(n | 0, 1) - 1, 8) / 12);
            [784, 988, 1175, 1568].forEach((f, i) => chime(c, out, t + 0.17 + i * 0.065, f * up, i === 3 ? 0.55 : 0.3, 0.2));
        },
        unlock: (c, out, t) => {
            // A toy alarm, "bee-boo, bee-boo", the second pair a step lower like an "uh-oh", over a low hum.
            const lp = filter(c, out, 'lowpass', 2400);
            [[0, 880], [0.1, 622], [0.24, 831], [0.34, 587]].forEach(([at, f], i) => {
                const last = i === 3;
                const osc = tone(c, lp, t + at, { type: 'square', f0: f, dur: last ? 0.3 : 0.09, vol: 0.13, hold: last ? 0.12 : 0.05 });
                if (last) lfo(c, t + at, 0.32, osc.detune, 8, 30);
            });
            tone(c, out, t, { type: 'triangle', f0: 110, f1: 98, dur: 0.62, vol: 0.22, attack: 0.04, hold: 0.3 });
        },
        rekt: (c, out, t, kind) => {
            // Bonk: a deep thud with a burst of noise.
            tone(c, out, t, { f0: 190, f1: 40, glide: 0.22, dur: 0.32, vol: 0.85 });
            hiss(c, out, t, { type: 'lowpass', f0: 3000, f1: 300, dur: 0.16, vol: 0.45 });
            // Glitch: a crunch of coarse noise and a few blips at random pitches.
            hiss(c, out, t + 0.03, { crunchy: true, f0: 2200, q: 0.8, dur: 0.22, vol: 0.35, hold: 0.1 });
            const lp = filter(c, out, 'lowpass', 3000);
            for (let i = 0; i < 6; i++) tone(c, lp, t + 0.05 + i * 0.024, { type: 'square', f0: 250 + Math.random() * 1400, dur: 0.02, vol: 0.07, attack: 0.001, hold: 0.012 });
            // The fall: a slide whistle from high to low, wobbling.
            const fall = tone(c, out, t + 0.16, { f0: 1500, f1: 240, glide: 0.85, dur: 1.08, vol: 0.2, attack: 0.03, hold: 0.7 });
            lfo(c, t + 0.16, 1.1, fall.detune, 7, 35);
            if (HITS[kind]) HITS[kind](c, out, t);
        },
    };

    // Everything goes through one volume and a gentle limiter, so sounds stacked up never clip.
    const master = (c, vol) => {
        const g = c.createGain(), limit = c.createDynamicsCompressor();
        g.gain.value = vol;
        limit.threshold.value = -12;
        limit.knee.value = 6;
        limit.ratio.value = 12;
        limit.attack.value = 0.003;
        limit.release.value = 0.15;
        g.connect(limit);
        limit.connect(c.destination);
        return g;
    };
    // Makes the audio context on first use and wakes it if the browser has it on hold, then calls `then` once it runs.
    // If waking takes more than a moment the sound is dropped, so one asked for too early never plays late.
    const wake = (then) => {
        if (!ac) {
            ac = new Ctx();
            bus = master(ac, VOLUME);
        }
        if (ac.state === 'running') return then();
        const asked = Date.now();
        Promise.resolve(ac.resume()).then(() => { if (Date.now() - asked < 300) then(); }).catch(() => {});
    };
    const play = (name, arg) => {
        if (muted || !Ctx) return;
        try {
            wake(() => { if (!muted) SOUNDS[name](ac, bus, ac.currentTime + 0.01, arg); });
        } catch (e) { /* no sound in this browser */ }
    };
    const setMuted = (on) => {
        muted = !!on;
        try { localStorage.setItem(MUTE_KEY, muted ? '1' : '0'); } catch (e) { /* private mode: not kept */ }
        if (!Ctx) return;
        try {
            // Unmuting is a click, the right moment to start sound if it never has.
            if (!muted) wake(() => {});
            if (bus) bus.gain.setTargetAtTime(muted ? 0 : VOLUME, ac.currentTime, 0.02);
        } catch (e) { /* no sound in this browser */ }
    };
    window.gameSound = {
        start: () => play('start'),
        hop: (i) => play('hop', i),
        pickup: () => play('pickup'),
        deliver: (n) => play('deliver', n),
        unlock: () => play('unlock'),
        rekt: (kind) => play('rekt', kind),
        setMuted,
        isMuted: () => muted,
    };
})();
