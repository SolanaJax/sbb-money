// The vault game (/game): bring your friends, one at a time, from their camp at the bottom up to the vault at the top,
// across lanes of red candles, bears and worse. Only you can get hit; the score is how many friends made it. It starts
// slow with few lanes busy, and each friend saved makes it a little faster and busier and lets in a new kind of trouble.
// The pictures are in img/game/: the monkey's walk in four frames each way, the bear's and the sandwich's too, the rest
// single pictures;
// the friends waiting at the camp are the site's own standing monkey. Friends are recoloured here. The best score
// stays in this browser only.
'use strict';

(() => {
    const COLS = 9, ROWS = 11, T = 64, TOP = 96, BOTTOM = 18;
    const W = COLS * T, H = TOP + ROWS * T + BOTTOM;
    const VAULT_ROW = 0, SAFE_ROW = 5, CAMP_ROW = 10;
    const HOP = 0.16, LAND = 0.13, STRIDE_HOLD = 0.07, APE_H = T * 1.25, YOU = 0.2, DIE = 1.25;
    const BEST_KEY = 'sbb-game-best';
    // What crosses the lanes: its picture, how wide it is drawn and how wide it hits (tiles), its speed (tiles a second,
    // before the level's), how high it floats, and how many friends must be saved before it turns up.
    const KINDS = {
        candle: { src: 'candle', width: 0.36, hit: 0.3, speed: 1.0, float: 0, from: 0, name: 'red candles', text: 'You ran into a red candle.' },
        bear: { src: 'bear-walk', width: 1.05, hit: 0.6, speed: 0.75, float: 0, from: 0, name: 'bears', text: 'A bear got you.' },
        bot: { src: 'bot', width: 0.75, hit: 0.44, speed: 1.1, float: 0, from: 2, name: 'scam bots', text: 'A scam bot got you.' },
        rug: { src: 'rug', width: 1.5, hit: 1.1, speed: 1.35, float: 14, from: 4, name: 'rugs', text: 'You got rugged.' },
        cloud: { src: 'fud-cloud', width: 1.05, hit: 0.66, speed: 2.0, float: 6, from: 6, name: 'FUD clouds', text: 'A FUD cloud got you.' },
        sandwich: { src: 'sandwich-walk', width: 0.95, hit: 0.56, speed: 1.5, float: 0, from: 9, name: 'MEV sandwiches', text: 'A sandwich bot squeezed you.' },
    };
    // Lane rows in the order they get busy: four at the start, one more for each friend saved.
    const LANE_ROWS = [2, 7, 4, 9, 1, 6, 3, 8];
    const START_LANES = 4;
    const speedAt = (level) => Math.min(1.7, 0.7 + level * 0.06);
    const gapAt = (level) => Math.max(1.5, 4.2 - level * 0.22);
    // The monkey's purple and blue, and the colours its friends come in instead.
    const FUR_HUE = 262;
    const FRIEND_HUES = [145, 188, 214, 322, 356];
    const CROWD = [0, 1, 7, 8];
    const GOLD = '#E5B93C', GOLD_LIGHT = '#FFE59A', GOLD_DARK = '#94701A';

    const canvas = document.getElementById('game');
    const ctx = canvas.getContext('2d');
    const $ = (id) => document.getElementById(id);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    // The sounds live in game-sound.js; without it the game is just quiet.
    const sfx = (name, ...args) => { const s = window.gameSound; if (s && s[name]) s[name](...args); };

    let state = 'loading';          // loading, ready, play, dying, over
    let time = 0, saved = 0, best = 0, shake = 0, flash = 0, nextFriend = 0, openedAt = -9;
    let lanes = [], player = null, friend = null, entering = null, queued = null, bits = [], banner = null, death = null;
    try { best = Number(localStorage.getItem(BEST_KEY)) || 0; } catch (e) { best = 0; }

    // ---- pictures: each is a strip of `frames` equal frames side by side (most have one) ----
    const art = {};
    const load = (name, src, frames = 1) => new Promise((ok, fail) => {
        const img = new Image();
        img.onload = () => ok((art[name] = { img, frames, fw: img.naturalWidth / frames, fh: img.naturalHeight }));
        img.onerror = fail;
        img.src = src;
    });
    // Each ape is drawn from a smaller copy, made once: yours as it is, each friend with the purple and blue moved to its
    // own colour (the tan, gold and white stay).
    const apes = [];
    function apeSet(hue) {
        const set = {};
        for (const [view, name] of [['front', 'walk-front'], ['back', 'walk-back'], ['side', 'walk-side'], ['stand', 'ape-stand']]) {
            const a = art[name], h = 220, fw = Math.round((h * a.fw) / a.fh);
            const c = document.createElement('canvas');
            c.width = fw * a.frames;
            c.height = h;
            const g = c.getContext('2d', { willReadFrequently: hue !== null });
            g.imageSmoothingQuality = 'high';
            g.drawImage(a.img, 0, 0, c.width, h);
            if (hue !== null) {
                const data = g.getImageData(0, 0, c.width, h), px = data.data;
                for (let i = 0; i < px.length; i += 4) {
                    if (!px[i + 3]) continue;
                    const [hh, s, l] = toHsl(px[i], px[i + 1], px[i + 2]);
                    if (s < 0.16 || hh < 180 || hh > 305) continue;
                    // A little lighter: the purple is dark, and most other colours look muddy that dark.
                    [px[i], px[i + 1], px[i + 2]] = toRgb((hh + hue - FUR_HUE + 720) % 360, s, Math.min(0.85, l * 1.15));
                }
                g.putImageData(data, 0, 0);
            }
            set[view] = { img: c, frames: a.frames, fw, fh: h };
        }
        return set;
    }
    function toHsl(r, g, b) {
        r /= 255; g /= 255; b /= 255;
        const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
        if (!d) return [0, 0, l];
        const s = d / (1 - Math.abs(2 * l - 1));
        const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
        return [(h * 60 + 360) % 360, s, l];
    }
    function toRgb(h, s, l) {
        const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
        const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
        return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
    }

    // ---- drawing helpers ----
    const ellipse = (x, y, rx, ry, fill) => { ctx.beginPath(); ctx.ellipse(x, y, Math.max(rx, 0.1), Math.max(ry, 0.1), 0, 0, Math.PI * 2); ctx.fillStyle = fill; ctx.fill(); };
    const circle = (x, y, r, fill) => ellipse(x, y, r, r, fill);
    const radial = (x, y, r, stops) => { const g = ctx.createRadialGradient(x, y, r * 0.05, x, y, r); stops.forEach((c, i) => g.addColorStop(i / (stops.length - 1), c)); return g; };
    const linear = (x0, y0, x1, y1, stops) => { const g = ctx.createLinearGradient(x0, y0, x1, y1); stops.forEach((c, i) => g.addColorStop(i / (stops.length - 1), c)); return g; };
    const shadow = (x, y, rx, ry, a = 0.36) => ellipse(x, y, rx, ry, 'rgba(6, 3, 22, ' + a + ')');
    const stroke = (color, width, draw) => { ctx.strokeStyle = color; ctx.lineWidth = width; ctx.lineCap = 'round'; ctx.beginPath(); draw(); ctx.stroke(); };
    const text = (s, x, y, size, color, align = 'left') => { ctx.font = '800 ' + size + 'px ui-rounded, system-ui, -apple-system, sans-serif'; ctx.textAlign = align; ctx.textBaseline = 'middle'; ctx.fillStyle = color; ctx.fillText(s, x, y); };
    const frame = (a, i, x, y, w, h) => ctx.drawImage(a.img, (i % a.frames) * a.fw, 0, a.fw, a.fh, x, y, w, h);
    const star = (x, y, r, fill) => {
        ctx.beginPath();
        for (let i = 0; i < 10; i++) {
            const a = (i / 10) * Math.PI * 2 - Math.PI / 2, rr = i % 2 ? r * 0.45 : r;
            ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
        }
        ctx.closePath();
        ctx.fillStyle = fill;
        ctx.fill();
    };
    const tileX = (col) => (col + 0.5) * T;
    const groundY = (row) => TOP + (row + 0.82) * T;
    const ease = (t) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

    // An ape at its spot. Each hop holds one stride of its walk (one foot forward, the other foot the next hop) from take-off
    // until just after landing, arcing it up, stretched and leaning the way it goes; landing squashes it for a moment.
    // Standing still it stands with its feet together.
    function drawApe(x, y, m, o = {}) {
        const view = o.stand ? 'stand' : m.facing === 'up' ? 'back' : m.facing === 'down' ? 'front' : 'side', a = apes[m.set][view];
        const k = m.t < 1 ? Math.sin(Math.PI * m.t) : 0, h = APE_H * (o.scale || 1), w = (h * a.fw) / a.fh;
        const f = a.frames > 1 ? (m.t < 1 || m.land < STRIDE_HOLD ? ((m.steps || 0) % 2 ? 0 : 2) : 1) : 0;
        let sx = 1 - 0.07 * k, sy = 1 + 0.1 * k;
        if (m.t >= 1 && m.land < LAND) {
            const q = 1 - m.land / LAND;
            sx = 1 + 0.13 * q;
            sy = 1 - 0.15 * q;
        } else if (m.t >= 1) sy *= 1 + 0.012 * Math.sin(time * 4 + m.col);
        if (o.squash) { sx *= 1 + o.squash; sy *= 1 - o.squash; }
        const lift = k * 20 + (o.lift || 0), side = m.facing === 'right' ? 1 : m.facing === 'left' ? -1 : 0;
        if (!o.noShadow) shadow(x, y, w * 0.36 * (1 - k * 0.25), 7 * (1 - k * 0.25), 0.38 - k * 0.15);
        ctx.save();
        if (o.alpha !== undefined) ctx.globalAlpha = o.alpha;
        ctx.translate(x, y - lift);
        ctx.rotate(side * 0.13 * k + (o.spin || 0));
        ctx.scale(m.facing === 'left' ? -sx : sx, sy);
        frame(a, f, -w / 2, -h, w, h);
        ctx.restore();
    }
    // A picture drawn in thin upright strips, each lifted on a wave that runs from its front to its tail, more at the tail:
    // a rug in the wind.
    function wavy(a, x, y, w, h, phase) {
        const n = 16, sw = a.fw / n, dw = w / n;
        for (let i = 0; i < n; i++) ctx.drawImage(a.img, i * sw, 0, sw + 1, a.fh, x + i * dw, y + Math.sin(phase + i * 0.6) * 5 * (1 - (0.6 * i) / n), dw + 0.6, h);
    }
    // Something crossing a lane, each kind with its own motion; the pictures face right, so the ones going left flip.
    function drawThing(o, lane) {
        const k = KINDS[o.kind], a = art[k.src], w = k.width * T, h = (w * a.fh) / a.fw;
        const x = o.x * T, y = groundY(lane.row), p = time * 8 + o.phase;
        const bob = k.float ? k.float + Math.sin(p * 0.4) * 3 : o.kind === 'bot' ? Math.abs(Math.sin(p * 1.4)) * 2 : o.kind === 'bear' || o.kind === 'sandwich' ? Math.abs(Math.sin(p * 0.9)) * 1.5 : 0;
        const tilt = o.kind === 'bot' ? Math.sin(p * 1.4) * 0.06 : o.kind === 'sandwich' ? Math.sin(p * 0.9) * 0.05 : 0;
        shadow(x, y - 2, w * (o.kind === 'candle' ? 0.6 : 0.42), 6, k.float ? 0.24 : 0.34);
        ctx.save();
        ctx.translate(x, y - bob);
        ctx.rotate(tilt * lane.dir);
        if (lane.dir < 0) ctx.scale(-1, 1);
        if (o.kind === 'rug') wavy(a, -w / 2, -h + 4, w, h, time * 7 + o.phase);
        else frame(a, Math.floor(time * 7 + o.phase), -w / 2, -h + 4, w, h);
        // A FUD cloud flickers with its lightning now and then.
        if (o.kind === 'cloud' && Math.sin(time * 5 + o.phase * 3) > 0.93) {
            ctx.globalCompositeOperation = 'lighter';
            ctx.globalAlpha = 0.35;
            frame(a, 0, -w / 2, -h + 4, w, h);
        }
        ctx.restore();
    }

    // ---- the board, with the score in its top corners and the vault in the middle of its top row ----
    function drawBoard() {
        ctx.fillStyle = linear(0, 0, 0, H, ['#1E1450', '#150E3A']);
        ctx.fillRect(0, 0, W, H);
        for (let r = 0; r < ROWS; r++) {
            const y = TOP + r * T;
            if (r === VAULT_ROW || r === SAFE_ROW || r === CAMP_ROW) {
                ctx.fillStyle = r === VAULT_ROW ? linear(0, y, 0, y + T, ['#53409E', '#3F2D86']) : linear(0, y, 0, y + T, ['#44339B', '#372880']);
                ctx.fillRect(0, y, W, T);
                if (r === VAULT_ROW) { ctx.fillStyle = 'rgba(212, 175, 55, .16)'; ctx.fillRect(0, y, W, T); }
                for (let c = 0; c < COLS; c++) circle(tileX(c), y + T * 0.45, 2.6, 'rgba(212, 175, 55, .26)');
                ctx.fillStyle = '#271A5E';
                ctx.fillRect(0, y + T - 6, W, 6);
                ctx.fillStyle = 'rgba(255, 255, 255, .06)';
                ctx.fillRect(0, y, W, 2);
            } else {
                ctx.fillStyle = r % 2 ? '#211659' : '#1D1352';
                ctx.fillRect(0, y, W, T);
                if (r + 1 !== SAFE_ROW && r + 1 !== CAMP_ROW) {
                    ctx.save();
                    ctx.setLineDash([16, 14]);
                    stroke('rgba(212, 175, 55, .2)', 2, () => { ctx.moveTo(0, y + T); ctx.lineTo(W, y + T); });
                    ctx.restore();
                }
            }
        }
        ctx.fillStyle = '#0F0930';
        ctx.fillRect(0, TOP + ROWS * T, W, BOTTOM);
        // The vault stands open while a friend goes in and a moment after.
        // Both vault pictures share one frame, the open door reaching out to the left: the wall's middle is 58.4% across.
        // (Not until its pictures have loaded: the board is drawn from the first frame.)
        const open = entering || time - openedAt < 0.8, v = art[open ? 'vault-open' : 'vault-closed'], vw = T * 2.4;
        if (open) circle(W / 2, TOP - 8, vw * 0.6, radial(W / 2, TOP - 8, vw * 0.6, ['rgba(255, 220, 120, .45)', 'rgba(255, 220, 120, 0)']));
        if (v) frame(v, 0, W / 2 - vw * 0.584, TOP + T * 0.6 - (vw * v.fh) / v.fw, vw, (vw * v.fh) / v.fw);
        text('Saved', 16, 22, 15, '#CFC8EA');
        text(String(saved), 70, 22, 19, GOLD_LIGHT);
        text('Best', W - 88, 22, 15, '#CFC8EA', 'right');
        text(String(best), W - 60, 22, 19, GOLD_LIGHT, 'right');
    }

    // ---- traffic ----
    const unlocked = (level) => Object.keys(KINDS).filter((k) => KINDS[k].from <= level);
    function setLevel(level, fresh) {
        const kinds = unlocked(level), added = kinds.filter((k) => KINDS[k].from === level);
        for (const lane of lanes) {
            lane.active = LANE_ROWS.indexOf(lane.row) < START_LANES + level;
            if (fresh || Math.random() < 0.3) lane.kind = kinds[Math.floor(Math.random() * kinds.length)];
        }
        // Something new turns up at once, in a busy lane.
        if (!fresh && added.length) {
            const busy = lanes.filter((l) => l.active);
            busy[Math.floor(Math.random() * busy.length)].kind = added[0];
            banner = { text: 'New: ' + KINDS[added[0]].name, t: 0 };
            sfx('unlock');
        }
    }
    const laneSpeed = (lane) => KINDS[lane.kind].speed * speedAt(saved) * lane.jitter;
    function stepLanes(dt) {
        for (const lane of lanes) {
            const v = laneSpeed(lane) * dt;
            for (const o of lane.obs) o.x += lane.dir * v;
            lane.obs = lane.obs.filter((o) => (lane.dir > 0 ? o.x < COLS + 2 : o.x > -2));
            lane.until -= v;
            if (lane.active && lane.until <= 0) {
                lane.obs.push({ kind: lane.kind, x: lane.dir > 0 ? -1.5 : COLS + 1.5, phase: Math.random() * 6 });
                lane.until = KINDS[lane.kind].width + gapAt(saved) * (0.85 + Math.random() * 0.7);
            }
        }
    }
    function makeLanes() {
        lanes = LANE_ROWS.map((row) => ({ row, dir: row % 2 ? 1 : -1, jitter: 0.85 + Math.random() * 0.3, kind: null, obs: [], until: Math.random() * 3, active: false }));
        setLevel(0, true);
        for (let i = 0; i < 700; i++) stepLanes(1 / 50);
    }

    // ---- the game ----
    const mover = (col, row, set, facing) => ({ col, row, fromCol: col, fromRow: row, t: 1, land: 1, steps: 0, facing, set });
    const posCol = (m) => m.fromCol + (m.col - m.fromCol) * ease(m.t);
    const posRow = (m) => m.fromRow + (m.row - m.fromRow) * ease(m.t);
    const takeFriend = () => 1 + (nextFriend++ % FRIEND_HUES.length);
    function reset() {
        saved = 0;
        nextFriend = 0;
        bits = [];
        banner = null;
        entering = null;
        queued = null;
        death = null;
        makeLanes();
        player = mover(4, CAMP_ROW, 0, 'up');
        friend = mover(4, CAMP_ROW, takeFriend(), 'up');
    }
    function start() {
        reset();
        state = 'play';
        sfx('start');
        $('game-overlay').hidden = true;
        $('game-start').blur();
    }
    function move(dir) {
        if (state === 'ready') return start();
        if (state !== 'play') return;
        if (player.t < 1) { queued = dir; return; }
        const [dc, dr] = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] }[dir];
        const col = player.col + dc, row = player.row + dr;
        player.facing = dir;
        if (col < 0 || col >= COLS || row < 0 || row >= ROWS) return;
        if (friend) {
            const fdc = player.col - friend.col, fdr = player.row - friend.row;
            if (fdc || fdr) friend.facing = fdc > 0 ? 'right' : fdc < 0 ? 'left' : fdr > 0 ? 'down' : 'up';
            Object.assign(friend, { fromCol: friend.col, fromRow: friend.row, col: player.col, row: player.row, t: 0, steps: friend.steps + 1 });
        }
        Object.assign(player, { fromCol: player.col, fromRow: player.row, col, row, t: 0, steps: player.steps + 1 });
        sfx('hop', player.steps);
    }
    const puff = (x, y, row, n, spread) => { for (let i = 0; i < n; i++) bits.push({ type: 'puff', x: x + (Math.random() - 0.5) * spread, y, row, vx: (Math.random() - 0.5) * 40, vy: 0, life: 0.35 }); };
    function landed(m) {
        m.land = 0;
        puff(tileX(m.col), groundY(m.row) - 2, m.row, 4, 26);
        if (m !== player) return;
        if (player.row === VAULT_ROW && friend) {
            entering = { set: friend.set, x: tileX(posCol(friend)), y: groundY(posRow(friend)), t: 0 };
            openedAt = time;
            friend = null;
        } else if (player.row === CAMP_ROW && !friend) {
            friend = mover(player.col, CAMP_ROW, takeFriend(), 'up');
            sfx('pickup');
        }
    }
    function hitBy(m) {
        const lane = lanes.find((l) => l.row === (m.t < 0.5 ? m.fromRow : m.row));
        if (!lane) return null;
        const x = posCol(m) + 0.5, o = lane.obs.find((ob) => Math.abs(ob.x - x) < KINDS[ob.kind].hit / 2 + YOU);
        return o ? { kind: o.kind, dir: lane.dir } : null;
    }
    // Hit: time slows for a moment, and you are knocked flying the way the thing was going, spinning, coins and stars
    // bursting out of you, under a REKT stamp.
    function die(hit) {
        state = 'dying';
        const x = tileX(posCol(player)), y = groundY(posRow(player));
        death = { at: time, kind: hit.kind, dir: hit.dir, x, y, row: Math.round(posRow(player)) };
        sfx('rekt', hit.kind);
        shake = reduced ? 0 : 1;
        flash = 1;
        for (let i = 0; i < 9; i++) {
            const a = (i / 9) * Math.PI * 2;
            bits.push({ type: 'star', x, y: y - 40, vx: Math.cos(a) * 170, vy: Math.sin(a) * 170 - 60, life: 0.7, spin: Math.random() * 6 });
        }
        for (let i = 0; i < 7; i++) bits.push({ type: 'coin', x, y: y - 40, vx: hit.dir * 60 + (Math.random() - 0.5) * 220, vy: -160 - Math.random() * 180, life: 1.1 });
        puff(x, y - 2, death.row, 10, 50);
    }
    function gameOver() {
        state = 'over';
        if (saved > best) {
            best = saved;
            try { localStorage.setItem(BEST_KEY, String(best)); } catch (e) { /* private mode: the best just isn't kept */ }
        }
        $('overlay-title').textContent = KINDS[death.kind].text;
        $('overlay-text').textContent = (saved === 1 ? '1 friend' : saved + ' friends') + ' made it to the vault.' + (saved && saved >= best ? ' That is your best yet.' : '');
        $('overlay-help').hidden = true;
        $('game-start').textContent = 'Play again';
        $('game-overlay').hidden = false;
        $('game-start').focus({ preventScroll: true });
    }

    function update(dt) {
        // The first moment after a hit plays in slow motion.
        if (death && time - death.at < 0.35) dt *= 0.3;
        time += dt;
        stepLanes(dt);
        shake = Math.max(0, shake - dt * 2.5);
        flash = Math.max(0, flash - dt * 2.5);
        for (const b of bits) {
            b.x += b.vx * dt;
            b.y += b.vy * dt;
            if (b.type === 'coin') b.vy += 520 * dt;
            if (b.type === 'star') { b.vx *= 0.92; b.vy *= 0.92; }
            b.life -= dt;
        }
        bits = bits.filter((b) => b.life > 0);
        if (banner && (banner.t += dt) > 2.4) banner = null;
        if (entering && (entering.t += dt / 0.5) >= 1) {
            entering = null;
            saved++;
            sfx('deliver', saved);
            setLevel(saved, false);
            for (let i = 0; i < 14; i++) bits.push({ type: 'coin', x: W / 2, y: TOP - 10, vx: (Math.random() - 0.5) * 260, vy: -180 - Math.random() * 220, life: 0.9 + Math.random() * 0.4 });
        }
        if (state === 'dying' && time - death.at > DIE) gameOver();
        if (state !== 'play') return;
        for (const m of [player, friend]) {
            if (!m) continue;
            if (m.t < 1) {
                m.t = Math.min(1, m.t + dt / HOP);
                if (m.t >= 1) landed(m);
            } else m.land += dt;
        }
        const hit = hitBy(player);
        if (hit) return die(hit);
        if (player.t >= 1 && queued) {
            const d = queued;
            queued = null;
            move(d);
        }
    }

    function drawDeath() {
        const k = Math.min(1, (time - death.at) / 0.9), up = Math.sin(Math.PI * Math.min(1, k * 1.15)) * 80;
        drawApe(death.x + death.dir * T * 1.7 * (1 - (1 - k) ** 2), death.y, { ...player, t: 1, land: 1 }, { lift: up, spin: death.dir * k * Math.PI * 4, scale: 1 - 0.35 * k, alpha: k > 0.75 ? (1 - k) * 4 : 1, noShadow: true });
    }
    function draw() {
        const dpr = canvas.width / W;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        if (shake) ctx.translate((Math.random() - 0.5) * 12 * shake, (Math.random() - 0.5) * 12 * shake);
        drawBoard();
        if (state === 'loading') return;
        // What stands on each row, drawn top row first so nearer things cover farther ones.
        const items = CROWD.map((c, i) => [CAMP_ROW, () => drawApe(tileX(c), groundY(CAMP_ROW), { set: 1 + ((nextFriend + i) % FRIEND_HUES.length), facing: 'down', t: 1, land: 1, col: c }, { lift: Math.max(0, Math.sin(time * 3 + i * 1.7)) * 4, scale: 0.92, stand: true })]);
        // A friend on your own square (the one who just joined) stands beside you, behind.
        const beside = friend && friend.col === player.col && friend.row === player.row && friend.t >= 1 && player.t >= 1;
        if (friend) items.push([posRow(friend), () => drawApe(tileX(posCol(friend)) - (beside ? T * 0.36 : 0), groundY(posRow(friend)), friend)]);
        if (!death) items.push([posRow(player), () => drawApe(tileX(posCol(player)), groundY(posRow(player)), player)]);
        for (let r = 0; r < ROWS; r++) {
            const lane = lanes.find((l) => l.row === r);
            if (lane) for (const o of lane.obs) drawThing(o, lane);
            for (const b of bits) if (b.type === 'puff' && b.row === r) circle(b.x, b.y - (0.35 - b.life) * 20, 3 + (0.35 - b.life) * 14, 'rgba(207, 200, 234, ' + b.life * 0.6 + ')');
            for (const [row, paint] of items) if (Math.round(row) === r) paint();
        }
        if (entering) {
            const t = ease(entering.t);
            drawApe(entering.x + (W / 2 - entering.x) * t, entering.y + (TOP + T * 0.45 - entering.y) * t, { set: entering.set, facing: 'up', t: entering.t, land: 1, steps: 0, col: 0 }, { scale: 1 - 0.65 * t });
        }
        if (death) drawDeath();
        for (const b of bits) {
            if (b.type === 'coin') {
                ctx.globalAlpha = Math.min(1, b.life * 2);
                circle(b.x, b.y, 7, radial(b.x - 2, b.y - 2, 8, [GOLD_LIGHT, GOLD, GOLD_DARK]));
            } else if (b.type === 'star') {
                ctx.globalAlpha = Math.min(1, b.life * 2.5);
                star(b.x, b.y, 9 * b.life + 4, b.spin > 3 ? GOLD_LIGHT : '#FFFFFF');
            }
            ctx.globalAlpha = 1;
        }
        if (death) {
            const k = time - death.at, pop = Math.min(1, k / 0.18), y = Math.max(TOP + 60, death.y - 90);
            ctx.save();
            ctx.globalAlpha = Math.min(1, (DIE - k) * 4);
            ctx.translate(Math.min(W - 90, Math.max(90, death.x)), y);
            ctx.rotate(-0.14);
            ctx.scale(2.4 - 1.4 * pop, 2.4 - 1.4 * pop);
            ctx.font = '900 46px ui-rounded, system-ui, -apple-system, sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.lineWidth = 7;
            ctx.strokeStyle = '#1A1050';
            ctx.strokeText('REKT', 0, 0);
            ctx.fillStyle = '#FF5A5A';
            ctx.fillText('REKT', 0, 0);
            ctx.restore();
        }
        if (banner) {
            const y = TOP + SAFE_ROW * T + T / 2;
            ctx.globalAlpha = Math.max(0, Math.min(1, banner.t * 4, (2.4 - banner.t) * 3));
            ctx.fillStyle = 'rgba(19, 12, 48, .85)';
            ctx.beginPath();
            ctx.roundRect(W / 2 - 130, y - 20, 260, 40, 20);
            ctx.fill();
            ctx.strokeStyle = 'rgba(212, 175, 55, .7)';
            ctx.lineWidth = 1.5;
            ctx.stroke();
            text(banner.text, W / 2, y + 1, 18, GOLD_LIGHT, 'center');
            ctx.globalAlpha = 1;
        }
        if (flash) {
            ctx.fillStyle = 'rgba(255, 90, 90, ' + flash * 0.25 + ')';
            ctx.fillRect(-20, -20, W + 40, H + 40);
        }
    }

    // ---- size, input, loop ----
    function fit() {
        const dpr = Math.min(window.devicePixelRatio || 1, 2), width = canvas.clientWidth || W;
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(((width * H) / W) * dpr);
    }
    const KEYS = { ArrowUp: 'up', KeyW: 'up', ArrowDown: 'down', KeyS: 'down', ArrowLeft: 'left', KeyA: 'left', ArrowRight: 'right', KeyD: 'right' };
    document.addEventListener('keydown', (e) => {
        const dir = KEYS[e.code];
        if (dir && (state === 'play' || state === 'ready')) {
            e.preventDefault();
            move(dir);
        } else if ((e.code === 'Space' || e.code === 'Enter') && (state === 'ready' || state === 'over') && document.activeElement !== $('game-start')) {
            e.preventDefault();
            start();
        }
    });
    // On a phone, one swipe is one step that way, taken as soon as the finger has gone far enough, not when it lifts.
    let touch = null;
    canvas.addEventListener('touchstart', (e) => { touch = [e.touches[0].clientX, e.touches[0].clientY]; }, { passive: true });
    canvas.addEventListener('touchmove', (e) => {
        if (!touch) return;
        const dx = e.touches[0].clientX - touch[0], dy = e.touches[0].clientY - touch[1];
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 18) return;
        touch = null;
        move(Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up');
    }, { passive: true });
    canvas.addEventListener('touchend', () => { touch = null; });
    $('game-start').addEventListener('click', start);
    // Sound on or off, kept by game-sound.js; the button shows which.
    const showSound = () => { const off = window.gameSound ? window.gameSound.isMuted() : true; $('game-mute').setAttribute('aria-pressed', String(off)); $('game-mute').hidden = !window.gameSound; };
    $('game-mute').addEventListener('click', () => { if (window.gameSound) window.gameSound.setMuted(!window.gameSound.isMuted()); showSound(); });
    showSound();
    window.addEventListener('resize', fit);
    fit();

    let last = 0;
    const tick = (now) => {
        const dt = last ? Math.min(0.05, (now - last) / 1000) : 0;
        last = now;
        if (!document.hidden && state !== 'loading') update(dt);
        draw();
        requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
    const v = '?v=2';
    Promise.all([
        load('ape-stand', 'img/monkey-stand.webp?v=1'),
        ...['front', 'back', 'side'].map((view) => load('walk-' + view, 'img/game/walk-' + view + '.webp' + v, 4)),
        load('bear-walk', 'img/game/bear-walk.webp' + v, 4),
        load('sandwich-walk', 'img/game/sandwich-walk.webp' + v, 4),
        ...['candle', 'bot', 'rug', 'fud-cloud', 'vault-closed', 'vault-open'].map((name) => load(name, 'img/game/' + name + '.webp' + v)),
    ]).then(() => {
        apes.push(apeSet(null), ...FRIEND_HUES.map(apeSet));
        reset();
        state = 'ready';
        $('game-start').disabled = false;
        $('game-start').textContent = 'Start';
    }).catch(() => {
        $('overlay-text').textContent = 'The game could not load. Refresh the page to try again.';
    });
})();
