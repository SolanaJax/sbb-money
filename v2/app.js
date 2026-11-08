// SBB Money lookup, v2. Same data, and the same wallet code (recover.js), as v1. What changed is the page around them:
// feedback while a search runs, a live check of what is typed, results laid out for phones, and Back/Forward between
// searches. Reads public/meta.json and one shard of public/lookup/ for the address entered. The index holds
// no addresses: entries are keyed by SHA-256 of the address (hex; 2 chars pick the shard, the next 30 are the key),
// matching scripts/build-index.js. The protocol list and small helpers are in shared.js, which loads first.
// Everything from the data files is written with textContent, never as HTML.
'use strict';

const button = (cls, text, onClick) => { const b = el('button', cls, text); b.type = 'button'; b.addEventListener('click', onClick); return b; };
const amountText = (n) => n.toLocaleString('en-US', { maximumFractionDigits: n >= 100 ? 2 : 6 });
// A Solana address: base58 (no 0, O, I or l), 32 to 44 characters.
const isAddress = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const shortAddress = (a) => a.slice(0, 6) + '…' + a.slice(-6);
const backedOf = (rows) => rows.reduce((s, r) => s + r[6], 0);
// NFT rows (won at auction, never claimed) have no price: counted, never added to a dollar total.
const nftsOf = (rows) => rows.filter((r) => isNft(r[0])).length;
const nftCount = (n) => plural(Math.round(n), 'NFT', 'NFTs');
// What a wallet's rows come to in one line: dollars, NFTs, or both.
const foundText = (rows) => {
    const nfts = nftsOf(rows);
    return [nfts < rows.length && usd(backedOf(rows)), nfts && nftCount(nfts)].filter(Boolean).join(' + ');
};
const nameOf = (key) => (PROTOCOLS[key] || { name: key }).name;
const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const smooth = () => (reducedMotion() ? 'auto' : 'smooth');
const COOL_FACE = 'img/monkey-cool.webp?v=53baee4f';

let meta = null;
// The added sources' totals and date (meta-extra.json); null where it is missing, and the page works without them.
let metaExtra = null;
async function loadMeta() {
    if (meta) return meta;
    const [r, extra] = await Promise.all([fetch('meta.json', { cache: 'no-cache' }), fetch('meta-extra.json', { cache: 'no-cache' }).then((x) => (x.ok ? x.json() : null)).catch(() => null)]);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    meta = await r.json();
    metaExtra = extra;
    return meta;
}
const checkedOf = (key) => dateText(PROTOCOLS[key] && PROTOCOLS[key].added && metaExtra ? metaExtra.builtAt : meta.checkedAt);

// A figure that counts up from zero the first time it comes into view. Screen readers get only the final figure.
function countUp(value, format) {
    const wrap = el('span');
    const shown = el('span', '', format(value));
    shown.setAttribute('aria-hidden', 'true');
    wrap.append(shown, el('span', 'sr-only', format(value)));
    if (reducedMotion() || !(value > 0) || !('IntersectionObserver' in window)) return wrap;
    shown.textContent = format(0);
    const seen = new IntersectionObserver((entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        seen.disconnect();
        const t0 = performance.now();
        const tick = (t) => {
            const k = Math.max(0, Math.min(1, (t - t0) / 900));
            shown.textContent = format(value * (1 - (1 - k) ** 3));
            if (k < 1) requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    });
    seen.observe(shown);
    return wrap;
}

function copyButton(text) {
    const b = button('small ghost', 'Copy', async () => {
        try {
            await navigator.clipboard.writeText(text);
            b.textContent = 'Copied';
            $('announce').textContent = 'Address copied.';
        } catch (e) {
            b.textContent = 'Could not copy';
        }
        setTimeout(() => { b.textContent = 'Copy'; }, 1600);
    });
    b.setAttribute('aria-label', 'Copy the full address');
    return b;
}

function addressLine(address) {
    const line = el('div', 'addr-line');
    const short = el('span', 'mono show-sm', shortAddress(address));
    short.setAttribute('aria-hidden', 'true');
    line.append(el('span', 'mono hide-sm', address), short, copyButton(address), externalLink('Solscan ↗', 'https://solscan.io/account/' + encodeURIComponent(address)));
    return line;
}

// The figures on either side of the monkey: what can come back and how much of it Jupiter does not show on the left,
// how many wallets and how many places we check (linking to the sources page) on the right.
function renderCoverage(m) {
    const box = $('coverage');
    box.replaceChildren();
    const cell = (value, format, label, cls) => {
        const d = el('div', 'stat ' + cls);
        const v = el('div', 'stat-value');
        v.append(countUp(value, format));
        d.append(v, el('div', 'stat-label', label));
        return d;
    };
    // With the added sources: both totals together, each wallet counted once (worked out in scanner/build-index.js).
    const total = metaExtra ? metaExtra.combined : m;
    const places = cell(Object.keys(PROTOCOLS).length + LIVE_CHECKS.length, count, 'places we check', 'stat-d');
    const all = el('a', 'stat-link', 'See them all');
    all.href = '/sources';
    places.append(all);
    box.append(cell(total.canComeBackUsd, usd, 'could come back', 'stat-a stat-gold'));
    if (total.hiddenUsd) box.append(cell(total.hiddenUsd, usd, 'not shown on Jupiter', 'stat-b'));
    box.append(cell(total.wallets, count, 'wallets with money waiting', 'stat-c'), places);
}
// Saber pools whose Sunny positions this site can withdraw in one step (public/recover.js). Must match the names
// in its POOLS list.
const ONE_STEP_POOLS = ['mSOL-SOL', 'USDT-USDC', 'CASH-USDC'];
const oneStepRow = (r) => r[0] === 'saber' && ONE_STEP_POOLS.some((name) => r[1] === 'LP locked in Sunny — ' + name + ' pool' || r[1] === 'LP held in wallet — ' + name + ' pool' || r[1] === 'LP locked in Sunny (older farm) — ' + name + ' pool');

// Larix pools that can pay out: cash left after Larix's own unpaid fees (7 Nov 2026). The SOL, USDC, USDT, UST and stSOL
// pools have none, so their rows get no button (the planner would only say so).
const LARIX_PAYING_POOLS = /— (mSOL|RAY|SRM|FTT|Ezfg…1tUv|WETH|BTC \(Sollet\)|ETH \(Sollet\)) pool$/;

// Raydium farms this site can withdraw from in one step: the ones whose pool raydium.io no longer lists
// (RAYDIUM_FARMS_GONE in recover.js, by the names the scanner gives them), and the farm records' deposits.
const RAYDIUM_FARMS_GONE = ['RAY/USDT', '8Q6M…fuwD', 'CAVE (4SZj…1V8t)/USDC', 'SCY (SCYf…u36f)/USDC', 'SYP (FnKE…dUmZ)/SOL', 'PRAx…M3xG/USDC', 'PEOPLE (Cobc…PnLA)/USDC', '6F9X…pRtC/USDC', 'LDO (HZRC…332p)/stSOL', 'BTC/stSOL', 'KIN/RAY'];

const hasOneStep = (key, list) => ONE_STEP_ALWAYS.has(key)
    || (key === 'larix' && list.some((r) => LARIX_PAYING_POOLS.test(r[1])))
    || (key === 'hedge' && list.some((r) => !r[5]))
    || (key === 'orca-aquafarm' && list.some((r) => r[6] > 0))
    || (key === 'hubble' && list.some((r) => /stability pool/i.test(r[1])))
    || (key === 'psyoptions' && list.some((r) => !/^Unclaimed PsyFi withdrawal/.test(r[1])))
    || (key === 'dead-lsts' && list.some((r) => !/^(7Sjo…4HsJ|2cWV…Cvxb)$/.test(r[2])))
    || (key === 'auction-house-fees' && list.some((r) => !r[5] && !/Formfunction/.test(r[1])))
    || (key === 'quarry-other' && list.some((r) => /^The Vault farm: VLP |^Quarry farm: /.test(r[1])))
    || (key === 'raydium-farms' && list.some((r) => / Raydium farm ledgers?$/.test(r[1]) || RAYDIUM_FARMS_GONE.some((n) => r[1].startsWith('Raydium farm ' + n + ' LP: ') || r[1].startsWith('Raydium farm ' + n + ': '))))
    || list.some(oneStepRow);

// The wallet code (Solana's library and recover.js) loads once, on the first search: the live checks of marketplace
// deposits and token accounts use it too.
let recoverLoading = null;
function loadRecover() {
    if (window.SbbRecover) return Promise.resolve(window.SbbRecover);
    const script = (src) => new Promise((ok, bad) => {
        const s = document.createElement('script');
        s.src = src; s.onload = ok; s.onerror = () => bad(new Error('could not load ' + src));
        document.head.append(s);
    });
    recoverLoading ||= script('vendor/solana-web3.min.js?v=a759deca').then(() => script('recover.js?v=426dc569')).then(() => window.SbbRecover)
        .catch((e) => { recoverLoading = null; throw e; });
    return recoverLoading;
}

function renderOneStep(card, address, protocol, extra = {}) {
    const box = el('div', 'recover');
    box.append(el('p', '', ONE_STEP_TEXT[protocol]));
    const panel = el('div', 'recover-panel');
    const open = () => {
        start.remove();
        panel.replaceChildren(el('p', 'muted', 'Loading the wallet tools…'));
        loadRecover().then((R) => R.start(panel, address, { protocol, ...extra }))
            .catch((e) => panel.replaceChildren(el('p', 'error', 'Could not load the wallet tools (' + e.message + '). Check your connection and try again.'), button('small', 'Try again', open)));
    };
    const start = button('', 'Get it back with my wallet', open);
    box.append(start, panel);
    card.append(box);
}

// A result card's head: the name, a line under it, and what can come back on the right.
function resultCard(title, amount, metaBits, label = 'can come back') {
    const card = el('article', 'card protocol');
    const head = el('div', 'protocol-head');
    const left = el('div');
    const line = el('div', 'protocol-meta');
    line.append(...metaBits);
    left.append(el('h3', '', title), line);
    const right = el('div', 'protocol-amount');
    right.append(el('strong', '', amount), el('span', '', label));
    head.append(left, right);
    card.append(head);
    return card;
}

// `stack`: on a phone, each row becomes a block with labelled amounts (see table.rows in index.html).
function makeTable(headers, stack) {
    const table = el('table', stack ? 'rows' : '');
    const tr = el('tr');
    headers.forEach((h, i) => tr.append(el('th', i ? 'num' : '', h)));
    const thead = el('thead');
    thead.append(tr);
    const tbody = el('tbody');
    table.append(thead, tbody);
    return [table, tbody];
}
const numCell = (label, text) => { const td = el('td', 'num', text); td.dataset.label = label; return td; };

function howBox(text, links = []) {
    const how = el('div', 'how');
    how.append(el('strong', '', 'How to get it back: '), document.createTextNode(text));
    if (links.length) {
        const row = el('div', 'how-links');
        for (const [label, url] of links) row.append(externalLink(label + ' ↗', url));
        how.append(row);
    }
    return how;
}

function foundBanner(lead, total, tail, compact, format = usd) {
    const found = el('div', compact ? 'found compact' : 'found');
    const big = el('div', 'big');
    big.append(countUp(total, format));
    found.append(el('div', '', lead), big, el('div', '', tail));
    return found;
}

let cardSeq = 0;

// Which money other tools also show. Jupiter's portfolio shows positions in the apps it supports, and cleanup tools
// close accounts, but neither shows money left in old apps or deposits in accounts that hold no tokens. `elsewhere` in
// PROTOCOLS names the tool; a source without it was not shown on Jupiter's portfolio for any sample wallet (the site's
// own sources too, checked with real addresses for them, 2026-11-06).
// `elsewhereRows`: other tools show only the rows whose position matches.
const whereOf = (r) => {
    const info = PROTOCOLS[r[0]] || {};
    return info.elsewhere || (info.elsewhereRows && info.elsewhereRows.test(r[1]) ? 'Jupiter' : '');
};
const elsewhereTag = (where) => (where ? el('span', 'tag tag-elsewhere', 'Also on ' + where) : el('span', 'tag tag-hidden', 'Not on Jupiter'));
const hiddenText = (hidden, total) => (hidden >= total - 0.5 ? "None of it shows on Jupiter's portfolio."
    : !hidden ? 'All of it also shows on Jupiter or another tool, named on each card.'
        : usd(hidden) + " of it does not show on Jupiter's portfolio.");
function elsewhereHead() {
    const head = el('div', 'group-head');
    head.append(el('h3', '', 'Also shown by other tools'), el('p', 'note', "Jupiter's portfolio, or a cleanup tool like Sol Incinerator, shows these too. They are here so everything is in one place."));
    return head;
}

// One address's findings, rendered into `out`. `single`: the only address searched, so the empty state can say more.
function renderAddress(out, rows, address, single) {
    if (!rows || !rows.length) {
        const c = el('div', 'card empty-card');
        if (single) {
            const face = el('img');
            face.src = COOL_FACE; face.alt = ''; face.width = 72; face.height = 72;
            c.append(face);
        }
        const text = el('div');
        text.append(el('p', 'empty', 'Nothing found for this address in the protocols we check.'),
            el('p', 'note', 'We only list positions with at least $1 you can still get back, as of ' + dateText(meta.checkedAt) + '. Other protocols are not covered yet.' + (single ? ' Got other wallets? Paste up to 10 at once.' : '')));
        c.append(text);
        out.append(c);
        return;
    }
    const total = backedOf(rows);
    const paper = rows.reduce((s, r) => s + r[4], 0);
    // One card per protocol, or two where other tools show only some of its rows (Saber).
    const groups = {};
    for (const r of rows) {
        const where = whereOf(r);
        (groups[r[0] + '|' + where] ||= { key: r[0], where, list: [] }).list.push(r);
    }
    // What other tools do not show comes first, then what they do; largest first within each.
    const sorted = Object.values(groups).sort((a, b) => (!!a.where - !!b.where) || (backedOf(b.list) - backedOf(a.list)));
    const hidden = sorted.filter((g) => !g.where).reduce((s, g) => s + backedOf(g.list), 0);
    const protocols = new Set(sorted.filter((g) => !isNft(g.key)).map((g) => g.key)).size;
    const nfts = nftsOf(rows);
    const found = nfts === rows.length
        ? foundBanner('This wallet won', nfts, 'at Metaplex auctions and never claimed ' + (nfts === 1 ? 'it' : 'them') + '.', !single, nftCount)
        : foundBanner('This wallet still has an estimated', total, 'that can come back, in ' + plural(protocols, 'protocol', 'protocols') + '.', !single);
    if (nfts < rows.length) found.append(el('div', 'note', hiddenText(hidden, total)));
    // Added sources count a little-traded token only up to what its market can take (scanner/build-index.js).
    const thin = rows.filter((r) => (r[5] || '').startsWith('Little traded')).reduce((s, r) => s + r[4] - r[6], 0);
    if (paper > total * 1.05 + 1) found.append(el('div', 'note', 'It is owed ' + usd(paper) + ' on paper; the rest '
        + (thin > (paper - total) / 2 ? 'is in tokens too little traded to sell in full.' : 'was lent out by the protocol and is not there in cash.')));
    if (nfts && nfts < rows.length) found.append(el('div', 'note', 'Plus ' + nftCount(nfts) + ' won at Metaplex auctions and never claimed.'));
    // Card ids carry a number per rendering, so two addresses with the same protocol never share one.
    const prefix = 'p' + (++cardSeq) + '-';
    const idOf = (g) => prefix + g.key + (g.where ? '-elsewhere' : '');
    if (sorted.length > 1) {
        const jumps = el('div', 'jumps');
        for (const g of sorted) jumps.append(button('jump', nameOf(g.key) + ' · ' + (isNft(g.key) ? nftCount(g.list.length) : usd(backedOf(g.list))), () => $(idOf(g)).scrollIntoView({ behavior: smooth(), block: 'start' })));
        found.append(jumps);
    }
    out.append(found);
    for (const [i, { key, where, list }] of sorted.entries()) {
        const info = PROTOCOLS[key] || { name: key, what: '', how: '', links: [] };
        // A heading where the second group starts, when there are both.
        if (where && hidden && !(i && sorted[i - 1].where)) out.append(elsewhereHead());
        const oneStep = hasOneStep(key, list);
        const bits = [el('span', '', 'Checked ' + checkedOf(key)), elsewhereTag(where)];
        if (oneStep) bits.push(el('span', 'tag', 'One-step withdrawal'));
        const nft = isNft(key);
        const card = resultCard(info.name, nft ? nftCount(list.length) : usd(backedOf(list)), bits, nft ? 'never claimed' : 'can come back');
        card.id = idOf({ key, where });
        if (info.what) card.append(el('p', 'note', info.what));
        const [table, tbody] = makeTable(['Position', nft ? 'NFT' : 'Amount', 'Can come back'], true);
        for (const [, position, token, amount, value, note, backed] of list) {
            const first = el('td', '', position);
            if (note) first.append(el('div', 'note', note));
            const worth = numCell('Can come back', nft ? 'The NFT itself' : usd(backed));
            if (value > backed * 1.05 + 1) worth.append(el('div', 'note', usd(value) + ' on paper'));
            const tr = el('tr');
            tr.append(first, nft ? numCell('NFT', token) : numCell('Amount', amountText(amount) + ' ' + token), worth);
            tbody.append(tr);
        }
        card.append(table, howBox(info.how, info.links));
        if (oneStep) renderOneStep(card, address, key);
        out.append(card);
    }
}

// Marketplace offer deposits (Metaplex Auction House escrows): plain accounts the index cannot list, so they are read
// live for each searched wallet at every house that takes SOL (public/auction-houses.json, scripts/auction-houses.js).
// They are not counted in the totals. The card appears only when something is found. One search's wallets are checked
// one after another over one connection (2026-11-04: ten at once burst past Helius's per-second limit); a newer search
// (or going back to the start) skips the wallets not read yet.
// `onFound` gets the lamports found, if any. While it checks,
// and after if nothing turns up, it is one short line, the same height either way, so nothing below it moves.
let housesLoading = null;
const escrowSearch = () => ({ rpc: null, queue: Promise.resolve(), seq: searchSeq });
const loadHouses = () => (housesLoading ||= fetch('auction-houses.json').then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    .catch((e) => { housesLoading = null; throw e; }));
const solText = (lamports) => (lamports / 1e9).toLocaleString('en-US', { maximumFractionDigits: 4 }) + ' SOL';
function renderLiveEscrows(out, address, search, onFound = () => {}) {
    const line = el('p', 'muted loading live-line', 'Checking marketplace offer deposits, live…');
    out.append(line);
    const check = search.queue.then(() => Promise.all([loadHouses(), loadRecover()])).then(async ([list, R]) => {
        if (search.seq !== searchSeq) return;
        search.rpc ||= R.makeRpc();
        const found = await R.auctionHouseEscrows(search.rpc, address, list.houses);
        if (!found.length) {
            line.className = 'muted live-line';
            line.textContent = 'No marketplace offer deposits found.';
            return;
        }
        const lamports = found.reduce((x, e) => x + e.lamports, 0);
        const result = resultCard('Marketplace offer deposits', solText(lamports), [el('span', '', 'Checked just now, not counted in the totals'), el('span', 'tag', 'One-step withdrawal')]);
        result.append(el('p', 'note', 'SOL put up for offers on NFT marketplaces built on Metaplex Auction House (OpenSea on Solana among them) and never taken back. It waits in an account in your wallet\'s name until you withdraw it.'));
        const [table, tbody] = makeTable(['Marketplace', 'Amount'], false);
        for (const e of found) {
            const tr = el('tr');
            tr.append(el('td', '', (list.names && list.names[e.house]) || 'Auction House ' + shortAddress(e.house)), el('td', 'num', solText(e.lamports)));
            tbody.append(tr);
        }
        result.append(table, howBox('The button below takes it all back into this wallet. Some services offer to do this for a cut, or send the SOL somewhere else; this page always pays this wallet.'));
        renderOneStep(result, address, 'auction-house', { houses: found.map((e) => e.house) });
        line.replaceWith(result);
        onFound(lamports);
    });
    search.queue = check.catch(() => {});
    check.catch(() => {
        line.className = 'muted live-line';
        line.textContent = 'Could not check marketplace offer deposits just now. Search again to retry.';
    });
}

// More live checks, after the one above on the same connection. Token accounts: an empty one holds rent that closing
// it pays back, and since Solana lowered rent in September 2026, an older one holding tokens has more than it needs,
// and the extra can be taken out while it stays open. NFTs: burning one closes its token, metadata and edition
// accounts and pays back their rent (a simulated burn paid exactly the three, 2026-11-06). Magic Eden's bidding
// escrow: an account in the wallet's name at a known address, so it is found for any wallet, not only those in the
// data. None of these is counted in the totals. Like the line above, it is one line until something turns up.
const TOKEN_PROGRAMS = ['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'];
const TOKEN_METADATA = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
const MAGIC_EDEN = { program: 'M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K', house: 'E8cU1WiRWjanGxmn96ewBgk9vPTcL6AEZ1t6F6fkgUWe' };
const LAMPORTS_ONLY = { dataSlice: { offset: 0, length: 0 } };

// A wallet's token accounts, read once: empty ones, the extra rent in the ones it keeps, and its NFTs.
async function tokenAccounts(rpc, address) {
    const empty = [];
    const kept = [];
    const nfts = [];
    for (const programId of TOKEN_PROGRAMS) {
        const got = await rpc('getTokenAccountsByOwner', [address, { programId }, { encoding: 'jsonParsed' }]);
        for (const a of got.value) {
            // An account the node cannot parse (some newer token accounts) is skipped, not counted.
            const info = a.account.data && a.account.data.parsed && a.account.data.parsed.info;
            if (!info || !info.tokenAmount) continue;
            const entry = { pubkey: a.pubkey, mint: info.mint, lamports: a.account.lamports, space: a.account.space };
            if (info.tokenAmount.amount === '0') empty.push(entry);
            else if (info.tokenAmount.decimals === 0 && info.tokenAmount.amount === '1') nfts.push(entry);
            // Wrapped SOL is excluded: its lamports are the wrapped balance itself, not spare rent.
            else if (info.state !== 'frozen' && !info.isNative) kept.push(entry);
        }
    }
    const minimum = {};
    for (const space of new Set(kept.map((k) => k.space))) minimum[space] = await rpc('getMinimumBalanceForRentExemption', [space]);
    const extra = kept.reduce((s, k) => s + Math.max(0, k.lamports - minimum[k.space]), 0);
    return { empty, extra, kept: kept.filter((k) => k.lamports > minimum[k.space]).length, nfts };
}

// What burning each NFT pays back: its token account and whichever of its metadata, edition and token record
// (programmable NFTs) accounts exist. Tokens with no metadata are not NFTs and are left out. So are NFTs that stand
// for something else, where burning throws that away: any a program signs for (Raydium positions and fee keys, domain
// names) and Orca's positions, signed by a fixed key.
const ORCA_POSITION_AUTHORITY = '3axbTs2z5GBy6usVbNVoqEgZMng3vZvMnAoX29BFfwhr';

async function nftRent(R, rpc, nfts) {
    const { PublicKey } = window.solanaWeb3;
    const program = new PublicKey(TOKEN_METADATA);
    const seed = (s) => new TextEncoder().encode(s);
    const pda = (seeds) => PublicKey.findProgramAddressSync(seeds, program)[0].toBase58();
    const bases = nfts.map((n) => [seed('metadata'), program.toBytes(), new PublicKey(n.mint).toBytes()]);
    const metas = await R.readAccounts(rpc, bases.map(pda), { dataSlice: { offset: 1, length: 32 } });
    const others = await R.readAccounts(rpc, bases.flatMap((base, i) => [pda([...base, seed('edition')]),
        pda([...base, seed('token_record'), new PublicKey(nfts[i].pubkey).toBytes()])]), LAMPORTS_ONLY);
    let count = 0;
    let lamports = 0;
    nfts.forEach((n, i) => {
        const metadata = metas[i];
        if (!metadata) return;
        const authority = Uint8Array.from(atob(metadata.data[0]), (c) => c.charCodeAt(0));
        if (!PublicKey.isOnCurve(authority) || new PublicKey(authority).toBase58() === ORCA_POSITION_AUTHORITY) return;
        const [edition, record] = others.slice(i * 2, i * 2 + 2);
        count++;
        lamports += n.lamports + metadata.lamports + (edition ? edition.lamports : 0) + (record ? record.lamports : 0);
    });
    return { count, lamports };
}

async function magicEdenEscrow(rpc, address) {
    const { PublicKey } = window.solanaWeb3;
    const [escrow] = PublicKey.findProgramAddressSync([new TextEncoder().encode('m2'), new PublicKey(MAGIC_EDEN.house).toBytes(), new PublicKey(address).toBytes()], new PublicKey(MAGIC_EDEN.program));
    const got = await rpc('getAccountInfo', [escrow.toBase58(), { encoding: 'base64', ...LAMPORTS_ONLY }]);
    return got.value ? got.value.lamports : 0;
}

function liveCard(title, lamports, where, text, how, links = []) {
    const card = resultCard(title, solText(lamports), [el('span', '', 'Checked just now, not counted in the totals'), elsewhereTag(where)]);
    card.append(el('p', 'note', text), howBox(how, links));
    return card;
}

// The token lookup needs the site's relay (the public node refuses it); the Magic Eden escrow is one plain read, so it is
// still checked when the token lookup fails.
const TOKENS_FAILED = 'Could not check token accounts and NFTs just now. Search again to retry.';
function renderLiveAccounts(out, address, rows, search, onFound = () => {}) {
    const line = el('p', 'muted loading live-line', 'Checking token accounts, NFTs and Magic Eden escrow, live…');
    out.append(line);
    const check = search.queue.then(() => loadRecover()).then(async (R) => {
        if (search.seq !== searchSeq) return;
        search.rpc ||= R.makeRpc();
        const cards = [];
        const tokens = await tokenAccounts(search.rpc, address).catch(() => null);
        const { empty, extra, kept, nfts } = tokens || { empty: [], extra: 0, kept: 0, nfts: [] };
        const tokenRent = empty.reduce((s, e) => s + e.lamports, 0) + extra;
        if (tokenRent) {
            const parts = [empty.length && plural(empty.length, 'token account', 'token accounts') + ' in this wallet hold no tokens, only rent (' + solText(empty.reduce((s, e) => s + e.lamports, 0)) + '). Closing one pays its rent back.',
                kept && plural(kept, 'account', 'accounts') + ' holding tokens have ' + solText(extra) + ' more rent than they now need, since Solana lowered rent in September 2026. The extra can be taken out and the accounts stay open.'];
            cards.push([liveCard('Token account deposits', tokenRent, "Jupiter's Reclaim SOL", parts.filter(Boolean).join(' '),
                'Jupiter\'s "Reclaim SOL" does both in one go: connect this wallet on Jupiter\'s portfolio page and click "Reclaim" next to Holdings. Sol Incinerator closes empty accounts too. Avoid services that keep a big cut, and never give anyone your recovery phrase to do it.',
                [['Jupiter portfolio', 'https://jup.ag/portfolio'], ['Sol Incinerator', 'https://sol-incinerator.com/']]), tokenRent]);
        }
        if (nfts.length) {
            const burn = await nftRent(R, search.rpc, nfts);
            if (burn.count) {
                cards.push([liveCard('NFT deposits', burn.lamports, 'Sol Incinerator',
                    plural(burn.count, 'NFT', 'NFTs') + ' in this wallet hold rent in their accounts, about ' + solText(burn.lamports / burn.count) + ' each. Burning an NFT closes them and pays it back. Old wallets collect hundreds of NFTs nobody wants, many of them spam.',
                    'Burning destroys the NFT for good, so only burn ones you are sure are worthless: check the floor price first. Position NFTs (Orca, Raydium) and domain names are left out here, since burning one throws away what it holds. Sol Incinerator burns NFTs for a small cut, and some wallets (Phantom, Solflare) can burn them too.',
                    [['Sol Incinerator', 'https://sol-incinerator.com/']]), burn.lamports]);
            }
        }
        if (!rows.some((r) => r[0] === 'magic-eden')) {
            const lamports = await magicEdenEscrow(search.rpc, address);
            const info = PROTOCOLS['magic-eden'];
            if (lamports) cards.push([liveCard(info.name, lamports, info.elsewhere, info.what, info.how, info.links), lamports]);
        }
        if (!tokens) cards.push([el('p', 'muted live-line', TOKENS_FAILED), 0]);
        if (!cards.length) {
            line.className = 'muted live-line';
            line.textContent = 'No token account deposits, NFTs or Magic Eden escrow found.';
            return;
        }
        line.replaceWith(...cards.map(([card]) => card));
        const found = cards.reduce((s, [, l]) => s + l, 0);
        if (found) onFound(found);
    });
    search.queue = check.catch(() => {});
    check.catch(() => {
        line.className = 'muted live-line';
        line.textContent = TOKENS_FAILED;
    });
}

async function addressKey(address) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(address));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    return { shard: hex.slice(0, 2), key: hex.slice(2, 32) };
}

const MAX_ADDRESSES = 10;
const FRIENDS_KEY_PREFIX = 'sbb-friends-v1:';   // must match scripts/friends/build.js
const friendsCache = {};

// Wallets this address has sent to or received from that still have money waiting. Each entry is encrypted
// with a key derived from this address, so only someone who types it can read it (scripts/friends/build.js).
async function friendsFor(address) {
    const { shard: name, key } = await addressKey(address);
    if (!friendsCache[name]) {
        friendsCache[name] = fetch('friends/' + name + '.json').then((r) => (r.ok ? r.json() : {})).catch(() => ({}));
    }
    const shard = await friendsCache[name];
    if (!Object.prototype.hasOwnProperty.call(shard, key)) return [];
    try {
        const [iv, body] = shard[key].split('.').map((s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));
        const raw = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(FRIENDS_KEY_PREFIX + address));
        const k = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
        const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, k, body);
        return JSON.parse(new TextDecoder().decode(plain));
    } catch (e) {
        return [];
    }
}

function renderFriends(out, friends) {
    if (!friends.length) return;
    const card = el('section', 'card friends');
    card.append(el('h2', '', 'Help a friend recover their money'));
    card.append(el('p', '', (friends.length === 1 ? 'You have sent or received funds from a wallet that still has' : 'You have sent or received funds from ' + friends.length + ' wallets that still have') + ' money waiting in an old protocol. Check your transaction history to see if you know who owns ' + (friends.length === 1 ? 'it' : 'them') + ', and let them know.'));
    // A wallet this address sent its first SOL to (scripts/friends/build.js, funders) is usually its own.
    if (friends.some((f) => f[3])) card.append(el('p', '', 'Wallets marked "funded by you" got their very first SOL from this address. A wallet you funded is often one of your own, or belongs to someone close to you.'));
    const list = el('ul', 'friend-list');
    for (const [wallet, protocols, size, funded] of friends) {
        const li = el('li');
        const info = el('div', 'friend-info');
        const a = externalLink(shortAddress(wallet), 'https://solscan.io/account/' + encodeURIComponent(wallet));
        a.className = 'mono';
        a.title = wallet;
        info.append(a, el('span', '', ' · ' + size + ' in ' + protocols.join(', ')));
        if (funded) info.append(el('strong', 'funded', ' · funded by you'));
        const actions = el('div', 'friend-actions');
        actions.append(copyButton(wallet), button('small ghost', 'Check it', () => { setBox(wallet); run(wallet); }));
        li.append(info, actions);
        list.append(li);
    }
    card.append(list);
    card.append(el('p', 'note', 'Just tell them to check their own address at sbb.money. Never send them a link to click or ask them for anything: that is exactly what scammers do, and they will rightly be suspicious.'));
    out.append(card);
}

const shardCache = {};

// One shard, fetched once per page load and shared between addresses. `dir`: lookup/ (the site's data) or
// lookup-extra/ (the added sources, same format).
const loadShard = (dir, name) => {
    const id = dir + name;
    if (!shardCache[id]) {
        shardCache[id] = fetch(dir + name + '.json').then(async (r) => {
            if (r.status === 404) return {};
            if (!r.ok) throw new Error('HTTP ' + r.status);
            return r.json();
        });
        shardCache[id].catch(() => { delete shardCache[id]; });
    }
    return shardCache[id];
};

// One address's rows: the site's own, then the added sources'. If either fails to load, the search shows its error
// rather than "Nothing found". Rows where nothing can come back today (a lending pool with no cash left) are left out:
// they would show as $0, and a card of them is noise. NFT rows have no price (always 0) and are kept.
async function rowsFor(address) {
    const { shard: name, key } = await addressKey(address);
    const [own, extra] = await Promise.all([loadShard('lookup/', name), loadShard('lookup-extra/', name)]);
    const pick = (shard) => (Object.prototype.hasOwnProperty.call(shard, key) ? shard[key] : []);
    return [...pick(own), ...pick(extra)].filter((r) => r[6] >= 0.5 || isNft(r[0]));
}

// Addresses from pasted text: split on spaces, commas, semicolons or new lines; duplicates dropped.
function parseAddresses(text) {
    const parts = [...new Set(text.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))];
    return { valid: parts.filter(isAddress), invalid: parts.filter((s) => !isAddress(s)) };
}

// ---- the search box ----

const NOT_AN_ADDRESS = "That doesn't look like a Solana wallet address. Each one should be 32 to 44 letters and numbers, with no 0, O, I or l.";
const tooMany = (n) => 'You entered ' + n + ' addresses. Check up to ' + MAX_ADDRESSES + ' at a time.';

function showStatus(text, kind = '') {
    const s = $('status');
    s.textContent = text;
    s.className = 'status' + (kind ? ' ' + kind : '');
}

// ---- recovery phrases ----
// A recovery phrase is 12 to 24 words from one list of 2048 (bip39-words.js), and no address is ever one of them. So
// words from the list in the box mean someone is typing or pasting their phrase. Typed: a warning from the third word (the
// sixth next to an address), and the box blurs until it is cleared. Pasted on its own: it never gets into the box, and counts as compromised, since it
// sat on the clipboard; with a sentence around it, it gets the typed warning. Nothing here keeps, logs or sends what was
// typed or pasted.
const BIP39 = new Set(window.BIP39_WORDS || []);
const PHRASE_WARN_AT = 3;
// Next to an address, everyday words from the list are common ("Can you check this one? <address>", "Old main account:
// <address>"), so there it takes half a phrase of nearly only list words.
const PHRASE_WARN_NEAR_ADDRESS = 6;
function phraseWords(text) {
    // Any non-letter splits words ("1. abandon", "#1 abandon", ["abandon",…], abandon-ability), and numbers written before
    // or after a word ("1abandon", "abandon1") drop out. No phrase has an address inside it, so each address ends a run of
    // words and the run with the most words from the list counts: labels next to addresses ("Main: <address>") are often
    // list words.
    let best = { hits: 0, total: 0 }, run = best, address = false, streak = 0, longest = 0;
    for (const t of text.split(/[^a-z0-9]+/i)) {
        if (isAddress(t)) { run = { hits: 0, total: 0 }; address = true; streak = 0; continue; }
        const word = t.toLowerCase().replace(/^\d+|\d+$/g, '');
        if (!word) continue;
        run.total++;
        if (!BIP39.has(word)) { streak = 0; continue; }
        longest = Math.max(longest, ++streak);
        if (++run.hits > best.hits) best = run;
    }
    return { ...best, address, longest };
}
// A whole phrase allows for one mistyped word.
const isFullPhrase = (text) => { const { hits, total } = phraseWords(text); return hits >= 11 && hits >= total * 0.8; };
// 12 list words in a row are a phrase however long the note around them (no run in this repo's own text is longer than 11),
// and so are 11 at 70% or more next to an address too: a phrase with one word mistyped and a short note (no sentence of 11
// or more words in this repo's own text gets there).
const isPhraseStart = (text) => {
    const { hits, total, address, longest } = phraseWords(text);
    if (longest >= 12 || (hits >= 11 && hits >= total * 0.7)) return true;
    return address ? hits >= PHRASE_WARN_NEAR_ADDRESS && hits >= total * 0.8 : hits >= PHRASE_WARN_AT && hits >= total * 0.6;
};
// A private key: 64 bytes in base58 (87 or 88 characters), a key file's list of numbers, or 32 or 64 bytes of hex, quoted
// or labelled too. Like a phrase, it turns the search off (the live site's check, 2026-11-05). Links (anything with a /)
// are left out: a transaction's link (solscan.io/tx/…) holds its signature, which looks the same as a key.
const isKey = (text) => /\[\s*\d{1,3}(\s*,\s*\d{1,3}){31,}\s*\]/.test(text)
    || text.replace(/\S*\/\S*/g, ' ').split(/[^0-9a-z]+/i).some((p) => /^[1-9A-HJ-NP-Za-km-z]{85,90}$/.test(p) || /^(0x)?([0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/.test(p));
const isSecret = (text) => isPhraseStart(text) || isKey(text);
const pastedPhrase = () => $('phrase-pasted').showModal();

// What is in the box, said under it as it is typed or pasted: how many addresses, and what will be skipped.
function describeInput() {
    const text = $('address').value;
    if (!text.trim() || isSecret(text)) return showStatus('');
    const { valid, invalid } = parseAddresses(text);
    if (valid.length > MAX_ADDRESSES) return showStatus(tooMany(valid.length), 'error');
    if (!valid.length) return showStatus(NOT_AN_ADDRESS, 'warn');
    const ready = plural(valid.length, 'address', 'addresses') + ' ready.';
    if (!invalid.length) return showStatus(ready, 'ok');
    showStatus(ready + ' ' + plural(invalid.length, "entry doesn't", "entries don't") + ' look like a Solana address and will be skipped.', 'warn');
}

// The box grows with what is in it, up to about ten lines; Clear and the recovery phrase or key warning follow it too.
function fitBox() {
    const box = $('address');
    const secret = isSecret(box.value);
    $('clear').hidden = !box.value;
    $('phrase-warning').hidden = !secret;
    $('phrase-title').textContent = isPhraseStart(box.value) ? 'This looks like a recovery phrase. Stop typing.' : 'This looks like a private key. Delete it.';
    box.classList.toggle('masked', secret);
    if (secret) showStatus('');
    box.style.height = 'auto';
    box.style.height = Math.min(box.scrollHeight + 2, 320) + 'px';
}
// What was in the box before the latest input, to put back if that input turns out to be a pasted phrase.
let lastValue = '';
const setBox = (text) => { $('address').value = text; lastValue = text; fitBox(); };

const nudge = () => {
    const form = $('search');
    form.classList.remove('shake');
    void form.offsetWidth;
    form.classList.add('shake');
    $('address').focus();
};

// ---- searching ----

// Each search gets a number; a slower, older one that finishes late does not draw over a newer one.
let searchSeq = 0;
let describeTimer = 0;

function setBusy(busy) {
    const go = $('go');
    go.classList.toggle('busy', busy);
    go.querySelector('.label').textContent = busy ? 'Checking…' : 'Search';
    $('result').setAttribute('aria-busy', String(busy));
}

// On a phone the results start under the search box, below the fold: bring them up as soon as a search starts.
// From further down the page (a friend's "Check it", Back), go straight to the top of the results, as a new page
// would, before the old results are swapped out; scrolling there while they shrink makes the page jump about.
function bringIntoView(node) {
    const top = node.getBoundingClientRect().top;
    if (top < 0) node.scrollIntoView({ block: 'start' });
    else if (top > window.innerHeight * 0.45) node.scrollIntoView({ behavior: smooth(), block: 'start' });
}

async function lookupAll(addresses, invalid = []) {
    const seq = ++searchSeq;
    const out = $('result');
    const title = $('results-title');
    const many = addresses.length > 1;
    clearTimeout(describeTimer);
    showStatus('');
    document.body.classList.add('searched');
    setBusy(true);
    title.textContent = many ? 'Checking ' + addresses.length + ' wallets…' : 'Checking…';
    bringIntoView($('results-area'));
    out.replaceChildren(el('div', 'skeleton banner'), el('div', 'skeleton block'), el('div', 'skeleton block'));
    const friendsLoading = Promise.all(addresses.map(friendsFor)).catch(() => []);
    try {
        await loadMeta();
        const results = await Promise.all(addresses.map(async (address) => ({ address, rows: await rowsFor(address) })));
        if (seq !== searchSeq) return;
        const page = document.createDocumentFragment();
        if (invalid.length) {
            const shown = invalid.map((s) => (s.length > 20 ? s.slice(0, 20) + '…' : s)).join(', ');
            page.append(el('p', 'error', 'Skipped ' + plural(invalid.length, 'entry', 'entries') + " that don't look like Solana wallet addresses: " + shown));
        }
        const total = results.reduce((s, r) => s + backedOf(r.rows), 0);
        const nfts = results.reduce((s, r) => s + nftsOf(r.rows), 0);
        if (!many) {
            page.append(addressLine(addresses[0]));
            renderAddress(page, results[0].rows, addresses[0], true);
            const search = escrowSearch();
            renderLiveEscrows(page, addresses[0], search);
            renderLiveAccounts(page, addresses[0], results[0].rows, search);
        } else {
            const withMoney = results.filter((r) => nftsOf(r.rows) < r.rows.length);
            if (withMoney.length) {
                const found = foundBanner('Across ' + results.length + ' addresses, an estimated', total, 'can come back, in ' + withMoney.length + ' of them.');
                if (nfts) found.append(el('div', 'note', 'Plus ' + nftCount(nfts) + ' won at Metaplex auctions and never claimed.'));
                page.append(found);
            } else if (nfts) {
                page.append(foundBanner('These addresses won', nfts, 'at Metaplex auctions and never claimed ' + (nfts === 1 ? 'it' : 'them') + '.', false, nftCount));
            } else {
                const c = el('div', 'card');
                c.append(el('p', 'empty', 'Nothing found for any of these ' + results.length + ' addresses in the protocols we check.'));
                page.append(c);
            }
            // Addresses with money first, largest first; empty ones after, collapsed. One that turns out to have
            // marketplace offer deposits opens up.
            results.sort((x, y) => backedOf(y.rows) - backedOf(x.rows) || nftsOf(y.rows) - nftsOf(x.rows));
            const escrows = escrowSearch();
            for (const { address, rows } of results) {
                const section = el('details', 'address');
                section.open = rows.length > 0;
                const summary = el('summary');
                summary.title = address;
                const amount = el('span', rows.length ? 'sum-amount' : 'sum-amount none', rows.length ? foundText(rows) : 'nothing found');
                summary.append(el('span', 'mono', shortAddress(address)), amount);
                const body = el('div', 'address-body');
                body.append(addressLine(address));
                renderAddress(body, rows, address, false);
                renderLiveEscrows(body, address, escrows, (lamports) => {
                    section.open = true;
                    amount.className = 'sum-amount';
                    amount.textContent = (rows.length ? foundText(rows) + ' + ' : '') + solText(lamports) + ' in offers';
                });
                // Not opening the row: nearly every old wallet has some empty token accounts.
                renderLiveAccounts(body, address, rows, escrows);
                section.append(summary, body);
                page.append(section);
            }
        }
        if (total || nfts) page.append(el('p', 'note', 'Estimates from a snapshot of public blockchain data. If you have withdrawn since the date shown, this will still show the old amount.'));
        out.replaceChildren(page);
        setBusy(false);
        title.textContent = many ? 'Results for ' + addresses.length + ' wallets' : 'Results';
        title.focus({ preventScroll: true });
        $('announce').textContent = total ? 'Found an estimated ' + usd(total) + ' that can come back' + (nfts ? ', plus ' + nftCount(nfts) + ' never claimed.' : '.')
            : nfts ? 'Found ' + nftCount(nfts) + ' won at Metaplex auctions and never claimed.' : 'Nothing found in the protocols we check.';
        // Friends of every searched address, without repeats and without the searched addresses themselves.
        const searched = new Set(addresses);
        const seen = new Set();
        const friends = [];
        for (const list of await friendsLoading) {
            for (const f of list) if (!searched.has(f[0]) && !seen.has(f[0])) { seen.add(f[0]); friends.push(f); }
        }
        if (seq === searchSeq) renderFriends(out, friends);
    } catch (e) {
        if (seq !== searchSeq) return;
        setBusy(false);
        title.textContent = 'Results';
        const c = el('div', 'card');
        c.append(el('p', 'error', 'Could not load the data (' + e.message + '). Check your connection and try again.'), button('small', 'Try again', () => lookupAll(addresses, invalid)));
        out.replaceChildren(c);
    }
}

// Each search gets its own history entry (#address,address), so Back and Forward move between searches and the
// landing page, and a phone's back button does not leave the site.
function run(text) {
    if (isSecret(text)) { fitBox(); nudge(); return; }
    const { valid, invalid } = parseAddresses(text);
    if (!valid.length || valid.length > MAX_ADDRESSES) {
        showStatus(!text.trim() ? 'Paste a Solana wallet address first.' : valid.length ? tooMany(valid.length) : NOT_AN_ADDRESS, 'error');
        nudge();
        return;
    }
    const hash = '#' + valid.join(',');
    if (location.hash !== hash) history.pushState(null, '', hash);
    // Closes a phone's keyboard, so the results have the screen.
    $('address').blur();
    lookupAll(valid, invalid);
}

const hashText = () => { try { return decodeURIComponent(location.hash.slice(1)); } catch (e) { return ''; } };

// The addresses in the URL are the search on screen: on load, and whenever Back or Forward lands on an entry.
function showFromHash() {
    const { valid } = parseAddresses(hashText());
    if (valid.length && valid.length <= MAX_ADDRESSES) {
        setBox(valid.join('\n'));
        lookupAll(valid);
        return;
    }
    searchSeq++;
    setBusy(false);
    document.body.classList.remove('searched');
    $('result').replaceChildren();
}

function newSearch() {
    history.pushState(null, '', location.pathname + location.search);
    showFromHash();
    setBox('');
    showStatus('');
    window.scrollTo({ top: 0, behavior: smooth() });
    $('address').focus({ preventScroll: true });
}

$('search').addEventListener('submit', (e) => {
    e.preventDefault();
    run($('address').value);
});
// Enter searches (Ctrl or Cmd+Enter too, as in v1); Shift+Enter adds a new line.
$('address').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    run($('address').value);
});
$('address').addEventListener('paste', (e) => {
    if (!isFullPhrase(e.clipboardData ? e.clipboardData.getData('text') : '')) return;
    e.preventDefault();
    pastedPhrase();
});
$('address').addEventListener('drop', (e) => {
    if (!isFullPhrase(e.dataTransfer ? e.dataTransfer.getData('text') : '')) return;
    e.preventDefault();
    pastedPhrase();
});
$('address').addEventListener('input', () => {
    const box = $('address');
    // A whole phrase arriving in one go is a paste the paste event did not see (some phone keyboards insert the
    // clipboard as if typed): it goes back out, as a caught paste would never have got in.
    if (isFullPhrase(box.value) && !isPhraseStart(lastValue)) {
        setBox(lastValue);
        pastedPhrase();
        return;
    }
    lastValue = box.value;
    fitBox();
    clearTimeout(describeTimer);
    describeTimer = setTimeout(describeInput, 350);
});
$('clear').addEventListener('click', () => {
    setBox('');
    showStatus('');
    $('address').focus();
});
// Paste is offered only where the browser can read the clipboard on a click.
if (navigator.clipboard && navigator.clipboard.readText) {
    $('paste').hidden = false;
    $('paste').addEventListener('click', async () => {
        let text = '';
        try {
            text = (await navigator.clipboard.readText()).trim();
        } catch (e) {
            showStatus('Could not read the clipboard. Paste into the box instead.', 'warn');
            return;
        }
        if (!text) { showStatus('There is nothing to paste.', 'warn'); return; }
        if (isFullPhrase(text)) { pastedPhrase(); return; }
        const current = $('address').value.trim();
        setBox(current ? current + '\n' + text : text);
        describeInput();
    });
}
$('phrase-clear').addEventListener('click', () => {
    setBox('');
    $('address').focus();
});
$('phrase-ok').addEventListener('click', () => $('phrase-pasted').close());
$('new-search').addEventListener('click', newSearch);
// Back and Forward show the search in the URL from the top of its results, or the top of the page for no search. The
// page places itself: a scroll position the browser puts back while results are still loading lands somewhere random.
history.scrollRestoration = 'manual';
window.addEventListener('popstate', () => {
    showFromHash();
    if (!document.body.classList.contains('searched')) window.scrollTo(0, 0);
});

loadMeta().then(renderCoverage).catch(() => { $('coverage').replaceChildren(el('p', 'error', 'Could not load the protocol list. Refresh the page.')); });
showFromHash();
