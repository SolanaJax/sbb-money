// The sources page: every place the lookup checks (PROTOCOLS and LIVE_CHECKS in shared.js), with what each holds
// across all wallets (allSources in meta-extra.json, written by scanner/build-index.js). Filtering and sorting run in
// the page. Everything from the data files is written with textContent, never as HTML.
'use strict';

// Which group each source is listed under. A source missing here goes under "More".
const GROUPS = [
    ['Order books and trading', ['serum', 'serum-old', 'serum-orders', 'serum-rent', 'openbook-v1', 'drift-v1', '01-exchange', 'audaces', 'jupiter-lo-v1']],
    ['Lending, vaults and yield', ['katana', 'francium', 'larix', 'port', 'friktion', 'jet-v2', 'jet-v1', 'hedge', 'hubble', 'parrot-claims', 'sendit', 'psyoptions', 'armada', 'amulet', 'sandglass', 'ratex']],
    ['Liquidity pools and farms', ['saber', 'orca-aquafarm', 'orca-v1', 'almond', 'cropper', 'crema', 'atrix', 'aldrin', 'token-swap', 'mercurial', 'raydium-farms', 'quarry-other', 'stakepoint', 'orca-whirlpool-idle', 'raydium-clmm-idle', 'meteora-dlmm-idle', 'meteora-damm-v2-idle']],
    ['Staking', ['lido', 'marinade-tickets', 'dead-lsts', 'stake-inactive', 'vote-dead', 'raydium-staking', 'tribeca']],
    ['NFTs', ['metaplex-auction', 'metaplex-nft', 'solanart', 'metaplex-auction-sales', 'metaplex-fixed-price', 'auction-house-fees', 'gem-farm', 'candy-machine', 'magic-eden', 'magic-eden-pools', 'hyperspace', 'magic-eden-launchpad', 'hydra', 'formfunction-editions', 'tensor', 'sharky', 'citrus']],
    ['Trading fees and creator rewards', ['pump-creator-fees', 'meteora-lock-fees', 'raydium-locked-fees', 'raydium-creator-fees', 'launchlab-creator-fees', 'meteora-dbc-fees', 'token-2022-withheld']],
    ['Payments, vesting, DAOs and bridges', ['bonfida-vesting', 'streamflow', 'zebec', 'meanfi', 'realms', 'realms-proposal-deposits', 'wormhole', 'allbridge']],
    ['Games and token launches', ['aurory-staking', 'star-atlas-score', 'star-atlas-atlas-staking', 'star-atlas-polis-locker', 'strata-bonding']],
    ['Account rent', ['program-buffers', 'lookup-tables', 'unused-programs', 'clockwork-threads', 'durable-nonces', 'kamino-farms-rent', 'mango-v4-rent', 'meteora-dlmm-rent', 'meteora-damm-v2-rent', 'orca-whirlpool-rent', 'raydium-clmm-rent']],
    ['Checked live when you search', LIVE_CHECKS.map((c) => c.key)],
];
const LIVE_GROUP = GROUPS[GROUPS.length - 1][0];

// `seen`: whether Jupiter's portfolio (or a cleanup tool) shows it: not at all, for some positions, or all of it.
const SOURCES = [...Object.entries(PROTOCOLS).map(([key, p]) => ({ key, ...p })), ...LIVE_CHECKS.map((c) => ({ ...c, live: true }))].map((s) => ({
    ...s,
    group: (GROUPS.find(([, keys]) => keys.includes(s.key)) || ['More'])[0],
    seen: s.elsewhereRows ? 'partly' : s.elsewhere ? 'shown' : 'hidden',
    oneStep: ONE_STEP_ALWAYS.has(s.key) || s.oneStep ? 'all' : Object.prototype.hasOwnProperty.call(ONE_STEP_TEXT, s.key) ? 'some' : '',
}));

const FILTERS = [
    ['all', 'All', () => true],
    ['hidden', 'Not on Jupiter', (s) => s.seen === 'hidden'],
    ['partly', 'Partly on Jupiter', (s) => s.seen === 'partly'],
    ['shown', 'Also on other tools', (s) => s.seen === 'shown'],
    ['one-step', 'One-step withdrawal', (s) => !!s.oneStep],
];

let totals = {};
// Until the totals arrive, each card shows a stand-in where its figure goes.
let loaded = false;
let filter = 'all';
// The groups the reader opened, kept open when the list is drawn again.
const openGroups = new Set();

// What a source counts towards the order and the group totals. Sources kept out of the headline totals (idle stake is
// mostly institutions parking SOL on purpose) count as nothing, so they do not top their group.
const worth = (s) => (totals[s.key] && !totals[s.key].notInTotals ? totals[s.key].canComeBackUsd : 0);

function seenTag(s) {
    if (s.seen === 'hidden') return el('span', 'tag tag-hidden', 'Not on Jupiter');
    if (s.seen === 'partly') return el('span', 'tag tag-partly', 'Partly on Jupiter');
    return el('span', 'tag tag-elsewhere', 'Also on ' + s.elsewhere);
}

function sourceCard(s) {
    const card = el('article', 'src-card');
    card.id = s.key;
    const t = totals[s.key];
    const amount = el('div', 'src-amount');
    if (s.live) amount.append(el('strong', '', 'Live'), el('span', '', 'checked when you search'));
    // NFTs have no price, so their card shows how many wallets have some waiting.
    else if (t && isNft(s.key)) amount.append(el('strong', '', plural(t.wallets, 'wallet', 'wallets')), el('span', '', 'with NFTs to claim'));
    else if (t) amount.append(el('strong', '', usd(t.canComeBackUsd)), el('span', '', plural(t.wallets, 'wallet', 'wallets')));
    else if (!loaded) amount.append(el('div', 'skeleton bar-amount'));
    const top = el('div', 'src-top');
    top.append(el('h3', '', s.name), amount);
    const tags = el('div', 'src-tags');
    tags.append(seenTag(s));
    if (s.oneStep) tags.append(el('span', 'tag', s.oneStep === 'all' ? 'One-step withdrawal' : 'One-step for some'));
    if (t && t.notInTotals) tags.append(el('span', 'tag tag-quiet', 'Not in the totals'));
    const how = el('details');
    how.append(el('summary', '', 'How to get it back'), el('p', '', s.how));
    if (s.links && s.links.length) {
        const row = el('div', 'how-links');
        for (const [label, url] of s.links) row.append(externalLink(label + ' ↗', url));
        how.append(row);
    }
    card.append(top, tags, el('p', 'what', s.what), how);
    return card;
}

function render() {
    const query = $('filter').value.trim().toLowerCase();
    const test = FILTERS.find(([id]) => id === filter)[2];
    const shown = SOURCES.filter((s) => test(s) && (!query || (s.name + ' ' + s.what).toLowerCase().includes(query)));
    const byName = $('sort').value === 'name';
    const order = byName ? (a, b) => a.name.localeCompare(b.name) : (a, b) => worth(b) - worth(a);
    // Groups with the most money first, the live checks last.
    const groupWorth = (name) => (name === LIVE_GROUP ? -1 : SOURCES.filter((s) => s.group === name).reduce((sum, s) => sum + worth(s), 0));
    const names = [...new Set(SOURCES.map((s) => s.group))].sort((a, b) => groupWorth(b) - groupWorth(a));
    // Every group starts closed; while a search or a filter narrows the list, all that match are open.
    const narrowed = !!query || filter !== 'all';
    const list = $('src-list');
    list.replaceChildren();
    for (const name of names) {
        const members = shown.filter((s) => s.group === name).sort(order);
        if (!members.length) continue;
        const section = el('details', 'src-group');
        section.open = narrowed || openGroups.has(name);
        section.addEventListener('toggle', () => { if (!narrowed) (section.open ? openGroups.add(name) : openGroups.delete(name)); });
        const head = el('summary', 'src-group-head');
        const title = el('div', 'src-group-title');
        const sum = members.reduce((total, s) => total + worth(s), 0);
        title.append(el('h2', '', name), el('span', '', plural(members.length, 'source', 'sources') + (sum ? ' · ' + usd(sum) : '')));
        head.append(title);
        const grid = el('div', 'src-grid');
        grid.append(...members.map(sourceCard));
        section.append(head, grid);
        list.append(section);
    }
    if (!shown.length) list.append(el('p', 'src-empty', 'No source matches that. Try another word, or show all.'));
    $('src-count').textContent = shown.length === SOURCES.length ? 'Showing all ' + SOURCES.length + ' sources.' : 'Showing ' + shown.length + ' of ' + SOURCES.length + ' sources.';
}

function renderPills() {
    const box = $('pills');
    box.replaceChildren();
    for (const [id, label, test] of FILTERS) {
        const b = el('button', 'pill', label);
        b.type = 'button';
        b.setAttribute('aria-pressed', String(id === filter));
        b.append(el('span', 'n', String(SOURCES.filter(test).length)));
        b.addEventListener('click', () => { filter = id; renderPills(); render(); });
        box.append(b);
    }
}

function renderStats(meta, extra) {
    const box = $('src-stats');
    const tile = (value, label, cls = '') => {
        const d = el('div', 'tile ' + cls);
        d.append(el('div', 'stat-value', value), el('div', 'stat-label', label));
        return d;
    };
    if (!extra) {
        box.remove();
        return;
    }
    const c = extra.combined;
    box.replaceChildren(tile(usd(c.canComeBackUsd), 'could come back', 'stat-gold'), tile(usd(c.hiddenUsd), 'not shown on Jupiter'), tile(count(c.wallets), 'wallets with money waiting'));
    if (meta) $('checked').textContent = 'Checked between ' + dateText(meta.checkedAt) + ' and ' + dateText(extra.builtAt) + ', at the prices of the day.';
}

$('src-n').textContent = SOURCES.length;
$('filter').addEventListener('input', render);
$('sort').addEventListener('change', render);
renderPills();
render();
const json = (url) => fetch(url, { cache: 'no-cache' }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
Promise.all([json('meta.json'), json('meta-extra.json')]).then(([meta, extra]) => {
    totals = (extra && extra.allSources) || {};
    loaded = true;
    renderStats(meta, extra);
    render();
    // A link to one source (/sources#hubble) lands on its card once the cards are drawn with their figures.
    const target = location.hash && document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (!target) return;
    const group = target.closest('details.src-group');
    if (group) group.open = true;
    target.classList.add('picked');
    target.scrollIntoView({ block: 'start' });
});
