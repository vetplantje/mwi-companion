// ==UserScript==
// @name         MWI Companion
// @namespace    https://github.com/vetplantje/mwi-companion
// @version      2.1.0
// @description  One helper for Milky Way Idle: profit, sell prices, gear, scrolls, combat XP, ability upgrades, labyrinth, guild shrines and idle characters. Shows information only; everything in the game stays your own tap.
// @homepageURL  https://github.com/vetplantje/mwi-companion
// @updateURL    https://raw.githubusercontent.com/vetplantje/mwi-companion/main/mwi-companion.meta.js
// @downloadURL  https://raw.githubusercontent.com/vetplantje/mwi-companion/main/mwi-companion.user.js
// @match        https://www.milkywayidle.com/*
// @match        https://test.milkywayidle.com/*
// @require      https://cdnjs.cloudflare.com/ajax/libs/lz-string/1.5.0/lz-string.min.js
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ---------- settings you may want to edit ---------- */
  const MARKET_TAX = 0.04;        // seller's tax on normal items
  const COWBELL_TAX = 0.18;       // seller's tax on Bag Of 10 Cowbells
  const MIN_ACTION_SECONDS = 3;   // the game never runs an action faster than this
  const DRINKS_PER_HOUR = 12;     // one drink per slot every 5 minutes
  const THIN = 0.5;               // making more than this share of the hourly trade counts as hard to sell
  const WIDE_GAP = 0.04;          // above this gap between buyers and sellers, just undercutting is not trusted
  const NEW_ITEM_DAYS = 10;       // shorter price history than this counts as a new item

  const HOUR = 3600;
  const COIN = '/items/coin';
  const COWBELL = '/items/cowbell';
  const COWBELL_BAG = '/items/bag_of_10_cowbells';
  const GUILD_TOKEN = '/items/guild_token';
  const INVENTORY = '/item_locations/inventory';
  const COMBAT = '/action_types/combat';
  const SUPPORTED = new Set(['/action_functions/gathering', '/action_functions/production']);
  const SKILLS = ['milking', 'foraging', 'woodcutting', 'cheesesmithing', 'crafting', 'tailoring', 'cooking', 'brewing', 'alchemy', 'enhancing'];

  /* =====================================================================
     1. Calculation. Pure functions, no page access.
     ===================================================================== */

  const slugOf = (hrid) => String(hrid || '').split('/').pop();
  const enhOf = (it) => (it && it.enhancementLevel) || 0;
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
  const buffAmount = (b) => (Number(b.flatBoost) || 0) + (Number(b.ratioBoost) || 0);

  // Order-book price. side: 'ask' or 'bid'. Returns null if nobody is on that side.
  function rawPrice(ctx, hrid, side, enh) {
    enh = enh || 0;
    const live = ctx.books && ctx.books[hrid] && ctx.books[hrid].levels[enh];
    const rec = live || (ctx.market && ctx.market[hrid] && ctx.market[hrid][enh]);
    const v = rec ? Number(side === 'ask' ? rec.a : rec.b) : NaN;
    return v > 0 ? v : null;
  }

  // How many were traded in the last hour of the price file.
  function volumeOf(ctx, hrid, enh) {
    const rec = ctx.market && ctx.market[hrid] && ctx.market[hrid][enh || 0];
    return rec ? Math.max(0, Number(rec.v) || 0) : 0;
  }

  const taxOf = (hrid) => (hrid === COWBELL_BAG ? COWBELL_TAX : MARKET_TAX);

  // Average price of the trades in the last hour of the price file, if there were any.
  function tradePrice(ctx, hrid, enh) {
    const rec = ctx.market && ctx.market[hrid] && ctx.market[hrid][enh || 0];
    return rec && Number(rec.p) > 0 ? Number(rec.p) : null;
  }

  /* Price to expect from your own order. Normally the best offer on your side. When buyers and sellers are
     more than twice apart that offer says little, so recent trades decide, or else the other side. */
  function orderPrice(ctx, hrid, side) {
    const ask = rawPrice(ctx, hrid, 'ask');
    const bid = rawPrice(ctx, hrid, 'bid');
    const own = side === 'ask' ? ask : bid;
    const other = side === 'ask' ? bid : ask;
    if (own == null) return { value: null, approx: false };
    if (other != null && ask <= bid * 2) return { value: own, approx: false };
    const trade = tradePrice(ctx, hrid);
    if (trade != null) return { value: Math.max(bid || 0, Math.min(ask || Infinity, trade)), approx: true };
    return { value: other == null ? own : other, approx: true };
  }

  // What one unit costs you. approx = the price is a guess, because one side is empty or far off.
  function buyPrice(ctx, hrid) {
    if (hrid === COIN) return { value: 1, approx: false };
    const own = ctx.buy === 'order' ? orderPrice(ctx, hrid, 'bid') : { value: rawPrice(ctx, hrid, 'ask'), approx: false };
    if (own.value != null) return own;
    const other = rawPrice(ctx, hrid, ctx.buy === 'order' ? 'ask' : 'bid');
    return { value: other, approx: other != null };
  }

  // What one unit earns you after tax. Unsellable containers count as the average value of their loot.
  function sellPrice(ctx, hrid, depth) {
    depth = depth || 0;
    if (hrid === COIN) return { value: 1, approx: false };
    if (hrid === COWBELL) {
      const bag = sellPrice(ctx, COWBELL_BAG, depth);
      return { value: bag.value == null ? null : bag.value / 10, approx: bag.approx };
    }
    const net = 1 - taxOf(hrid);
    const own = ctx.sell === 'order' ? orderPrice(ctx, hrid, 'ask') : { value: rawPrice(ctx, hrid, 'bid'), approx: false };
    if (own.value != null) return { value: own.value * net, approx: own.approx };
    const loot = ctx.data.openableLootDropMap && ctx.data.openableLootDropMap[hrid];
    if (loot && depth < 3) {
      let sum = 0;
      for (const d of loot) sum += avgDrop(d) * (sellPrice(ctx, d.itemHrid, depth + 1).value || 0);
      return { value: sum, approx: false };
    }
    // Listing with no competition: the best buy offer is the only known price.
    if (ctx.sell === 'order') {
      const bid = rawPrice(ctx, hrid, 'bid');
      if (bid != null) return { value: bid * net, approx: true };
    }
    return { value: null, approx: false };
  }

  function avgDrop(d) {
    const min = Number(d.minCount) || 0;
    const max = Number(d.maxCount) || min;
    return (d.dropRate == null ? 1 : Number(d.dropRate)) * (min + max) / 2;
  }

  // Adds up one buff type across every source (tea, house, gear, community, guild...).
  function buffTotal(ctx, actionType, buffType) {
    let flat = 0;
    let ratio = 0;
    for (const key in ctx.buffs) {
      const list = ctx.buffs[key] && ctx.buffs[key][actionType];
      if (!Array.isArray(list)) continue;
      for (const b of list) {
        if (b && b.typeHrid === buffType) {
          flat += Number(b.flatBoost) || 0;
          ratio += Number(b.ratioBoost) || 0;
        }
      }
    }
    return { flat, ratio, sum: flat + ratio };
  }

  // Gear (Guzzling Pouch) that makes drinks stronger also makes you drink faster.
  function drinkConcentration(data, items) {
    const table = data.enhancementLevelTotalBonusMultiplierTable || [];
    let c = 0;
    for (const it of items) {
      const eq = (data.itemDetailMap[it.itemHrid] || {}).equipmentDetail;
      if (!eq) continue;
      c += ((eq.noncombatStats || {}).drinkConcentration || 0)
        + ((eq.noncombatEnhancementBonuses || {}).drinkConcentration || 0) * (table[enhOf(it)] || 0);
    }
    return c;
  }

  /* ---------- gear and drinks per skill ---------- */

  const GATHERING = /^(milking|foraging|woodcutting)$/;

  // Gear and talisman stats that count for one skill, as { stat: buff type }.
  function statNames(slug) {
    const names = {
      [slug + 'Speed']: 'action_speed', skillingSpeed: 'action_speed',
      [slug + 'Efficiency']: 'efficiency', skillingEfficiency: 'efficiency',
      [slug + 'RareFind']: 'rare_find', skillingRareFind: 'rare_find',
      [slug + 'Experience']: 'wisdom', skillingExperience: 'wisdom',
      skillingEssenceFind: 'essence_find', drinkConcentration: 'drink',
      // These two only count in labyrinth rooms.
      [slug + 'ChallengeSuccess']: 'challenge_success', skillingChallengeSuccess: 'challenge_success',
      skillingChallengeDoubleProgress: 'challenge_double',
    };
    if (GATHERING.test(slug)) names.gatheringQuantity = 'gathering';
    if (slug === 'enhancing') names.enhancingSuccess = 'enhancing_success';
    return names;
  }

  // What one piece of gear does for one skill, as { buff type: bonus }.
  function gearStats(data, hrid, enh, slug) {
    const eq = (data.itemDetailMap[hrid] || {}).equipmentDetail;
    const out = {};
    if (!eq || !eq.noncombatStats) return out;
    const mult = (data.enhancementLevelTotalBonusMultiplierTable || [])[enh || 0] || 0;
    const names = statNames(slug);
    for (const k in names) {
      const v = (Number(eq.noncombatStats[k]) || 0) + (Number((eq.noncombatEnhancementBonuses || {})[k]) || 0) * mult;
      if (v) out[names[k]] = (out[names[k]] || 0) + v;
    }
    return out;
  }

  function gearBuffs(data, items, slug) {
    const sum = {};
    for (const it of items) {
      const st = gearStats(data, it.itemHrid, enhOf(it), slug);
      for (const k in st) if (k !== 'drink') sum[k] = (sum[k] || 0) + st[k];
    }
    return Object.keys(sum).map((k) => ({ typeHrid: '/buff_types/' + k, flatBoost: sum[k], ratioBoost: 0 }));
  }

  /* ---------- talismans ---------- */

  const BELT = '/item_locations/belt';
  // Lines that only talismans have. Of these, only the best copy counts.
  const SPECIAL_LINES = ['abundance', 'conservation', 'epiphany', 'invigoration', 'prosperity'];

  /* The talismans in the belt once a loadout is on. list = every talisman you own.
     A loadout that names none by slot keeps what is in there now; one with only empty slots clears them. */
  function talismansFor(loadout, list) {
    const now = (list || []).filter((t) => t.slotIndex >= 1);
    const slots = Object.entries((loadout && loadout.talismanIdMap) || {});
    if (!slots.length) return now;
    const chosen = slots.filter(([, id]) => id).map(([slot, id]) => {
      const t = list.find((x) => String(x.id) === String(id));
      return t && Object.assign({}, t, { slotIndex: Number(slot) });
    }).filter(Boolean);
    if (!slots.some(([, id]) => id)) return [];
    const taken = (t) => chosen.some((c) => c.id === t.id || c.slotIndex === t.slotIndex);
    return [...now.filter((t) => !taken(t)), ...chosen];
  }

  // What the talismans in this belt do for one skill, as buffs. Each line counts for its grade times the belt's power.
  function talismanBuffs(data, talismans, belt, slug) {
    const eq = belt && (data.itemDetailMap[belt.itemHrid] || {}).equipmentDetail;
    const stats = (eq && eq.combatStats) || {};
    if (!(stats.talismanSlots > 0)) return [];
    const mult = (data.enhancementLevelTotalBonusMultiplierTable || [])[enhOf(belt)] || 0;
    const power = 1 + (stats.talismanPower || 0) + ((eq.combatEnhancementBonuses || {}).talismanPower || 0) * mult;
    const names = statNames(slug);
    for (const s of SPECIAL_LINES) names[s] = s;
    const sum = {};
    for (const t of talismans || []) {
      if (!(t.slotIndex <= stats.talismanSlots)) continue;
      for (const m of t.modifiers || []) {
        const d = (data.talismanModifierDetailMap || {})[m.hrid];
        const v = d && /skilling$/.test(d.talismanTypeHrid) && /noncombat_stat$/.test(d.targetHrid) && (d.gradeValues || [])[m.grade - 1] * power;
        if (!v) continue;
        for (const key of d.keys || []) {
          const k = names[key.charAt(0).toLowerCase() + key.slice(1)];
          if (k) sum[k] = SPECIAL_LINES.includes(k) ? Math.max(sum[k] || 0, v) : (sum[k] || 0) + v;
        }
      }
    }
    return Object.keys(sum).map((k) => ({ typeHrid: '/buff_types/' + k, flatBoost: sum[k], ratioBoost: 0 }));
  }

  function teaBuffs(data, drinks, strength) {
    const out = [];
    for (const hrid of drinks) {
      const c = (data.itemDetailMap[hrid] || {}).consumableDetail;
      for (const b of (c && c.buffs) || []) {
        out.push({ typeHrid: b.typeHrid, flatBoost: (Number(b.flatBoost) || 0) * strength, ratioBoost: (Number(b.ratioBoost) || 0) * strength });
      }
    }
    return out;
  }

  // The saved loadout for a skill: the default one if marked, else the first, else one for all skills.
  function loadoutFor(loadouts, type) {
    const all = Object.values(loadouts || {}).filter(Boolean);
    const pick = (list) => list.find((l) => l.isDefault) || list[0] || null;
    return pick(all.filter((l) => l.actionTypeHrid === type)) || pick(all.filter((l) => !l.actionTypeHrid));
  }

  // Which pieces stay on when a loadout goes on: everything in a slot it leaves empty, except what the hands need free.
  function keptGear(worn, pieces) {
    const at = (loc) => pieces.some((p) => p === '/item_locations/' + loc);
    const kept = {};
    for (const loc in worn || {}) {
      if (pieces.includes(loc)) continue;
      if (/\/(main|off)_hand$/.test(loc) && at('two_hand')) continue;
      if (/\/two_hand$/.test(loc) && (at('main_hand') || at('off_hand'))) continue;
      kept[loc] = worn[loc];
    }
    return kept;
  }

  // Everything you wear with a loadout on, as { location: item }. The game puts on the highest enhanced copy you own.
  function loadoutGear(loadout, worn, bag) {
    const owned = [...Object.values(worn || {}), ...(bag || [])];
    const map = (loadout && loadout.wearableMap) || {};
    const gear = keptGear(worn, Object.keys(map).filter((k) => map[k]));
    for (const [loc, hash] of Object.entries((loadout && loadout.wearableMap) || {})) {
      if (!hash) continue;
      const parts = String(hash).split('::');
      const hrid = parts.find((x) => x.startsWith('/items/'));
      if (!hrid) continue;
      const best = owned.filter((i) => i.itemHrid === hrid).reduce((m, i) => Math.max(m, enhOf(i)), -1);
      gear[loc] = { itemHrid: hrid, enhancementLevel: best >= 0 ? best : Number(parts[parts.length - 1]) || 0 };
    }
    return gear;
  }

  /* Everything that decides how well a character does one skill.
     base = { data, market, books, levels, buffs, drinkSlots, worn, bag, loadouts, buy, sell }.
     gear and drinks may be passed to try something else. */
  function skillContext(base, type, gear, drinks) {
    const { data } = base;
    const slug = slugOf(type);
    const usual = loadoutFor(base.loadouts, type);
    const saved = gear && drinks ? null : usual;
    const worn = gear || (saved ? loadoutGear(saved, base.worn, base.bag) : base.worn);
    const slots = ((base.drinkSlots && base.drinkSlots[type]) || []).map((d) => d && (d.itemHrid || d)).filter(Boolean);
    const fromLoadout = saved ? (saved.drinkItemHrids || []).filter(Boolean) : [];
    const cups = drinks || (fromLoadout.length ? fromLoadout : slots);
    const items = Object.values(worn);
    const drinkExtra = drinkConcentration(data, items);
    const charms = talismanBuffs(data, base.slotted || talismansFor(usual, base.talismans), worn[BELT], slug);
    // Invigoration: a chance that drinks work twice as well, on these two skills.
    const lucky = /^(cooking|brewing)$/.test(slug) ? (charms.find((b) => slugOf(b.typeHrid) === 'invigoration') || { flatBoost: 0 }).flatBoost : 0;
    const buffs = Object.assign({}, base.buffs, {
      equipmentActionTypeBuffsMap: { [type]: [...gearBuffs(data, items, slug), ...charms] },
      consumableActionTypeBuffsMap: { [type]: teaBuffs(data, cups, (1 + drinkExtra) * (1 + lucky)) },
    });
    return Object.assign({}, base, { type, buffs, worn, drinks: cups, drinkExtra, loadout: saved });
  }

  // raw material -> refined material, used by Processing Tea (milk -> cheese, log -> lumber...)
  const processingCache = new WeakMap();
  function processingMap(data) {
    let map = processingCache.get(data);
    if (map) return map;
    map = {};
    for (const a of Object.values(data.actionDetailMap)) {
      if (a.function !== '/action_functions/production' || a.upgradeItemHrid) continue;
      const ins = a.inputItems || [];
      const outs = a.outputItems || [];
      if (ins.length !== 1 || outs.length !== 1) continue;
      if (/(cheese|lumber|fabric)$/.test(outs[0].itemHrid)) {
        map[ins[0].itemHrid] = { itemHrid: outs[0].itemHrid, need: ins[0].count / outs[0].count };
      }
    }
    processingCache.set(data, map);
    return map;
  }

  function effectiveLevel(ctx, type) {
    const slug = slugOf(type);
    const level = ctx.levels['/skills/' + slug];
    const b = buffTotal(ctx, type, '/buff_types/' + slug + '_level');
    return (level || 1) * (1 + b.ratio) + b.flat;
  }

  // Collects income and costs per hour, and remembers which prices were missing or guessed.
  function ledger(ctx) {
    const lines = [], missing = [], notes = [];
    return {
      lines, missing, notes,
      out(kind, hrid, count) {
        if (!(count > 0)) return;
        const p = sellPrice(ctx, hrid);
        if (p.value == null) (kind === 'output' ? missing : notes).push({ hrid, why: 'nosell' });
        else if (p.approx) notes.push({ hrid, why: 'approx' });
        const same = lines.find((l) => l.hrid === hrid && !(l.value < 0));
        const value = p.value == null ? null : count * p.value;
        if (same) { same.count += count; if (value != null) same.value += value; return; }
        lines.push({ kind, hrid, count, value });
      },
      in(kind, hrid, count) {
        if (!(count > 0)) return;
        const p = buyPrice(ctx, hrid);
        if (p.value == null) missing.push({ hrid, why: 'nobuy' });
        else if (p.approx) notes.push({ hrid, why: 'approx' });
        lines.push({ kind, hrid, count, value: p.value == null ? null : -count * p.value });
      },
      total: () => lines.reduce((s, l) => s + (l.value || 0), 0),
    };
  }

  /* How much of the hourly trade you would have to supply, or buy up, to keep going.
     Only the items that matter for the result count. */
  function marketShare(ctx, lines) {
    const out = { share: 0, tight: '' };
    for (const side of [1, -1]) {
      const sum = lines.reduce((s, l) => s + Math.max(0, side * (l.value || 0)), 0);
      for (const l of lines) {
        if (!(side * l.value > 0) || l.hrid === COIN || side * l.value < sum * 0.1) continue;
        if (side > 0 && ctx.data.openableLootDropMap && ctx.data.openableLootDropMap[l.hrid]) continue;
        const x = l.count / Math.max(volumeOf(ctx, l.hrid), 0.01);
        if (x > out.share) { out.share = x; out.tight = side > 0 ? 'sell' : 'buy'; }
      }
    }
    return out;
  }

  // Profit of a gathering or production action. ctx comes from skillContext.
  function computeProfit(ctx, actionHrid) {
    const act = ctx.data.actionDetailMap[actionHrid];
    if (!act || !SUPPORTED.has(act.function)) return null;
    const type = act.type;
    const b = (name) => buffTotal(ctx, type, '/buff_types/' + name);

    const speed = b('action_speed').sum;
    const seconds = Math.max(MIN_ACTION_SECONDS, act.baseTimeCost / 1e9 / (1 + speed));
    const req = act.levelRequirement || { level: 0 };
    const level = ctx.levels[req.skillHrid];
    const eff = level == null ? req.level : effectiveLevel(ctx, type);
    const efficiency = Math.max(0, eff - (req.level + b('action_level').flat)) / 100 + b('efficiency').sum;
    const perHour = 3600 / seconds * (1 + efficiency);
    const book = ledger(ctx);

    if (act.function === '/action_functions/production') {
      const gourmet = b('gourmet').sum;
      for (const o of act.outputItems || []) book.out('output', o.itemHrid, o.count * (1 + gourmet) * perHour);
      // Prosperity: chance to also get the vendor price in coins.
      const paid = /(cheesesmithing|crafting|tailoring)$/.test(type) ? b('prosperity').sum : 0;
      if (paid) for (const o of act.outputItems || []) book.out('bonus', COIN, o.count * (1 + gourmet) * perHour * paid * ((ctx.data.itemDetailMap[o.itemHrid] || {}).sellPrice || 0));
    } else {
      const gathering = b('gathering').sum;
      const processing = Math.min(1, b('processing').sum);
      const refine = processingMap(ctx.data);
      for (const d of act.dropTable || []) {
        const n = avgDrop(d) * (1 + gathering) * (1 + 2 * b('abundance').sum) * perHour; // Abundance: chance of three times as much
        const r = processing > 0 ? refine[d.itemHrid] : null;
        book.out('output', d.itemHrid, r ? n * (1 - processing) : n);
        if (r) book.out('output', r.itemHrid, n * processing / r.need);
      }
    }
    const essence = 1 + b('essence_find').sum;
    const rare = 1 + b('rare_find').sum;
    for (const d of act.essenceDropTable || []) book.out('bonus', d.itemHrid, avgDrop(d) * essence * perHour);
    for (const d of act.rareDropTable || []) book.out('bonus', d.itemHrid, avgDrop(d) * rare * perHour);

    // Artisan Tea saves materials, but not the item being upgraded.
    const artisan = Math.min(1, b('artisan').sum);
    for (const i of act.inputItems || []) book.in('input', i.itemHrid, i.count * (1 - artisan) * perHour);
    if (act.upgradeItemHrid) book.in('input', act.upgradeItemHrid, perHour);
    // Drinks are paid by the hour, not by the action.
    for (const hrid of ctx.drinks) book.in('drink', hrid, DRINKS_PER_HOUR * (1 + ctx.drinkExtra));

    const known = !book.missing.length;
    const total = book.total();
    return {
      hrid: actionHrid, name: act.name, type,
      canDo: level == null || level >= req.level,
      seconds, speed, efficiency, perHour,
      profitPerHour: known ? total : null,
      profitPerAction: known ? total / perHour : null,
      xpPerHour: ((act.experienceGain || {}).value || 0) * (1 + b('wisdom').sum) * (1 + b('epiphany').sum) * perHour,
      ...marketShare(ctx, book.lines),
      lines: book.lines, missing: book.missing, notes: book.notes,
    };
  }

  /* ---------- alchemy ---------- */

  const ALCHEMY = '/action_types/alchemy';
  const ALCHEMY_KINDS = {
    coinify: { base: 0.7, catalyst: '/items/catalyst_of_coinification' },
    decompose: { base: 0.6, catalyst: '/items/catalyst_of_decomposition' },
    transmute: { base: null, catalyst: '/items/catalyst_of_transmutation' },
  };
  const PRIME = '/items/prime_catalyst';

  function computeAlchemy(ctx, kind, hrid, catalyst) {
    const item = ctx.data.itemDetailMap[hrid];
    const d = item && item.alchemyDetail;
    const act = ctx.data.actionDetailMap['/actions/alchemy/' + kind];
    if (!d || !act) return null;
    if (kind === 'coinify' && !d.isCoinifiable) return null;
    if (kind === 'decompose' && !(d.decomposeItems || []).length) return null;
    if (kind === 'transmute' && (!(d.transmuteSuccessRate > 0) || !(d.transmuteDropTable || []).length)) return null;

    const b = (name) => buffTotal(ctx, ALCHEMY, '/buff_types/' + name).sum;
    const need = item.itemLevel || 0;
    const level = effectiveLevel(ctx, ALCHEMY);
    const bulk = d.bulkMultiplier || 1;
    const seconds = Math.max(MIN_ACTION_SECONDS, act.baseTimeCost / 1e9 / (1 + b('action_speed')));
    const efficiency = Math.max(0, level - need) / 100 + b('efficiency');
    const perHour = 3600 / seconds * (1 + efficiency);
    const bonus = !catalyst ? 0 : catalyst === PRIME ? 0.25 : 0.15;
    const penalty = level < need ? 0.9 * (level - need) / need : 0;
    const base = kind === 'transmute' ? d.transmuteSuccessRate : ALCHEMY_KINDS[kind].base;
    const success = Math.min(1, Math.max(0, base * (1 + bonus + penalty + b('alchemy_success'))));
    const wins = perHour * success;

    const book = ledger(ctx);
    if (kind === 'coinify') book.out('output', COIN, (item.sellPrice || 0) * 5 * bulk * wins);
    if (kind === 'decompose') for (const x of d.decomposeItems) book.out('output', x.itemHrid, x.count * bulk * wins);
    if (kind === 'transmute') for (const x of d.transmuteDropTable) book.out('output', x.itemHrid, avgDrop(x) * bulk * wins);
    book.out('bonus', '/items/alchemy_essence', (100 + need) / 1800 * (1 + b('essence_find')) * perHour);
    book.in('input', hrid, bulk * perHour);
    const fee = kind === 'coinify' ? 0 : kind === 'decompose' ? (10 + need) * 5 * bulk : Math.max(50, Math.floor((item.sellPrice || 0) / 5)) * bulk;
    book.in('input', COIN, fee * perHour);
    if (catalyst) book.in('input', catalyst, wins * (1 - Math.min(1, b('conservation')))); // used up on success only
    for (const cup of ctx.drinks) book.in('drink', cup, DRINKS_PER_HOUR * (1 + ctx.drinkExtra));

    // A transmute result nobody buys counts as 0. The item itself must have a price.
    const missing = book.missing.filter((m) => m.why === 'nobuy' || kind !== 'transmute');
    const total = book.total();
    const known = !missing.length;
    const own = buyPrice(ctx, hrid).value || 0;
    return {
      hrid, kind, catalyst: catalyst || null, name: cap(kind) + ' ' + item.name, type: ALCHEMY,
      canDo: true, seconds, efficiency, perHour, success,
      profitPerHour: known ? total : null,
      profitPerAction: known ? total / perHour : null,
      // What one of the item is worth when used this way, for things you already own.
      perItem: known ? total / (perHour * bulk) + own : null,
      itemsPerHour: perHour * bulk,
      xpPerHour: null,
      ...marketShare(ctx, book.lines),
      lines: book.lines, missing, notes: book.notes,
    };
  }

  // The same with whichever catalyst earns most.
  function bestAlchemy(ctx, kind, hrid) {
    let best = null;
    for (const c of [null, ALCHEMY_KINDS[kind].catalyst, PRIME]) {
      const r = computeAlchemy(ctx, kind, hrid, c);
      if (!r) return null;
      if (!best || (r.profitPerHour != null && (best.profitPerHour == null || r.profitPerHour > best.profitPerHour))) best = r;
    }
    return best;
  }

  /* Everything the character can do for coins, best first. */
  function rankMoney(ctxOf, data) {
    const out = [];
    for (const a of Object.values(data.actionDetailMap)) {
      if (!SUPPORTED.has(a.function)) continue;
      const r = computeProfit(ctxOf(a.type), a.hrid);
      if (r && r.canDo && r.profitPerHour != null) out.push(r);
    }
    const alch = ctxOf(ALCHEMY);
    for (const i of Object.values(data.itemDetailMap)) {
      if (!i.alchemyDetail || !rawPrice(alch, i.hrid, 'ask')) continue;
      for (const kind in ALCHEMY_KINDS) {
        const r = bestAlchemy(alch, kind, i.hrid);
        if (r && r.profitPerHour != null) out.push(r);
      }
    }
    return out.sort((x, y) => y.profitPerHour - x.profitPerHour);
  }

  /* ---------- gear upgrades ---------- */

  // One number to improve. target = { type, hrid }; hrid is empty for alchemy and enhancing.
  function goalValue(ctx, target, goal) {
    if (target.hrid) {
      const r = computeProfit(ctx, target.hrid);
      return r && (goal === 'xp' ? r.xpPerHour : r.profitPerHour);
    }
    const b = (name) => buffTotal(ctx, target.type, '/buff_types/' + name).sum;
    if (goal !== 'xp' && slugOf(target.type) === 'enhancing') return 1 + b('enhancing_success');
    const rate = (1 + b('action_speed')) * (1 + b('efficiency'));
    return goal === 'xp' ? rate * (1 + b('wisdom')) * (1 + b('epiphany')) : rate;
  }

  const canWear = (levels, eq) => (eq.levelRequirements || []).every((q) => (levels[q.skillHrid] || 0) >= q.level);

  /* Few people trade a given piece at a given enhancement level, so one listing sets the price. Anyone can
     offer any amount, and there are bids of 8M on hatchets nobody sells below 8B. Real trades happen close
     to the asking price, so a bid only counts as a price when it is near that. */
  const NEAR = 0.8;

  // What a piece costs today. Nothing for sale means no price, whatever people bid for it.
  function gearBuyPrice(ctx, hrid, enh) {
    const ask = rawPrice(ctx, hrid, 'ask', enh);
    if (!ask || ctx.buy !== 'order') return ask;
    const bid = rawPrice(ctx, hrid, 'bid', enh);
    return bid && bid >= ask * NEAR ? Math.min(bid, ask) : ask;
  }

  // Money back for old gear. With no offer at its exact level, uses the best offer at a lower level.
  function gearSellPrice(ctx, it) {
    if (!it) return { value: 0, approx: false };
    const net = 1 - MARKET_TAX;
    const hrid = it.itemHrid;
    const enh = enhOf(it);
    const bid = rawPrice(ctx, hrid, 'bid', enh);
    if (ctx.sell === 'order') {
      // Nobody pays more than what a better copy costs.
      let ask = null;
      for (let e = enh; e <= 20; e++) { const a = rawPrice(ctx, hrid, 'ask', e); if (a && (!ask || a < ask)) ask = a; }
      const trade = tradePrice(ctx, hrid, enh);
      if (ask && ((bid && bid >= ask * 0.5) || (trade && trade >= ask * NEAR))) return { value: ask * net, approx: false };
      if (trade) return { value: (ask ? Math.min(trade, ask) : trade) * net, approx: true };
    }
    if (bid) return { value: bid * net, approx: false };
    let best = 0;
    for (let e = 0; e < enh; e++) best = Math.max(best, rawPrice(ctx, hrid, 'bid', e) || 0);
    return { value: best * net, approx: true };
  }

  /* Tries every wearable item on the market at every listed enhancement level.
     Starts from the best gear the player already owns, worn or in the bag. */
  function findUpgrades(base, target, goal) {
    const { data } = base;
    const slug = slugOf(target.type);
    const start = skillContext(base, target.type);
    const slots = {};
    for (const [hrid, info] of Object.entries(data.itemDetailMap)) {
      const eq = info.equipmentDetail;
      if (!eq || !canWear(base.levels, eq)) continue;
      const st = gearStats(data, hrid, 0, slug);
      delete st.challenge_success;
      delete st.challenge_double;
      if (!Object.keys(st).length) continue;
      const loc = ((data.equipmentTypeDetailMap || {})[eq.type] || {}).itemLocationHrid || eq.type.replace('equipment_types', 'item_locations');
      (slots[loc] = slots[loc] || []).push(hrid);
    }
    const value = (gear) => goalValue(skillContext(base, target.type, gear, start.drinks), target, goal);
    const gear = Object.assign({}, start.worn);
    let now = value(gear);
    if (now == null) return { base: null, wear: [], options: [], loadout: start.loadout };
    const more = (a, b) => a - b > 1e-9 * Math.max(1, Math.abs(b));

    const wear = [];
    const owned = [...base.bag, ...Object.values(base.worn)];
    for (const loc in slots) {
      let pick = null;
      for (const it of owned) {
        if (!slots[loc].includes(it.itemHrid)) continue;
        const v = value(Object.assign({}, gear, { [loc]: it }));
        if (more(v, pick ? pick.v : now)) pick = { it, v };
      }
      if (pick) {
        wear.push({ loc, item: pick.it, gain: pick.v - now });
        gear[loc] = pick.it;
        now = pick.v;
      }
    }

    const options = [];
    for (const loc in slots) {
      // Left out on request: a better pouch does make drinks a bit stronger, but it is not skilling gear people shop for.
      if (loc === '/item_locations/pouch') continue;
      const old = gear[loc];
      // Gear that does nothing for this skill (combat pieces) is swapped, never sold.
      const useful = old && Object.keys(gearStats(data, old.itemHrid, enhOf(old), slug)).length > 0;
      const back = useful ? gearSellPrice(base, old) : { value: 0, approx: false };
      for (const hrid of slots[loc]) {
        const levels = new Set([
          ...Object.keys((base.market && base.market[hrid]) || {}),
          ...Object.keys((base.books && base.books[hrid] && base.books[hrid].levels) || {}),
        ]);
        for (const key of levels) {
          const enh = Number(key);
          const price = gearBuyPrice(base, hrid, enh);
          if (!price) continue;
          const v = value(Object.assign({}, gear, { [loc]: { itemHrid: hrid, enhancementLevel: enh } }));
          if (more(v, now)) options.push({ loc, hrid, enh, price, gain: v - now, old: old || null, back: back.value, backApprox: back.approx, ask: rawPrice(base, hrid, 'ask', enh), bid: rawPrice(base, hrid, 'bid', enh), trade: tradePrice(base, hrid, enh) });
        }
      }
    }
    return { base: now, wear, options, loadout: start.loadout };
  }

  /* Best option per slot, best slot first. Score = coins per unit gained, so for profit it is hours to pay back.
     With opt.by 'gain' the biggest step comes first, whatever it costs. */
  function rankUpgrades(res, opt) {
    const bySlot = {};
    for (const o of res.options) {
      const cost = o.price - (opt.sellOld ? o.back : 0);
      if (opt.coins != null && cost > opt.coins) continue;
      (bySlot[o.loc] = bySlot[o.loc] || []).push(Object.assign({}, o, { cost, score: Math.max(0, cost) / o.gain }));
    }
    const order = opt.by === 'gain' ? (a, b) => b.gain - a.gain || a.cost - b.cost : (a, b) => a.score - b.score || b.gain - a.gain;
    return Object.values(bySlot).map((list) => {
      list.sort(order);
      // Skip choices that cost at least as much and give no more.
      const others = list.slice(1).filter((x) => !list.some((y) => y !== x && y.cost <= x.cost && y.gain > x.gain));
      return Object.assign({}, list[0], { others: others.sort((a, b) => a.cost - b.cost) });
    }).sort(order);
  }

  /* ---------- labyrinth: skilling rooms ---------- */

  const ROOM_SECONDS = 120;
  const LAB_BASE = 0.7; // success rate at equal level, from the in-game guide since December 2026

  // Chance to finish in the time given. Each try does 0, 1 or 2 steps; enhancing drops to 0 on a miss.
  function stepsChance(tries, steps, success, double, resets) {
    let at = new Array(steps + 1).fill(0);
    at[0] = 1;
    for (let i = 0; i < tries; i++) {
      const next = new Array(steps + 1).fill(0);
      next[steps] = at[steps];
      for (let s = 0; s < steps; s++) {
        if (!at[s]) continue;
        next[resets ? 0 : s] += at[s] * (1 - success);
        next[s + 1] += at[s] * success * (1 - double);
        next[Math.min(steps, s + 2)] += at[s] * success * double;
      }
      at = next;
    }
    return at[steps];
  }

  /* lab = { upgrades: {speed, efficiency, success, double}, crates: [hrid], base }.
     ctx comes from skillContext with that skill's loadout. */
  function labSkill(ctx, lab, slug) {
    const type = '/action_types/' + slug;
    const sum = { action_speed: 0, efficiency: 0, gathering: 0, challenge_success: 0, challenge_double: 0, success_rate: 0, labyrinth_double_progress: 0 };
    const own = '/buff_types/' + slug + '_level';
    let level = ctx.levels['/skills/' + slug] || 1;
    const add = (list) => {
      for (const b of list || []) {
        const k = slugOf(b.typeHrid);
        if (b.typeHrid === own) level += buffAmount(b);
        else if (k in sum) sum[k] += buffAmount(b);
        else if (k === slug + '_success') sum.success_rate += buffAmount(b);
      }
    };
    // Drinks and scrolls do not work in there; crates take their place.
    for (const key in ctx.buffs) if (!/^(consumable|personal)/.test(key)) add((ctx.buffs[key] || {})[type]);
    const before = level;
    const crateMap = ctx.data.labyrinthCrateDetailMap || {};
    let gate = ctx.levels['/skills/' + slug] || 1; // the level the skip setting compares with
    for (const c of lab.crates || []) {
      const l = level;
      add(crateMap[c]);
      gate += level - l;
    }
    const up = lab.upgrades;
    return {
      slug, level, gate, houseLevel: before,
      speed: sum.action_speed + up.speed * 0.01,
      efficiency: sum.efficiency + up.efficiency * 0.01,
      success: sum.challenge_success + sum.success_rate + up.success * 0.005,
      double: Math.min(1, sum.challenge_double + sum.labyrinth_double_progress + up.double * 0.01 + (GATHERING.test(slug) ? sum.gathering : 0)),
      base: lab.base || LAB_BASE,
    };
  }

  function labRate(s, room) {
    const gap = s.level - room;
    return Math.min(1, Math.max(0.05, s.base * (1 + (gap >= 0 ? gap * 0.005 : gap * 0.01) + s.success)));
  }

  function labChance(s, room) {
    const rate = labRate(s, room);
    if (s.slug === 'enhancing') {
      return stepsChance(Math.max(1, Math.floor(ROOM_SECONDS / (8 / (1 + s.speed)))), 5, rate, s.double, true);
    }
    const tries = Math.max(1, Math.floor(ROOM_SECONDS / (10 / (1 + s.speed))));
    const steps = Math.ceil(room * 10 / Math.max(1, Math.floor(s.level * (1 + s.efficiency))) - 1e-9);
    return steps > tries * 2 ? 0 : stepsChance(tries, steps, rate, s.double, false);
  }

  // The hardest room level still cleared often enough.
  function labMaxLevel(s, target) {
    let lo = 1, hi = 1200;
    if (labChance(s, lo) < target) return 0;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (labChance(s, mid) >= target) lo = mid; else hi = mid;
    }
    return lo;
  }

  /* ---------- labyrinth: gear ---------- */

  const slotOf = (data, eq) => ((data.equipmentTypeDetailMap || {})[eq.type] || {}).itemLocationHrid || eq.type.replace('equipment_types', 'item_locations');

  // Every enhancement level of a piece that is for sale, as [level, price]. Leaves out levels that a better copy undercuts.
  function gearLadder(ctx, hrid) {
    const levels = new Set([
      ...Object.keys((ctx.market && ctx.market[hrid]) || {}),
      ...Object.keys((ctx.books && ctx.books[hrid] && ctx.books[hrid].levels) || {}),
    ]);
    const out = [];
    let least = Infinity;
    for (const enh of [...levels].map(Number).sort((a, b) => b - a)) {
      const price = gearBuyPrice(ctx, hrid, enh);
      if (!price || price >= least) continue;
      least = price;
      out.unshift([enh, price]);
    }
    return out;
  }

  // What the old piece brings in. Nothing if another loadout still needs it, unless this is a better copy of the same piece.
  function labSale(base, old, hrid, loadoutId) {
    if (!old) return { value: 0, approx: false };
    const needed = old.itemHrid !== hrid && Object.values(base.loadouts || {}).some((l) => l && String(l.id) !== String(loadoutId)
      && Object.values(l.wearableMap || {}).some((h) => String(h).split('::').includes(old.itemHrid)));
    return needed ? { value: 0, approx: false, needed: true } : gearSellPrice(base, old);
  }

  // One possible purchase, in the form rankUpgrades reads. gain = room levels, averaged over the rooms the loadout is used for.
  function labOption(base, loc, hrid, enh, price, gain, by, old, loadoutId) {
    const sale = labSale(base, old, hrid, loadoutId);
    return { loc, hrid, enh, price, gain, by, old: old || null, back: sale.value, backApprox: sale.approx, needed: Boolean(sale.needed), ask: rawPrice(base, hrid, 'ask', enh), bid: rawPrice(base, hrid, 'bid', enh), trade: tradePrice(base, hrid, enh) };
  }

  /* Skilling rooms that share a loadout. rooms = [{ slug, gear, slotted }].
     Tries every piece on the market and in the bag, and counts the room levels gained. */
  function labSkillGear(base, lab, target, rooms, loadoutId) {
    const { data } = base;
    const memo = new Map();
    const reach = (room, gear) => {
      const s = labSkill(skillContext(Object.assign({}, base, { slotted: room.slotted }), '/action_types/' + room.slug, gear, []), lab, room.slug);
      const key = [room.slug, s.level, s.speed, s.efficiency, s.success, s.double].join('|');
      if (!memo.has(key)) memo.set(key, labMaxLevel(s, target));
      return memo.get(key);
    };
    const now = rooms.map((r) => reach(r, r.gear));
    const gain = (loc, it) => rooms.map((r, i) => reach(r, Object.assign({}, r.gear, { [loc]: it })) - now[i]);
    const avg = (by) => by.reduce((a, b) => a + b, 0) / by.length;
    const useful = ['action_speed', 'efficiency', 'gathering', 'challenge_success', 'challenge_double'];
    const owned = [...base.bag, ...Object.values(base.worn)];
    const options = [];
    const wear = [];
    for (const [hrid, info] of Object.entries(data.itemDetailMap)) {
      const eq = info.equipmentDetail;
      if (!eq || !canWear(base.levels, eq)) continue;
      const loc = slotOf(data, eq);
      if (loc !== BELT && !rooms.some((r) => { const st = gearStats(data, hrid, 1, r.slug); return useful.some((k) => st[k]); })) continue;
      const old = rooms[0].gear[loc];
      const same = old && old.itemHrid === hrid;
      const best = same ? -1 : owned.filter((i) => i.itemHrid === hrid).reduce((m, i) => Math.max(m, enhOf(i)), -1);
      if (best >= 0) {
        const item = { itemHrid: hrid, enhancementLevel: best };
        const by = gain(loc, item);
        if (avg(by) > 0) wear.push({ loc, item, gain: avg(by), by });
      }
      for (const [enh, price] of gearLadder(base, hrid)) {
        if (enh <= (same ? enhOf(old) : best)) continue;
        const by = gain(loc, { itemHrid: hrid, enhancementLevel: enh });
        if (avg(by) >= 0.5) options.push(labOption(base, loc, hrid, enh, price, avg(by), by, old, loadoutId));
      }
    }
    const mine = bestPerSlot(wear);
    return { now, options: pastOwned(base, options, mine, 0.5, loadoutId), wear: mine };
  }

  // Where you already own something better, count only what a purchase adds on top of that.
  function pastOwned(base, options, wear, min, loadoutId) {
    return options.map((o) => {
      const w = wear.find((x) => x.loc === o.loc);
      return w ? labOption(base, o.loc, o.hrid, o.enh, o.price, o.gain - w.gain, o.by.map((x, i) => x - w.by[i]), w.item, loadoutId) : o;
    }).filter((o) => o.gain >= min);
  }

  const bestPerSlot = (wear) => wear.sort((a, b) => b.gain - a.gain).filter((w, i, all) => all.findIndex((x) => x.loc === w.loc) === i);

  // These do nothing in a fight in there: food, drinks, XP and loot.
  const NO_FIGHT = /Experience$|RareFind$|Drop|^food|^drink|Training$|^threat$|^taskDamage$|^combatStyleHrids$|^damageType$/;

  /* Pieces worth simulating for a combat loadout. A weapon must use the same combat style, and stay in the same hands. */
  function combatGear(base, player, loadoutId, sellOld) {
    const { data } = base;
    const worn = player.equipment;
    const style = (hrid) => (((data.itemDetailMap[hrid].equipmentDetail || {}).combatStats || {}).combatStyleHrids || []).join();
    const owned = [...base.bag, ...Object.values(base.worn)];
    const items = [];
    for (const [hrid, info] of Object.entries(data.itemDetailMap)) {
      const eq = info.equipmentDetail;
      if (!eq || !canWear(base.levels, eq)) continue;
      if (!Object.keys(Object.assign({}, eq.combatStats, eq.combatEnhancementBonuses)).some((k) => !NO_FIGHT.test(k))) continue;
      const now = worn[eq.type];
      if (/\/(main|two)_hand$/.test(eq.type) && (!now || style(now.hrid) !== style(hrid))) continue;
      if (/\/off_hand$/.test(eq.type) && worn['/equipment_types/two_hand']) continue;
      const same = now && now.hrid === hrid;
      const best = same ? -1 : owned.filter((i) => i.itemHrid === hrid).reduce((m, i) => Math.max(m, enhOf(i)), -1);
      if (best >= 0) items.push({ hrid, type: eq.type, own: true, levels: [[best, 0]] });
      const old = now && { itemHrid: now.hrid, enhancementLevel: now.enhancementLevel };
      const back = sellOld ? labSale(base, old, hrid, loadoutId).value : 0;
      const levels = gearLadder(base, hrid).filter((l) => l[0] > (same ? now.enhancementLevel : best)).map(([enh, price]) => [enh, Math.max(0, price - back)]);
      if (levels.length) items.push({ hrid, type: eq.type, own: false, levels });
    }
    return items;
  }

  /* Turns what the simulation found into purchases at today's prices. Enhancement adds to stats in a straight
     line, so levels between two simulated ones are read off that line. */
  function combatOptions(base, row, player, loadoutId) {
    const { data } = base;
    const table = data.enhancementLevelTotalBonusMultiplierTable || [];
    const options = [];
    const wear = [];
    for (const it of row.items) {
      const { pts } = it;
      const loc = slotOf(data, data.itemDetailMap[it.hrid].equipmentDetail);
      const now = player.equipment[it.type];
      const old = now && { itemHrid: now.hrid, enhancementLevel: now.enhancementLevel };
      const sure = (p) => p.avg >= 1 && p.avg > 2 * p.err;
      if (it.own) {
        if (sure(pts[0])) wear.push({ loc, item: { itemHrid: it.hrid, enhancementLevel: pts[0].enh }, gain: pts[0].avg, by: pts[0].by });
        continue;
      }
      for (const [enh, price] of gearLadder(base, it.hrid)) {
        const a = [...pts].reverse().find((p) => p.enh <= enh);
        const b = pts.find((p) => p.enh >= enh);
        if (!a || !b) continue;
        const f = a === b ? 0 : (table[enh] - table[a.enh]) / (table[b.enh] - table[a.enh]);
        const mix = (x, y) => x + (y - x) * f;
        const p = { avg: mix(a.avg, b.avg), err: mix(a.err, b.err), by: a.by.map((x, i) => mix(x, b.by[i])) };
        if (sure(p)) options.push(labOption(base, loc, it.hrid, enh, price, p.avg, p.by, old, loadoutId));
      }
    }
    const mine = bestPerSlot(wear);
    return { options: pastOwned(base, options, mine, 1, loadoutId), wear: mine };
  }

  function combatLevel(l) {
    const g = (k) => l['/skills/' + k] || 1;
    const styles = [g('melee'), g('ranged'), g('magic')];
    return 0.1 * (g('stamina') + g('intelligence') + g('attack') + g('defense') + Math.max(...styles))
      + 0.5 * Math.max(g('attack'), g('defense'), ...styles);
  }

  /* ---------- guild shrines ---------- */

  // Items that turn into a guild credit, cheapest first. price = coins per credit.
  function creditSources(ctx, credit) {
    const out = [];
    for (const i of Object.values(ctx.data.itemDetailMap)) {
      for (const c of i.guildCreditConversions || []) {
        if (c.creditItemHrid !== credit || !(c.itemCount > 0) || !(c.creditCount > 0)) continue;
        const each = c.itemCount / c.creditCount;
        const ask = rawPrice(ctx, i.hrid, 'ask');
        out.push({ hrid: i.hrid, each, price: ask ? ask * each : null });
      }
    }
    return out;
  }

  // What buying n costs. When the item's listings have been seen, counts through them.
  function costOf(ctx, hrid, n) {
    const book = ctx.books && ctx.books[hrid] && ctx.books[hrid].levels[0];
    const ask = rawPrice(ctx, hrid, 'ask');
    if (!ask) return null;
    if (!book || !(book.asks || []).length) return { coins: ask * n, seen: false, enough: true };
    let left = n, coins = 0, last = ask;
    for (const a of [...book.asks].sort((x, y) => x.price - y.price)) {
      const take = Math.min(left, a.quantity);
      coins += take * a.price;
      left -= take;
      last = a.price;
      if (!left) break;
    }
    return { coins: coins + left * last, seen: true, enough: !left };
  }

  // Items to buy for `need` credits, cheapest first, from market listings alone.
  function creditOffers(ctx, credit, need) {
    return creditSources(ctx, credit).filter((s) => s.price).map((s) => {
      const items = Math.ceil(Math.max(1, need) * s.each - 1e-9);
      const c = costOf(ctx, s.hrid, items);
      return { hrid: s.hrid, items, coins: c.coins, seen: c.seen, enough: c.enough, each: s.each, perCredit: c.coins / Math.max(1, need), hours: items / Math.max(volumeOf(ctx, s.hrid), 0.01) };
    }).sort((a, b) => a.coins - b.coins);
  }

  /* Cheapest way to get `need` credits. Things you own cost what selling them would bring in.
     tokens = guild tokens that may be used for this; they cost nothing here because they cannot be sold. */
  function creditPlan(ctx, sources, need, stock, keep, tokens) {
    let offers = [];
    for (const s of sources) {
      const token = s.hrid === GUILD_TOKEN;
      const gear = (ctx.data.itemDetailMap[s.hrid] || {}).equipmentDetail; // your own gear may be in use
      const have = token ? tokens : gear ? 0 : (stock[s.hrid] || 0) - keep;
      const max = Math.floor(have / s.each + 1e-9);
      if (max > 0) offers.push({ hrid: s.hrid, own: true, max, unit: token ? 0 : sellPrice(Object.assign({}, ctx, { sell: 'instant' }), s.hrid).value || 0, each: s.each });
      if (s.price && !ctx.iron) offers.push({ hrid: s.hrid, own: false, max: Infinity, unit: s.price / s.each, each: s.each });
    }
    const steps = [];
    let left = need, coins = 0, worth = 0;
    while (left > 0 && offers.length) {
      let best = null;
      for (const o of offers) {
        const credits = Math.min(left, o.max);
        const items = Math.ceil(credits * o.each - 1e-9); // whole items only
        const cost = o.own ? items * o.unit : costOf(ctx, o.hrid, items).coins;
        if (!best || cost / credits < best.cost / best.credits) best = { o, credits, items, cost };
      }
      steps.push({ hrid: best.o.hrid, own: best.o.own, credits: best.credits, items: best.items, hours: best.o.own ? 0 : best.items / Math.max(volumeOf(ctx, best.o.hrid), 0.01) });
      if (best.o.own) worth += best.cost; else coins += best.cost;
      left -= best.credits;
      offers = offers.filter((o) => o !== best.o);
    }
    return { steps, coins, worth, short: Math.max(0, left) };
  }

  /* p = { owned: {buff: level}, shrines: {shrine: level}, stock: {item: count}, keep } */
  function shrinePlan(ctx, p) {
    const out = [];
    const cache = {};
    for (const b of Object.values(ctx.data.guildBuffDetailMap || {})) {
      const level = p.owned[b.hrid] || 0;
      const next = (b.levelCosts || {})[level + 1];
      const max = p.shrines[b.shrineHrid];
      const row = { hrid: b.hrid, shrine: slugOf(b.shrineHrid), combat: b.isCombat, level, max: max == null ? null : max, buffs: b.buffs || [], maxed: !next, capped: max != null && level >= max };
      if (next) {
        const tokens = p.stock[GUILD_TOKEN] || 0;
        row.tokens = { need: next.guildTokenCost || 0, have: tokens };
        const sources = (credit) => cache[credit] || (cache[credit] = creditSources(ctx, credit));
        const dearest = (credit) => Math.min(...sources(credit).map((s) => s.price || Infinity));
        let spareTokens = Math.max(0, tokens - row.tokens.need);
        row.costs = (next.creditCosts || []).map((c) => ({ hrid: c.itemHrid, need: c.count, have: p.stock[c.itemHrid] || 0, miss: Math.max(0, c.count - (p.stock[c.itemHrid] || 0)), plan: null }));
        // Spare guild tokens go to the most expensive credit first.
        for (const c of row.costs.filter((x) => x.miss).sort((x, y) => dearest(y.hrid) - dearest(x.hrid))) {
          c.plan = creditPlan(ctx, sources(c.hrid), c.miss, p.stock, p.keep, spareTokens);
          spareTokens = 0;
        }
        row.coins = row.costs.reduce((s, c) => s + (c.plan ? c.plan.coins : 0), 0);
        row.worth = row.costs.reduce((s, c) => s + (c.plan ? c.plan.worth : 0), 0);
        row.short = row.costs.some((c) => c.plan && c.plan.short);
        row.tokensShort = Math.max(0, row.tokens.need - tokens);
        row.ready = !row.capped && !row.tokensShort && row.costs.every((c) => !c.miss);
      }
      out.push(row);
    }
    return out;
  }

  // The skill context with extra buffs on top, such as one more shrine level.
  function withBuffs(ctx, buffs) {
    return Object.assign({}, ctx, { buffs: Object.assign({}, ctx.buffs, { extra: { [ctx.type]: buffs } }) });
  }

  /* ---------- labyrinth scrolls ---------- */

  // Scrolls and what each one does: [{ hrid, buff, works(type) }].
  function scrollList(data) {
    const out = [];
    for (const i of Object.values(data.itemDetailMap)) {
      const t = i.scrollDetail && (data.personalBuffTypeDetailMap || {})[i.scrollDetail.personalBuffTypeHrid];
      if (t && t.buff) out.push({ hrid: i.hrid, slug: slugOf(t.hrid), buff: t.buff, works: (type) => Boolean((t.usableInActionTypeMap || {})[type]) });
    }
    return out;
  }

  const LAB_TOKEN = '/items/labyrinth_token';

  // What the Labyrinth Shop sells for tokens: [{ hrid, cost, count, kind }]. Scrolls are used, capes are worn, the rest can be sold.
  function tokenShop(data) {
    const scrolls = new Set(scrollList(data).map((s) => s.hrid));
    return Object.values(data.labyrinthShopItemDetailMap || {})
      .filter((x) => x.cost && x.cost.itemHrid === LAB_TOKEN && x.cost.count > 0 && data.itemDetailMap[x.itemHrid])
      .map((x) => ({ hrid: x.itemHrid, cost: x.cost.count, count: x.outputCount || 1, kind: scrolls.has(x.itemHrid) ? 'scroll' : data.itemDetailMap[x.itemHrid].equipmentDetail ? 'gear' : 'sell' }));
  }

  // What a piece adds per hour to one action, on top of the loadout for it. Null if it does not help or cannot be worn.
  function pieceGain(base, hrid, what) {
    const eq = base.data.itemDetailMap[hrid].equipmentDetail;
    if (!canWear(base.levels, eq) || !Object.keys(gearStats(base.data, hrid, 0, slugOf(what.type))).length) return null;
    const start = withoutScrolls(skillContext(base, what.type));
    const swap = withoutScrolls(skillContext(base, what.type, Object.assign({}, start.worn, { [slotOf(base.data, eq)]: { itemHrid: hrid, enhancementLevel: 0 } }), start.drinks));
    const before = profitWith(start, what, []);
    const after = profitWith(swap, what, []);
    if (!before || !after) return null;
    const diff = (k) => (before[k] == null || after[k] == null ? 0 : after[k] - before[k]);
    return { coins: diff('profitPerHour'), xp: diff('xpPerHour') };
  }

  // The same context without scrolls that happen to be running, so with and without can be compared.
  function withoutScrolls(ctx) {
    return Object.assign({}, ctx, { buffs: Object.fromEntries(Object.entries(ctx.buffs).filter(([k]) => !/^personal/.test(k))) });
  }

  // One action, with extra buffs. what = { type, hrid, kind } where kind is an alchemy action on item hrid.
  function profitWith(ctx, what, buffs) {
    const c = buffs.length ? withBuffs(ctx, buffs) : ctx;
    return what.kind ? bestAlchemy(c, what.kind, what.hrid) : computeProfit(c, what.hrid);
  }

  /* What the monsters killed in an hour drop, in coins. row comes from the combat engine.
     more = { quantity, rare }: extra drop quantity and rare find on top. */
  function lootValue(ctx, row, more) {
    const { quantity = 0, rare = 0 } = more || {};
    let sum = 0;
    for (const [hrid, kills] of Object.entries(row.kills || {})) {
      const m = ctx.data.combatMonsterDetailMap[hrid] || {};
      const tier = row.tier || 0;
      const add = (d, chance) => {
        const each = d.itemHrid === COIN ? 1 : sellPrice(ctx, d.itemHrid).value || 0;
        sum += kills * chance * ((d.minCount + d.maxCount) / 2) * (1 + row.loot.extra + quantity) * each;
      };
      for (const d of m.dropTable || []) {
        if ((d.minDifficultyTier || 0) > tier) continue;
        const base = Math.min(1, (1 + 0.2 * tier) * ((d.dropRate || 0) + (d.dropRatePerDifficultyTier || 0) * tier));
        if (base > 0) add(d, Math.min(1, base * row.loot.rate));
      }
      for (const d of m.rareDropTable || []) if (!((d.minDifficultyTier || 0) > tier)) add(d, (d.dropRate || 0) * (row.loot.rare + rare));
    }
    return sum;
  }

  /* ---------- when a queue runs out ---------- */

  /* actions: the character's queue. Returns { hours, exact }; hours is Infinity when it never ends by itself. */
  function queueHours(actions, ctxOf, stock) {
    let hours = 0;
    let exact = true;
    for (const a of actions) {
      const act = ctxOf('').data.actionDetailMap[a.actionHrid];
      const left = a.hasMaxCount ? Math.max(0, (a.maxCount || 0) - (a.currentCount || 0)) : Infinity;
      if (!act) { exact = false; continue; }
      if (act.type === ALCHEMY) {
        const parts = String(a.primaryItemHash || '').split('::');
        const item = ctxOf('').data.itemDetailMap[parts.find((x) => x.startsWith('/items/'))];
        const kind = slugOf(a.actionHrid);
        const r = item && ALCHEMY_KINDS[kind] && computeAlchemy(ctxOf(ALCHEMY), kind, item.hrid, null);
        if (!r) { exact = false; continue; }
        const batches = Math.floor((stock[item.hrid] || 0) / ((item.alchemyDetail || {}).bulkMultiplier || 1));
        hours += Math.min(left, batches) / r.perHour;
        continue;
      }
      const r = SUPPORTED.has(act.function) ? computeProfit(ctxOf(act.type), act.hrid) : null;
      if (!r) {
        if (left === Infinity && act.type === COMBAT) return { hours: Infinity, exact };
        exact = false; // enhancing, dungeons and the labyrinth end at an unknown time
        continue;
      }
      let n = left;
      if (act.function === '/action_functions/production') {
        const saved = 1 - Math.min(1, buffTotal(ctxOf(act.type), act.type, '/buff_types/artisan').sum);
        for (const i of act.inputItems || []) if (i.itemHrid !== COIN) n = Math.min(n, (stock[i.itemHrid] || 0) / Math.max(0.01, i.count * saved));
        if (act.upgradeItemHrid) n = Math.min(n, stock[act.upgradeItemHrid] || 0);
      }
      if (n === Infinity) return { hours: Infinity, exact };
      hours += n / r.perHour;
    }
    return { hours, exact };
  }

  /* ---------- selling: a good price for an item ---------- */

  // The market only accepts certain price steps. Table checked against 28,000 real prices.
  const STEPS = [[7500, 30], [6000, 25], [4800, 20], [3600, 16], [3000, 12], [2400, 10], [1800, 8], [1500, 6], [1200, 5], [900, 4]];
  function stepOf(price) {
    if (price < 900) return price < 400 ? 1 : 2;
    let scale = 1;
    while (price / scale >= 9000) scale *= 10;
    return STEPS.find((s) => price / scale >= s[0])[1] * scale;
  }
  const roundDown = (x) => { const s = stepOf(x); return Math.floor(x / s + 1e-9) * s; };
  const stepAbove = (x) => { const s = stepOf(x); return (Math.floor(x / s + 1e-9) + 1) * s; };
  const stepBelow = (x) => { const s = stepOf(x - 1); return Math.floor((x - 1) / s + 1e-9) * s; };

  const pos = (x) => { const n = Number(x); return n > 0 && isFinite(n) ? n : null; };
  const midOf = (r) => (r.a && r.b ? Math.sqrt(r.a * r.b) : r.p || r.a || r.b);

  function toRow(t, r) {
    return { t: Number(t), a: pos(r.a), b: pos(r.b), p: pos(r.p), v: pos(r.v) || 0 };
  }

  function mergeRows(...lists) {
    const byTime = new Map();
    for (const list of lists) for (const r of list || []) if (r.t > 0 && midOf(r)) byTime.set(r.t, r);
    return [...byTime.values()].sort((x, y) => x.t - y.t);
  }

  // Average trade price over a window, weighted by how much was traded.
  function average(rows, from, to) {
    let sum = 0, vol = 0;
    for (const r of rows) if (r.t >= from && r.t <= to && r.p && r.v) { sum += r.p * r.v; vol += r.v; }
    return vol ? sum / vol : null;
  }

  // How much the price moves per square root of an hour. Recent moves count more (half after 24 h).
  function jumpiness(rows) {
    const end = rows.length ? rows[rows.length - 1].t : 0;
    let sum = 0, weight = 0;
    for (let i = 1; i < rows.length; i++) {
      const hours = (rows[i].t - rows[i - 1].t) / HOUR;
      if (hours <= 0) continue;
      const w = Math.pow(0.5, (end - rows[i].t) / HOUR / 24);
      const move = Math.log(midOf(rows[i]) / midOf(rows[i - 1]));
      sum += w * move * move;
      weight += w * hours;
    }
    return weight ? Math.sqrt(sum / weight) : null;
  }

  /* now = { ask, bid, asks: [{price, quantity}] or null, min, max } */
  function advise(rows, now, taxRate) {
    const last = rows[rows.length - 1];
    const ask = pos(now.ask), bid = pos(now.bid);
    if (!last || (!ask && !bid && !last.p)) return null;
    const end = last.t;
    const isNew = end - rows[0].t < NEW_ITEM_DAYS * 24 * HOUR;
    const clamp = (x) => {
      if (now.max && x > now.max) x = roundDown(now.max);
      if (now.min && x < now.min) x = now.min;
      return x;
    };

    // 1. A price that should sell soon.
    let sell, why;
    if (!ask) {
      sell = roundDown(Math.max(last.p || 0, bid || 0));
      why = 'Nobody is selling right now, so this follows the latest trades.';
    } else if (!bid || ask / bid - 1 > WIDE_GAP) {
      const traded = Math.min(last.p || ask, ask);
      sell = roundDown(Math.sqrt(traded * ask));
      if (sell >= ask) sell = stepBelow(ask);
      why = 'Sellers and buyers are far apart, so this sits between the latest trades and the lowest seller.';
    } else {
      sell = stepBelow(ask);
      why = 'One step under the lowest seller, so yours sells first.';
    }
    if (bid && sell <= bid) { sell = ask || bid; why = 'Sellers and buyers are one step apart, so this matches the lowest seller.'; }
    sell = clamp(sell);

    // 2. A higher price to gamble on. The distance is set so that about 3 in 10 past cases got there within 12 h.
    const jump = rows.length >= 4 ? jumpiness(rows) : null;
    let hold = null;
    if (jump && ask) {
      hold = clamp(roundDown(ask * Math.exp((isNew ? 0.25 : 0.5) * jump * Math.sqrt(12))));
      if (hold <= Math.max(sell, ask)) hold = null;
    }

    // 3. The same two prices for buying.
    let buy, buyWhy;
    if (!bid) {
      buy = roundDown(Math.min(last.p || ask, ask || last.p));
      if (ask && buy >= ask) buy = stepBelow(ask);
      buyWhy = 'Nobody else is bidding right now, so this follows the latest trades.';
    } else if (!ask || ask / bid - 1 > WIDE_GAP) {
      buy = roundDown(Math.sqrt(Math.min(ask || Infinity, Math.max(last.p || bid, bid)) * bid));
      if (buy <= bid) buy = stepAbove(bid);
      buyWhy = 'Buyers and sellers are far apart, so this sits between the highest buyer and the latest trades.';
    } else {
      buy = stepAbove(bid);
      buyWhy = 'One step over the highest buyer, so yours fills first.';
    }
    if (bid && ask && buy >= ask) { buy = bid; buyWhy = 'Buyers and sellers are one step apart, so this matches the highest buyer.'; }
    buy = clamp(buy);
    // Checked on 33,000 past cases: about 1 in 4 prices this far down were reached within 12 h.
    let wait = null;
    if (jump && bid) {
      wait = clamp(roundDown(bid * Math.exp(-(isNew ? 0.4 : 0.5) * jump * Math.sqrt(12))));
      if (!(wait > 0) || wait >= Math.min(buy, bid)) wait = null;
    }

    // 4. Is now a good moment, compared with the recent average?
    const span = isNew ? 24 : 72;
    const usual = average(rows.slice(0, -1), end - span * HOUR, end);
    const mid = ask && bid ? Math.sqrt(ask * bid) : ask || bid || last.p;
    const diff = usual ? mid / usual - 1 : null;
    const band = Math.max(0.01, 0.5 * (jump || 0) * Math.sqrt(isNew ? 6 : 24));
    let mood = 'unknown';
    if (diff != null) mood = diff > band ? 'high' : diff < -band ? 'low' : 'normal';

    const day = rows.filter((r) => r.t >= end - 24 * HOUR);
    const mids = day.map(midOf).concat(mid);
    const recent = rows.slice(-3);
    const perHour = recent.reduce((s, r) => s + r.v, 0) / recent.length;
    let ahead = null;
    if (now.asks) ahead = now.asks.reduce((s, o) => s + (o.price <= sell ? o.quantity : 0), 0);

    return {
      ask, bid, sell, why, hold, buy, buyWhy, wait, mood, diff, span, isNew, perHour, ahead,
      net: sell * (1 - taxRate),
      low: Math.min(...mids), high: Math.max(...mids),
      sinceStart: isNew && rows.length > 1 ? mid / midOf(rows[0]) - 1 : null,
      points: rows.length,
    };
  }

  // Hours until your amount is sold, if half of all trades are buyers taking the lowest seller.
  function hoursToSell(r, count) {
    if (!r.perHour) return null;
    return ((r.ahead || 0) + (count || 0)) / (r.perHour / 2);
  }

  // Small helper used by the UI and by the tests
  function fmt(n) {
    if (n == null || !isFinite(n)) return '?';
    const a = Math.abs(n);
    const sign = n < 0 ? '-' : '';
    const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (let i = 0; i < units.length; i++) {
      // 999,950 should become 1M, not 1000K
      if (a >= units[i][0] * 0.99995) {
        const v = a / units[i][0];
        return sign + String(Number(v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2))) + units[i][1];
      }
    }
    return sign + (a >= 10 || a === 0 ? String(Math.round(a)) : String(Number(a.toFixed(2))));
  }

  function parseCount(text) {
    const m = String(text || '').replace(/[\s,]/g, '').match(/^(\d+(?:\.\d+)?)([kmb])?$/i);
    if (!m) return null;
    const n = parseFloat(m[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1);
    return n > 0 ? n : null;
  }

  function fmtTime(hours) {
    const min = Math.max(1, Math.round(hours * 60));
    const d = Math.floor(min / 1440);
    const h = Math.floor((min % 1440) / 60);
    const m = min % 60;
    return [d && d + 'd', h && h + 'h', !d && m && m + 'm'].filter(Boolean).join(' ');
  }

  /* ---------- ability books ---------- */

  // ability -> the book that levels it
  function abilityBooks(data) {
    const out = {};
    for (const i of Object.values(data.itemDetailMap)) {
      const b = i.abilityBookDetail;
      if (b && b.abilityHrid && b.experienceGain > 0) out[b.abilityHrid] = { hrid: i.hrid, xp: b.experienceGain };
    }
    return out;
  }

  /* What it takes to raise one learned ability ({ level, experience }) by a number of levels with books.
     value counts every book at market price, also the ones you have, because you could sell those.
     coins is what you still have to pay. Both are null without a price. */
  function bookCost(ctx, ability, book, levels, have) {
    const table = ctx.data.levelExperienceTable || [];
    const to = Math.min(table.length - 1, ability.level + levels);
    if (!book || !(to > ability.level) || !(table[to] > 0)) return null;
    const known = typeof ability.experience === 'number';
    const books = Math.ceil(Math.max(0, table[to] - (known ? ability.experience : table[ability.level])) / book.xp);
    const buy = Math.max(0, books - (have || 0));
    const p = buyPrice(ctx, book.hrid);
    const cost = (n) => {
      if (p.value == null) return null;
      const live = ctx.buy === 'order' ? null : costOf(ctx, book.hrid, n);
      return live ? live.coins : p.value * n;
    };
    const live = ctx.buy === 'order' ? null : costOf(ctx, book.hrid, buy);
    return { to, levels: to - ability.level, books, buy, have: have || 0, value: cost(books), coins: cost(buy), approx: p.approx, known, enough: !live || live.enough };
  }

  /* Average and uncertainty of repeated simulations, and what the higher ability level adds per level.
     base, more = the same figure from each run. */
  function gainPerLevel(base, more, step) {
    const stat = (list) => {
      const avg = list.reduce((a, b) => a + b, 0) / list.length;
      return { avg, err2: list.reduce((a, b) => a + (b - avg) ** 2, 0) / Math.max(1, list.length - 1) / list.length };
    };
    const a = stat(base);
    const b = stat(more);
    const gain = (b.avg - a.avg) / step;
    const err = Math.sqrt(a.err2 + b.err2) / step;
    return { base: a.avg, gain, err, clear: gain > 2 * err };
  }

  /* ---------- combat: turning your character into a simulation ---------- */

  const COMBAT_SKILLS = ['stamina', 'intelligence', 'attack', 'melee', 'defense', 'ranged', 'magic'];
  const COMBAT_MAPS = ['abilityDetailMap', 'combatMonsterDetailMap', 'combatStyleDetailMap', 'combatTriggerDependencyDetailMap',
    'enhancementLevelTotalBonusMultiplierTable', 'talismanModifierDetailMap', 'labyrinthCrateDetailMap'];

  // Only the parts the engine needs, so little has to be copied to the worker.
  function combatData(data) {
    const pick = (map, ok) => Object.fromEntries(Object.entries(map).filter(([, v]) => ok(v)));
    const out = {};
    for (const k of COMBAT_MAPS) out[k] = data[k];
    out.itemDetailMap = pick(data.itemDetailMap, (i) => i.equipmentDetail || i.consumableDetail);
    out.actionDetailMap = pick(data.actionDetailMap, (a) => a.type === COMBAT);
    return out;
  }

  // Zones one player can grind. Dungeons need keys and a group.
  function soloZones(data) {
    return Object.values(data.actionDetailMap)
      .filter((a) => a.type === COMBAT && a.combatZoneInfo && !a.combatZoneInfo.isDungeon && a.combatZoneInfo.fightInfo
        && ((a.combatZoneInfo.fightInfo.randomSpawnInfo || {}).spawns || []).length)
      .sort((a, b) => a.sortIndex - b.sortIndex)
      .map((a) => ({ hrid: a.hrid, max: a.maxDifficulty || 0 }));
  }

  // Lasting buffs only. Gear and drinks are simulated, and scrolls run out after a while.
  function combatBuffs(buffMaps) {
    const out = [];
    for (const key in buffMaps) {
      if (/^(equipment|consumable|personal|gearChange)/.test(key)) continue;
      for (const b of (buffMaps[key] || {})[COMBAT] || []) {
        out.push({ uniqueHrid: b.uniqueHrid, typeHrid: b.typeHrid, flatBoost: b.flatBoost || 0, ratioBoost: b.ratioBoost || 0, duration: 0 });
      }
    }
    return out;
  }

  /* p = { levels, worn, bag, loadouts, abilities, triggers, food, drinks, talismans }
     id 'now' means what the character is using at this moment. */
  function combatSetup(data, p, id) {
    const saved = id === 'now' ? null : p.loadouts[id];
    if (id !== 'now' && !saved) return { error: 'This loadout no longer exists.' };
    const items = Object.values(saved ? loadoutGear(saved, p.worn, p.bag) : p.worn).map((i) => ({ hrid: i.itemHrid, enhancementLevel: enhOf(i) }));
    const equipment = {};
    for (const i of items) {
      const eq = (data.itemDetailMap[i.hrid] || {}).equipmentDetail;
      if (eq) equipment[eq.type] = i;
    }
    const weapon = equipment['/equipment_types/main_hand'] || equipment['/equipment_types/two_hand'];
    if (!weapon) return { error: 'No weapon in this setup. Pick a combat loadout.' };

    const triggers = Object.assign({}, p.triggers, (saved && saved.abilityCombatTriggersMap) || {}, (saved && saved.consumableCombatTriggersMap) || {});
    const pouch = equipment['/equipment_types/pouch'];
    const pouchStats = pouch ? data.itemDetailMap[pouch.hrid].equipmentDetail.combatStats || {} : {};
    const consumables = (list, extra) => (list || []).slice(0, 1 + (extra || 0)).map((h) => {
      const hrid = h && (h.itemHrid || h);
      return typeof hrid === 'string' && data.itemDetailMap[hrid] ? { hrid, triggers: triggers[hrid] || null } : null;
    });
    // The special ability always goes first, then the others in slot order.
    const slots = saved
      ? Object.keys(saved.abilityMap || {}).sort((a, b) => a - b).map((k) => p.abilities[saved.abilityMap[k]])
      : Object.values(p.abilities).filter((a) => a.slotNumber > 0).sort((a, b) => a.slotNumber - b.slotNumber);
    const abilities = [null];
    for (const a of slots) {
      const info = a && data.abilityDetailMap[a.abilityHrid];
      if (!info) continue;
      const one = { hrid: a.abilityHrid, level: a.level, triggers: triggers[a.abilityHrid] || null };
      if (info.isSpecialAbility) abilities[0] = one;
      else abilities.push(one);
    }
    const player = { equipment, abilities, food: consumables(saved ? saved.foodItemHrids : p.food, pouchStats.foodSlots), drinks: consumables(saved ? saved.drinkItemHrids : p.drinks, pouchStats.drinkSlots) };
    const charms = talismansFor(saved, p.talismans).filter((t) => /combat$/.test(t.talismanTypeHrid));
    if (charms.length) player.slottedTalismans = charms.map((t) => ({ slotIndex: t.slotIndex, talismanTypeHrid: t.talismanTypeHrid, modifiers: (t.modifiers || []).map((m) => ({ hrid: m.hrid, grade: m.grade })) }));
    for (const k of COMBAT_SKILLS) player[k + 'Level'] = p.levels['/skills/' + k] || 1;
    return { id, player };
  }

  /* The abilities worth trying with a loadout: what the character has learned and can use with this weapon.
     Left out: abilities that only help other people in a party. */
  function abilityPool(data, p, player) {
    const weapon = player.equipment['/equipment_types/main_hand'] || player.equipment['/equipment_types/two_hand'];
    const style = (h) => ((((data.itemDetailMap[h] || {}).equipmentDetail || {}).combatStats || {}).combatStyleHrids || []);
    const styles = new Set(style(weapon.hrid));
    if (player.equipment['/equipment_types/off_hand']) styles.add('/combat_styles/smash'); // for Shield Bash
    const pool = [];
    const specials = [];
    for (const a of Object.values(p.abilities)) {
      const info = data.abilityDetailMap[a.abilityHrid];
      if (!info || !(a.level > 0) || /\/(taunt|provoke|revive)$/.test(info.hrid)) continue;
      const hits = (info.abilityEffects || []).filter((e) => /damage$/.test(e.effectType));
      if (hits.length && !hits.some((e) => styles.has(e.combatStyleHrid))) continue;
      const mine = player.abilities.find((x) => x && x.hrid === info.hrid);
      const one = mine || { hrid: info.hrid, level: a.level, triggers: p.triggers[info.hrid] || null };
      (info.isSpecialAbility ? specials : pool).push(one);
    }
    const need = data.abilitySlotsLevelRequirementList || [0, 1, 1, 20, 50, 90]; // Intelligence per slot, slot 1 is the special one
    const slots = need.slice(2).filter((l) => l <= player.intelligenceLevel).length;
    return { pool, specials, slots };
  }

  /* Conditions worth trying for each ability of a loadout, in the slots of player.abilities.
     A labyrinth room has one monster, so "total" conditions are about that monster or about you.
     base = what the new condition is added to: the game's standard, except for heals, whose standard it replaces. */
  function triggerIdeas(data, player) {
    const T = '/combat_trigger_';
    const conditions = data.combatTriggerConditionDetailMap || {};
    const dependencies = data.combatTriggerDependencyDetailMap || {};
    const make = (who, what, how, value) => {
      const c = conditions[T + 'conditions/' + what];
      const d = dependencies[T + 'dependencies/' + who];
      const comparatorHrid = T + 'comparators/' + how;
      if (!c || !d || !(d.isSingleTarget ? c.isSingleTarget : c.isMultiTarget) || !(c.allowedComparatorHrids || []).includes(comparatorHrid)) return null;
      return { dependencyHrid: d.hrid, conditionHrid: c.hrid, comparatorHrid, value: value || 0 };
    };
    const clean = (list) => list.map((t) => ({ dependencyHrid: t.dependencyHrid, conditionHrid: t.conditionHrid, comparatorHrid: t.comparatorHrid, value: t.value || 0 }));
    const infos = player.abilities.map((a) => a && data.abilityDetailMap[a.hrid]);
    const slug = (info) => info.hrid.slice(info.hrid.lastIndexOf('/') + 1);
    const buffsOf = (info, foe) => (info.abilityEffects || []).some((e) => /enem/i.test(e.targetType) === foe && (e.buffs || []).some((b) => b.duration < info.cooldownDuration));
    return infos.map((info, i) => {
      if (!info) return null;
      const effects = info.abilityEffects || [];
      const heals = effects.length > 0 && effects.every((e) => /heal$/.test(e.effectType));
      const controls = effects.some((e) => e.stunChance > 0 || e.silenceChance > 0);
      const std = clean(info.defaultCombatTriggers || []);
      const adds = [];
      for (const v of heals ? [20, 30, 40, 50, 60, 70, 80, 90] : [30, 50, 70, 85]) adds.push(make('all_allies', 'lowest_hp_percentage', 'less_than_equal', v));
      if (!heals) for (const v of [30, 50, 70]) adds.push(make('all_allies', 'lowest_hp_percentage', 'greater_than_equal', v));
      for (const v of [25, 50, 75]) {
        adds.push(make('all_enemies', 'lowest_hp_percentage', 'less_than_equal', v));
        adds.push(make('all_enemies', 'lowest_hp_percentage', 'greater_than_equal', v));
      }
      infos.forEach((other, k) => {
        if (!other || k === i) return;
        if (buffsOf(other, false)) adds.push(make('self', slug(other), 'is_active'));
        if (buffsOf(other, true)) adds.push(make('targeted_enemy', slug(other), 'is_active'));
      });
      if (buffsOf(info, true)) adds.push(make('targeted_enemy', slug(info), 'is_inactive'));
      if (effects.some((e) => e.stunChance > 0)) adds.push(make('targeted_enemy', 'stun_status', 'is_inactive'));
      if (effects.some((e) => e.silenceChance > 0)) adds.push(make('targeted_enemy', 'silence_status', 'is_inactive'));
      if (effects.some((e) => e.blindChance > 0)) adds.push(make('targeted_enemy', 'blind_status', 'is_inactive'));
      if (controls) adds.push(make('targeted_enemy', 'charging_status', 'is_active'));
      // Leave mana for the others: for the dearest one, or for one cast of each.
      const costs = infos.filter((x, k) => x && k !== i).map((x) => x.manaCost || 0);
      if (costs.length) for (const v of new Set([Math.max(...costs), costs.reduce((a, b) => a + b, 0)])) adds.push(make('self', 'current_mp', 'greater_than_equal', v + (info.manaCost || 0)));
      if (slug(info) === 'mana_spring') for (const v of [100, 200, 400, 800]) adds.push(make('self', 'missing_mp', 'greater_than_equal', v));
      return { own: player.abilities[i].triggers ? clean(player.abilities[i].triggers) : std, std, base: heals ? [] : std, adds: adds.filter(Boolean) };
    });
  }


  /* =====================================================================
     Combat engine, bundled from the MWI Combat Simulator by AmVoidGuy, shykai
     and contributors: https://github.com/shykai/MWICombatSimulatorTest
     Changed here to read its data from the running game. The function must stay
     self-contained, because it is also sent to a background worker as text.

MIT License

Copyright (c) 2024 AmVoidGuy

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

     Includes heap-js:

BSD 3-Clause License

Copyright (c) 2017, Ignacio Lago
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

* Redistributions of source code must retain the above copyright notice, this
  list of conditions and the following disclaimer.

* Redistributions in binary form must reproduce the above copyright notice,
  this list of conditions and the following disclaimer in the documentation
  and/or other materials provided with the distribution.

* Neither the name of the copyright holder nor the names of its
  contributors may be used to endorse or promote products derived from
  this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
     ===================================================================== */
  // eslint-disable-next-line
  function createCombatEngine(DATA) {
var ENGINE=(()=>{var __create=Object.create;var __defProp=Object.defineProperty;var __getOwnPropDesc=Object.getOwnPropertyDescriptor;var __getOwnPropNames=Object.getOwnPropertyNames;var __getProtoOf=Object.getPrototypeOf,__hasOwnProp=Object.prototype.hasOwnProperty;var __commonJS=(cb,mod)=>function(){try{return mod||(0,cb[__getOwnPropNames(cb)[0]])((mod={exports:{}}).exports,mod),mod.exports}catch(e){throw mod=0,e}};var __export=(target,all)=>{for(var name in all)__defProp(target,name,{get:all[name],enumerable:!0})},__copyProps=(to,from,except,desc)=>{if(from&&typeof from=="object"||typeof from=="function")for(let key of __getOwnPropNames(from))!__hasOwnProp.call(to,key)&&key!==except&&__defProp(to,key,{get:()=>from[key],enumerable:!(desc=__getOwnPropDesc(from,key))||desc.enumerable});return to};var __toESM=(mod,isNodeMode,target)=>(target=mod!=null?__create(__getProtoOf(mod)):{},__copyProps(isNodeMode||!mod||!mod.__esModule?__defProp(target,"default",{value:mod,enumerable:!0}):target,mod)),__toCommonJS=mod=>__copyProps(__defProp({},"__esModule",{value:!0}),mod);var require_combatStyleDetailMap=__commonJS({"src_sim/data/combatStyleDetailMap.json"(exports,module){module.exports=DATA.combatStyleDetailMap||{}}});var require_abilityDetailMap=__commonJS({"src_sim/data/abilityDetailMap.json"(exports,module){module.exports=DATA.abilityDetailMap||{}}});var require_combatTriggerDependencyDetailMap=__commonJS({"src_sim/data/combatTriggerDependencyDetailMap.json"(exports,module){module.exports=DATA.combatTriggerDependencyDetailMap||{}}});var require_combatMonsterDetailMap=__commonJS({"src_sim/data/combatMonsterDetailMap.json"(exports,module){module.exports=DATA.combatMonsterDetailMap||{}}});var require_itemDetailMap=__commonJS({"src_sim/data/itemDetailMap.json"(exports,module){module.exports=DATA.itemDetailMap||{}}});var require_enhancementLevelTotalBonusMultiplierTable=__commonJS({"src_sim/data/enhancementLevelTotalBonusMultiplierTable.json"(exports,module){module.exports=DATA.enhancementLevelTotalBonusMultiplierTable||{}}});var require_houseRoomDetailMap=__commonJS({"src_sim/data/houseRoomDetailMap.json"(exports,module){module.exports=DATA.houseRoomDetailMap||{}}});var require_labyrinthUpgradeDetailMap=__commonJS({"src_sim/data/labyrinthUpgradeDetailMap.json"(exports,module){module.exports=DATA.labyrinthUpgradeDetailMap||{}}});var require_guildBuffDetailMap=__commonJS({"src_sim/data/guildBuffDetailMap.json"(exports,module){module.exports=DATA.guildBuffDetailMap||{}}});var require_achievementTierDetailMap=__commonJS({"src_sim/data/achievementTierDetailMap.json"(exports,module){module.exports=DATA.achievementTierDetailMap||{}}});var require_achievementDetailMap=__commonJS({"src_sim/data/achievementDetailMap.json"(exports,module){module.exports=DATA.achievementDetailMap||{}}});var require_talismanModifierDetailMap=__commonJS({"src_sim/data/talismanModifierDetailMap.json"(exports,module){module.exports=DATA.talismanModifierDetailMap||{}}});var require_actionDetailMap=__commonJS({"src_sim/data/actionDetailMap.json"(exports,module){module.exports=DATA.actionDetailMap||{}}});var require_labyrinthCrateDetailMap=__commonJS({"src_sim/data/labyrinthCrateDetailMap.json"(exports,module){module.exports=DATA.labyrinthCrateDetailMap||{}}});var entry_exports={};__export(entry_exports,{chances:()=>chances,compare:()=>compare,gear:()=>gear,hone:()=>hone,room:()=>room,rooms:()=>rooms,run:()=>run,search:()=>search,stats:()=>stats,tune:()=>tune});var CombatUtilities=class _CombatUtilities{static getTarget(enemies){return enemies?enemies.find(enemy=>enemy.combatDetails.currentHitpoints>0)??null:null}static randomInt(min,max){if(max<min){let temp=min;min=max,max=temp}let minCeil=Math.ceil(min),maxFloor=Math.floor(max);if(Math.floor(min)==maxFloor)return Math.floor((min+max)/2+Math.random());let minTail=-1*(min-minCeil),maxTail=max-maxFloor,balancedWeight=2*minTail+(maxFloor-minCeil),balancedAverage=(maxFloor+minCeil)/2,average=(max+min)/2,extraTailWeight=balancedWeight*(average-balancedAverage)/(maxFloor+1-average),extraTailChance=Math.abs(extraTailWeight/(extraTailWeight+balancedWeight));return Math.random()<extraTailChance?maxTail>minTail?Math.floor(maxFloor+1):Math.floor(minCeil-1):maxTail>minTail?Math.floor(min+Math.random()*(maxFloor+minTail-min+1)):Math.floor(minCeil-maxTail+Math.random()*(max-(minCeil-maxTail)+1))}static processAttack(source,target,abilityEffect=null,allowOverkill=!0,isLastTarget=!1){let combatStyle=abilityEffect?abilityEffect.combatStyleHrid:source.combatDetails.combatStats.combatStyleHrid,damageType=abilityEffect?abilityEffect.damageType:source.combatDetails.combatStats.damageType,sourceAccuracyRating=1,sourceAutoAttackMaxDamage=1,targetEvasionRating=1;switch(combatStyle){case"/combat_styles/stab":sourceAccuracyRating=source.combatDetails.stabAccuracyRating,sourceAutoAttackMaxDamage=source.combatDetails.stabMaxDamage,targetEvasionRating=target.combatDetails.stabEvasionRating;break;case"/combat_styles/slash":sourceAccuracyRating=source.combatDetails.slashAccuracyRating,sourceAutoAttackMaxDamage=source.combatDetails.slashMaxDamage,targetEvasionRating=target.combatDetails.slashEvasionRating;break;case"/combat_styles/smash":sourceAccuracyRating=source.combatDetails.smashAccuracyRating,sourceAutoAttackMaxDamage=source.combatDetails.smashMaxDamage,targetEvasionRating=target.combatDetails.smashEvasionRating;break;case"/combat_styles/ranged":sourceAccuracyRating=source.combatDetails.rangedAccuracyRating,sourceAutoAttackMaxDamage=source.combatDetails.rangedMaxDamage,targetEvasionRating=target.combatDetails.rangedEvasionRating;break;case"/combat_styles/magic":sourceAccuracyRating=source.combatDetails.magicAccuracyRating,sourceAutoAttackMaxDamage=source.combatDetails.magicMaxDamage,targetEvasionRating=target.combatDetails.magicEvasionRating;break;case"/combat_styles/dragonbreath":sourceAccuracyRating=10+source.combatDetails.attackLevel,sourceAutoAttackMaxDamage=10+source.combatDetails.attackLevel,targetEvasionRating=10+target.combatDetails.defenseLevel;break;default:throw new Error("Unknown combat style: "+combatStyle)}let sourceDamageMultiplier=1,targetDamageMultiplier=1,sourceResistance=0,sourcePenetration=0,targetResistance=0,targetThornPower=0,targetPenetration=0,thornType;switch(damageType){case"/damage_types/physical":sourceDamageMultiplier=1+source.combatDetails.combatStats.physicalAmplify,targetDamageMultiplier=1+target.combatDetails.combatStats.physicalAmplify,sourceResistance=source.combatDetails.totalArmor,sourcePenetration=source.combatDetails.combatStats.armorPenetration,targetResistance=target.combatDetails.totalArmor,targetThornPower=target.combatDetails.combatStats.physicalThorns,targetPenetration=target.combatDetails.combatStats.armorPenetration,thornType="physicalThorns";break;case"/damage_types/water":sourceDamageMultiplier=1+source.combatDetails.combatStats.waterAmplify,targetDamageMultiplier=1+target.combatDetails.combatStats.waterAmplify,sourceResistance=source.combatDetails.totalWaterResistance,sourcePenetration=source.combatDetails.combatStats.waterPenetration,targetResistance=target.combatDetails.totalWaterResistance,targetThornPower=target.combatDetails.combatStats.elementalThorns,targetPenetration=target.combatDetails.combatStats.waterPenetration,thornType="elementalThorns";break;case"/damage_types/nature":sourceDamageMultiplier=1+source.combatDetails.combatStats.natureAmplify,targetDamageMultiplier=1+target.combatDetails.combatStats.natureAmplify,sourceResistance=source.combatDetails.totalNatureResistance,sourcePenetration=source.combatDetails.combatStats.naturePenetration,targetResistance=target.combatDetails.totalNatureResistance,targetThornPower=target.combatDetails.combatStats.elementalThorns,targetPenetration=target.combatDetails.combatStats.naturePenetration,thornType="elementalThorns";break;case"/damage_types/fire":sourceDamageMultiplier=1+source.combatDetails.combatStats.fireAmplify,targetDamageMultiplier=1+target.combatDetails.combatStats.fireAmplify,sourceResistance=source.combatDetails.totalFireResistance,sourcePenetration=source.combatDetails.combatStats.firePenetration,targetResistance=target.combatDetails.totalFireResistance,targetThornPower=target.combatDetails.combatStats.elementalThorns,targetPenetration=target.combatDetails.combatStats.firePenetration,thornType="elementalThorns";break;case"/damage_types/dragonbreath":sourceDamageMultiplier=1,sourceResistance=source.combatDetails.totalOverallResistance,sourcePenetration=0,targetResistance=target.combatDetails.totalOverallResistance;let overallResistanceBuffBoost=target.getBuffBoost("/buff_types/dragonbreath_resistance");targetResistance+=overallResistanceBuffBoost.flatBoost,targetThornPower=0,targetPenetration=0,thornType="";break;default:throw new Error("Unknown damage type: "+damageType)}let hitChance=1,critChance=0,isCrit=!1,bonusCritChance=source.combatDetails.combatStats.criticalRate,bonusCritDamage=source.combatDetails.combatStats.criticalDamage;abilityEffect&&(sourceAccuracyRating*=1+abilityEffect.bonusAccuracyRatio),combatStyle!="/combat_styles/dragonbreath"&&source.isWeakened&&(sourceAccuracyRating=sourceAccuracyRating-source.weakenPercentage*sourceAccuracyRating),hitChance=Math.pow(sourceAccuracyRating,1.4)/(Math.pow(sourceAccuracyRating,1.4)+Math.pow(targetEvasionRating,1.4)),combatStyle=="/combat_styles/ranged"&&(critChance=.3*hitChance),critChance=critChance+bonusCritChance;let baseDamageFlat=abilityEffect?abilityEffect.damageFlat:0,baseDamageRatio=abilityEffect?abilityEffect.damageRatio:1,armorDamageRatioFlat=abilityEffect?abilityEffect.armorDamageRatio*source.combatDetails.totalArmor:0,overallResistanceDamageRatioFlat=abilityEffect?abilityEffect.overallResistanceDamageRatio*source.combatDetails.totalOverallResistance:0,sourceMinDamage=sourceDamageMultiplier*(1+baseDamageFlat+armorDamageRatioFlat+overallResistanceDamageRatioFlat),sourceMaxDamage=sourceDamageMultiplier*(baseDamageRatio*sourceAutoAttackMaxDamage+baseDamageFlat+armorDamageRatioFlat+overallResistanceDamageRatioFlat);!abilityEffect&&source.combatDetails.combatStats.consistency>0&&(sourceMinDamage=Math.max(sourceMinDamage,sourceMaxDamage*source.combatDetails.combatStats.consistency)),combatStyle=="/combat_styles/dragonbreath"&&(sourceMinDamage=sourceMaxDamage*.5),Math.random()<critChance&&(sourceMaxDamage=sourceMaxDamage*(1+bonusCritDamage),sourceMinDamage=sourceMaxDamage,isCrit=!0);let damageRoll=_CombatUtilities.randomInt(sourceMinDamage,sourceMaxDamage);if(target.isTaskMonster&&(damageRoll*=1+source.combatDetails.combatStats.taskDamage),damageRoll*=1+target.combatDetails.totalDamageTaken,abilityEffect?abilityEffect.ignoreAbilityDamage||(damageRoll*=1+source.combatDetails.combatStats.abilityDamage):damageRoll+=damageRoll*source.combatDetails.combatStats.autoAttackDamage,source.combatDetails.combatStats.smite>0){let smiteRatio=Math.min(1,target.combatDetails.maxHitpoints/1e4);damageRoll*=1+source.combatDetails.combatStats.smite*smiteRatio}source.combatDetails.combatStats.finisher>0&&target.combatDetails.currentHitpoints<=target.combatDetails.maxHitpoints*.5&&(damageRoll*=1+source.combatDetails.combatStats.finisher),source.combatDetails.combatStats.mayhem>0&&!abilityEffect&&isLastTarget&&(damageRoll*=1+.05);let damageDone=0,overkillDamageDone=0,thornDamageDone=0,didHit=!1;if(Math.random()<hitChance){didHit=!0,allowOverkill&&source.overkillPool>0&&(overkillDamageDone=Math.min(Math.ceil(source.overkillPool),target.combatDetails.currentHitpoints),overkillDamageDone>0&&(target.combatDetails.currentHitpoints-=overkillDamageDone),source.overkillPool=0);let penetratedTargetResistance=targetResistance,totalPenetration=sourcePenetration+(isCrit?source.combatDetails.combatStats.shatter:0);source.combatDetails.combatStats.pierce>0&&!abilityEffect&&isLastTarget&&(totalPenetration+=.1),totalPenetration>0&&targetResistance>0&&(penetratedTargetResistance=targetResistance/(1+totalPenetration));let targetDamageTakenRatio=100/(100+penetratedTargetResistance);penetratedTargetResistance<0&&(targetDamageTakenRatio=(100-penetratedTargetResistance)/100);let mitigatedDamage=Math.ceil(targetDamageTakenRatio*damageRoll);damageDone=Math.min(mitigatedDamage,target.combatDetails.currentHitpoints),target.combatDetails.currentHitpoints-=damageDone,source.combatDetails.combatStats.overkill>0&&mitigatedDamage>damageDone&&(source.overkillPool+=(mitigatedDamage-damageDone)*source.combatDetails.combatStats.overkill)}let targetCritChance=target.combatDetails.combatStats.criticalRate,targetCritDamage=target.combatDetails.combatStats.criticalDamage;if(targetThornPower>0&&targetResistance>-99){let thornsIsCrit=targetCritChance>Math.random(),penetratedSourceResistance=sourceResistance;sourceResistance>0&&(penetratedSourceResistance=sourceResistance/(1+targetPenetration+(thornsIsCrit?target.combatDetails.combatStats.shatter:0)));let sourceDamageTakenRatio=100/(100+penetratedSourceResistance);penetratedSourceResistance<0&&(sourceDamageTakenRatio=(100-penetratedSourceResistance)/100);let targetTaskDamageMultiplier=source.isTaskMonster?1+target.combatDetails.combatStats.taskDamage:1,sourceDamageTakenMultiplier=1+source.combatDetails.totalDamageTaken,targetSmiteMultiplier=1+target.combatDetails.combatStats.smite*Math.min(1,source.combatDetails.maxHitpoints/1e4),targetDamageDoneMultiplier=targetTaskDamageMultiplier*sourceDamageTakenMultiplier*targetDamageMultiplier*targetSmiteMultiplier,thornsMinDamage=1,thornsMaxDamage=targetDamageDoneMultiplier*target.combatDetails.defensiveMaxDamage*(1+targetResistance/100)*targetThornPower;thornsIsCrit&&(thornsMaxDamage*=1+targetCritDamage,thornsMinDamage=thornsMaxDamage);let thornsDamageRoll=_CombatUtilities.randomInt(thornsMinDamage,thornsMaxDamage),mitigatedThornsDamage=Math.ceil(sourceDamageTakenRatio*thornsDamageRoll);thornDamageDone=Math.min(mitigatedThornsDamage,source.combatDetails.currentHitpoints),source.combatDetails.currentHitpoints-=thornDamageDone}let retaliationDamageDone=0;if(target.combatDetails.combatStats.retaliation>0&&Math.pow(target.combatDetails.smashAccuracyRating,1.4)/(Math.pow(target.combatDetails.smashAccuracyRating,1.4)+Math.pow(source.combatDetails.smashEvasionRating,1.4))>Math.random()){let retaliationIsCrit=targetCritChance>Math.random(),sourceEffectiveArmor=source.combatDetails.totalArmor;sourceEffectiveArmor>0&&(sourceEffectiveArmor=sourceEffectiveArmor/(1+target.combatDetails.combatStats.armorPenetration+(retaliationIsCrit?target.combatDetails.combatStats.shatter:0)));let sourceDamageTakenRatio=100/(100+sourceEffectiveArmor);sourceEffectiveArmor<0&&(sourceDamageTakenRatio=(100-sourceEffectiveArmor)/100);let targetTaskDamageMultiplier=source.isTaskMonster?1+target.combatDetails.combatStats.taskDamage:1,sourceDamageTakenMultiplier=1+source.combatDetails.totalDamageTaken,targetPhysicalAmplify=1+target.combatDetails.combatStats.physicalAmplify,targetSmiteMultiplier=1+target.combatDetails.combatStats.smite*Math.min(1,source.combatDetails.maxHitpoints/1e4),retaliationDamageMultiplier=targetTaskDamageMultiplier*sourceDamageTakenMultiplier*targetPhysicalAmplify*targetSmiteMultiplier,premitigatedDamage=damageRoll;premitigatedDamage=Math.min(premitigatedDamage,target.combatDetails.defensiveMaxDamage*5);let retaliationMinDamage=retaliationDamageMultiplier*target.combatDetails.combatStats.retaliation*premitigatedDamage,retaliationMaxDamage=retaliationDamageMultiplier*target.combatDetails.combatStats.retaliation*(target.combatDetails.defensiveMaxDamage+premitigatedDamage);retaliationIsCrit&&(retaliationMaxDamage*=1+targetCritDamage,retaliationMinDamage=retaliationMaxDamage);let retaliationDamageRoll=_CombatUtilities.randomInt(retaliationMinDamage,retaliationMaxDamage),mitigatedRetaliationDamage=Math.ceil(sourceDamageTakenRatio*retaliationDamageRoll);retaliationDamageDone=Math.min(mitigatedRetaliationDamage,source.combatDetails.currentHitpoints),source.combatDetails.currentHitpoints-=retaliationDamageDone}let lifeStealHeal=0;!abilityEffect&&didHit&&source.combatDetails.combatStats.lifeSteal>0&&(lifeStealHeal=source.addHitpoints(Math.floor(source.combatDetails.combatStats.lifeSteal*(damageDone+overkillDamageDone))));let hpDrain=0;if(abilityEffect&&didHit&&abilityEffect.hpDrainRatio>0){let healingAmplify=1+source.combatDetails.combatStats.healingAmplify;hpDrain=source.addHitpoints(Math.floor(abilityEffect.hpDrainRatio*damageDone*healingAmplify))}let manaLeechMana=0;return!abilityEffect&&didHit&&source.combatDetails.combatStats.manaLeech>0&&(manaLeechMana=source.addManapoints(Math.floor(source.combatDetails.combatStats.manaLeech*damageDone))),{damageDone,overkillDamageDone,didHit,thornDamageDone,thornType,retaliationDamageDone,lifeStealHeal,hpDrain,manaLeechMana,isCrit}}static processHeal(source,abilityEffect,target){if(abilityEffect.combatStyleHrid!="/combat_styles/magic")throw new Error("Heal ability effect not supported for combat style: "+abilityEffect.combatStyleHrid);let healingAmplify=1+source.combatDetails.combatStats.healingAmplify,magicMaxDamage=source.combatDetails.magicMaxDamage,baseHealFlat=abilityEffect.damageFlat,baseHealRatio=abilityEffect.damageRatio,minHeal=healingAmplify*(1+baseHealFlat),maxHeal=healingAmplify*(baseHealRatio*magicMaxDamage+baseHealFlat),heal=this.randomInt(minHeal,maxHeal);return target.addHitpoints(heal)}static processRevive(source,abilityEffect,target){if(abilityEffect.combatStyleHrid!="/combat_styles/magic")throw new Error("Heal ability effect not supported for combat style: "+abilityEffect.combatStyleHrid);let healingAmplify=1+source.combatDetails.combatStats.healingAmplify,magicMaxDamage=source.combatDetails.magicMaxDamage,baseHealFlat=abilityEffect.damageFlat,baseHealRatio=abilityEffect.damageRatio,minHeal=healingAmplify*(1+baseHealFlat),heal=healingAmplify*(baseHealRatio*magicMaxDamage+baseHealFlat),amountHealed=target.addHitpoints(heal);return target.combatDetails.currentManapoints=target.combatDetails.maxManapoints,target.clearCCs(),amountHealed}static processSpendHp(source,abilityEffect){let currentHp=source.combatDetails.currentHitpoints,spendHpRatio=abilityEffect.spendHpRatio,spentHp=Math.floor(currentHp*spendHpRatio);return source.combatDetails.currentHitpoints-=spentHp,spentHp}static calculateTickValue(totalValue,totalTicks,currentTick){let currentSum=Math.floor(currentTick*totalValue/totalTicks),previousSum=Math.floor((currentTick-1)*totalValue/totalTicks);return currentSum-previousSum}},combatUtilities_default=CombatUtilities;var CombatEvent=class{constructor(type,time){this.type=type,this.time=time}},combatEvent_default=CombatEvent;var AutoAttackEvent=class _AutoAttackEvent extends combatEvent_default{static type="autoAttack";constructor(time,source){super(_AutoAttackEvent.type,time),this.source=source}},autoAttackEvent_default=AutoAttackEvent;var DamageOverTimeEvent=class _DamageOverTimeEvent extends combatEvent_default{static type="damageOverTime";constructor(time,sourceRef,target,damage,totalTicks,currentTick,combatStyleHrid){super(_DamageOverTimeEvent.type,time),this.sourceRef=sourceRef,this.target=target,this.damage=damage,this.totalTicks=totalTicks,this.currentTick=currentTick,this.combatStyleHrid=combatStyleHrid}},damageOverTimeEvent_default=DamageOverTimeEvent;var CheckBuffExpirationEvent=class _CheckBuffExpirationEvent extends combatEvent_default{static type="checkBuffExpiration";constructor(time,source){super(_CheckBuffExpirationEvent.type,time),this.source=source}},checkBuffExpirationEvent_default=CheckBuffExpirationEvent;var CombatStartEvent=class _CombatStartEvent extends combatEvent_default{static type="combatStart";constructor(time){super(_CombatStartEvent.type,time)}},combatStartEvent_default=CombatStartEvent;var ConsumableTickEvent=class _ConsumableTickEvent extends combatEvent_default{static type="consumableTick";constructor(time,source,consumable,totalTicks,currentTick){super(_ConsumableTickEvent.type,time),this.source=source,this.consumable=consumable,this.totalTicks=totalTicks,this.currentTick=currentTick}},consumableTickEvent_default=ConsumableTickEvent;var CooldownReadyEvent=class _CooldownReadyEvent extends combatEvent_default{static type="cooldownReady";constructor(time){super(_CooldownReadyEvent.type,time)}},cooldownReadyEvent_default=CooldownReadyEvent;var EnemyRespawnEvent=class _EnemyRespawnEvent extends combatEvent_default{static type="enemyRespawn";constructor(time){super(_EnemyRespawnEvent.type,time)}},enemyRespawnEvent_default=EnemyRespawnEvent;var __awaiter=function(thisArg,_arguments,P,generator){function adopt(value){return value instanceof P?value:new P(function(resolve){resolve(value)})}return new(P||(P=Promise))(function(resolve,reject){function fulfilled(value){try{step(generator.next(value))}catch(e){reject(e)}}function rejected(value){try{step(generator.throw(value))}catch(e){reject(e)}}function step(result){result.done?resolve(result.value):adopt(result.value).then(fulfilled,rejected)}step((generator=generator.apply(thisArg,_arguments||[])).next())})},__generator$1=function(thisArg,body){var _={label:0,sent:function(){if(t[0]&1)throw t[1];return t[1]},trys:[],ops:[]},f,y,t,g=Object.create((typeof Iterator=="function"?Iterator:Object).prototype);return g.next=verb(0),g.throw=verb(1),g.return=verb(2),typeof Symbol=="function"&&(g[Symbol.iterator]=function(){return this}),g;function verb(n){return function(v){return step([n,v])}}function step(op){if(f)throw new TypeError("Generator is already executing.");for(;g&&(g=0,op[0]&&(_=0)),_;)try{if(f=1,y&&(t=op[0]&2?y.return:op[0]?y.throw||((t=y.return)&&t.call(y),0):y.next)&&!(t=t.call(y,op[1])).done)return t;switch(y=0,t&&(op=[op[0]&2,t.value]),op[0]){case 0:case 1:t=op;break;case 4:return _.label++,{value:op[1],done:!1};case 5:_.label++,y=op[1],op=[0];continue;case 7:op=_.ops.pop(),_.trys.pop();continue;default:if(t=_.trys,!(t=t.length>0&&t[t.length-1])&&(op[0]===6||op[0]===2)){_=0;continue}if(op[0]===3&&(!t||op[1]>t[0]&&op[1]<t[3])){_.label=op[1];break}if(op[0]===6&&_.label<t[1]){_.label=t[1],t=op;break}if(t&&_.label<t[2]){_.label=t[2],_.ops.push(op);break}t[2]&&_.ops.pop(),_.trys.pop();continue}op=body.call(thisArg,_)}catch(e){op=[6,e],y=0}finally{f=t=0}if(op[0]&5)throw op[1];return{value:op[0]?op[1]:void 0,done:!0}}},__await=function(v){return this instanceof __await?(this.v=v,this):new __await(v)},__asyncGenerator=function(thisArg,_arguments,generator){if(!Symbol.asyncIterator)throw new TypeError("Symbol.asyncIterator is not defined.");var g=generator.apply(thisArg,_arguments||[]),i,q=[];return i=Object.create((typeof AsyncIterator=="function"?AsyncIterator:Object).prototype),verb("next"),verb("throw"),verb("return",awaitReturn),i[Symbol.asyncIterator]=function(){return this},i;function awaitReturn(f){return function(v){return Promise.resolve(v).then(f,reject)}}function verb(n,f){g[n]&&(i[n]=function(v){return new Promise(function(a,b){q.push([n,v,a,b])>1||resume(n,v)})},f&&(i[n]=f(i[n])))}function resume(n,v){try{step(g[n](v))}catch(e){settle(q[0][3],e)}}function step(r){r.value instanceof __await?Promise.resolve(r.value.v).then(fulfill,reject):settle(q[0][2],r)}function fulfill(value){resume("next",value)}function reject(value){resume("throw",value)}function settle(f,v){f(v),q.shift(),q.length&&resume(q[0][0],q[0][1])}},__read$1=function(o,n){var m=typeof Symbol=="function"&&o[Symbol.iterator];if(!m)return o;var i=m.call(o),r,ar=[],e;try{for(;(n===void 0||n-- >0)&&!(r=i.next()).done;)ar.push(r.value)}catch(error){e={error}}finally{try{r&&!r.done&&(m=i.return)&&m.call(i)}finally{if(e)throw e.error}}return ar},__spreadArray$1=function(to,from,pack){if(pack||arguments.length===2)for(var i=0,l=from.length,ar;i<l;i++)(ar||!(i in from))&&(ar||(ar=Array.prototype.slice.call(from,0,i)),ar[i]=from[i]);return to.concat(ar||Array.prototype.slice.call(from))},__values=function(o){var s=typeof Symbol=="function"&&Symbol.iterator,m=s&&o[s],i=0;if(m)return m.call(o);if(o&&typeof o.length=="number")return{next:function(){return o&&i>=o.length&&(o=void 0),{value:o&&o[i++],done:!o}}};throw new TypeError(s?"Object is not iterable.":"Symbol.iterator is not defined.")},HeapAsync=(function(){function HeapAsync2(compareOrOptions){var _this=this,_a,_b;this.heapArray=[],this._limit=0,this.isEqual=HeapAsync2.defaultIsEqual,this.offer=this.add,this.element=this.peek,this.poll=this.pop,this._invertedCompare=function(a,b){return _this.compare(a,b).then(function(res){return-1*res})},typeof compareOrOptions=="function"?this.compare=compareOrOptions:compareOrOptions?(this.compare=(_a=compareOrOptions.compare)!==null&&_a!==void 0?_a:HeapAsync2.minComparator,this.isEqual=(_b=compareOrOptions.isEqual)!==null&&_b!==void 0?_b:HeapAsync2.defaultIsEqual):this.compare=HeapAsync2.minComparator}return HeapAsync2.getChildrenIndexOf=function(idx){return[idx*2+1,idx*2+2]},HeapAsync2.getParentIndexOf=function(idx){if(idx<=0)return-1;var whichChildren=idx%2?1:2;return Math.floor((idx-whichChildren)/2)},HeapAsync2.getSiblingIndexOf=function(idx){if(idx<=0)return-1;var whichChildren=idx%2?1:-1;return idx+whichChildren},HeapAsync2.minComparator=function(a,b){return __awaiter(this,void 0,void 0,function(){return __generator$1(this,function(_a){return a>b?[2,1]:a<b?[2,-1]:[2,0]})})},HeapAsync2.maxComparator=function(a,b){return __awaiter(this,void 0,void 0,function(){return __generator$1(this,function(_a){return b>a?[2,1]:b<a?[2,-1]:[2,0]})})},HeapAsync2.minComparatorNumber=function(a,b){return __awaiter(this,void 0,void 0,function(){return __generator$1(this,function(_a){return[2,a-b]})})},HeapAsync2.maxComparatorNumber=function(a,b){return __awaiter(this,void 0,void 0,function(){return __generator$1(this,function(_a){return[2,b-a]})})},HeapAsync2.defaultIsEqual=function(a,b){return __awaiter(this,void 0,void 0,function(){return __generator$1(this,function(_a){return[2,a===b]})})},HeapAsync2.print=function(heap){function deep(i2){var pi=HeapAsync2.getParentIndexOf(i2);return Math.floor(Math.log2(pi+1))}function repeat(str,times){for(var out="";times>0;--times)out+=str;return out}for(var node=0,lines=[],maxLines=deep(heap.length-1)+2,maxLength=0;node<heap.length;){var i=deep(node)+1;node===0&&(i=0);var nodeText=String(heap.get(node));nodeText.length>maxLength&&(maxLength=nodeText.length),lines[i]=lines[i]||[],lines[i].push(nodeText),node+=1}return lines.map(function(line,i2){var times=Math.pow(2,maxLines-i2)-1;return repeat(" ",Math.floor(times/2)*maxLength)+line.map(function(el){var half=(maxLength-el.length)/2;return repeat(" ",Math.ceil(half))+el+repeat(" ",Math.floor(half))}).join(repeat(" ",times*maxLength))}).join(`
`)},HeapAsync2.heapify=function(arr,compare2){return __awaiter(this,void 0,void 0,function(){var heap;return __generator$1(this,function(_a){switch(_a.label){case 0:return heap=new HeapAsync2(compare2),heap.heapArray=arr,[4,heap.init()];case 1:return _a.sent(),[2,heap]}})})},HeapAsync2.heappop=function(heapArr,compare2){var heap=new HeapAsync2(compare2);return heap.heapArray=heapArr,heap.pop()},HeapAsync2.heappush=function(heapArr,item,compare2){return __awaiter(this,void 0,void 0,function(){var heap;return __generator$1(this,function(_a){switch(_a.label){case 0:return heap=new HeapAsync2(compare2),heap.heapArray=heapArr,[4,heap.push(item)];case 1:return _a.sent(),[2]}})})},HeapAsync2.heappushpop=function(heapArr,item,compare2){var heap=new HeapAsync2(compare2);return heap.heapArray=heapArr,heap.pushpop(item)},HeapAsync2.heapreplace=function(heapArr,item,compare2){var heap=new HeapAsync2(compare2);return heap.heapArray=heapArr,heap.replace(item)},HeapAsync2.heaptop=function(heapArr,n,compare2){n===void 0&&(n=1);var heap=new HeapAsync2(compare2);return heap.heapArray=heapArr,heap.top(n)},HeapAsync2.heapbottom=function(heapArr,n,compare2){n===void 0&&(n=1);var heap=new HeapAsync2(compare2);return heap.heapArray=heapArr,heap.bottom(n)},HeapAsync2.nlargest=function(n,iterable,compare2){return __awaiter(this,void 0,void 0,function(){var heap;return __generator$1(this,function(_a){switch(_a.label){case 0:return heap=new HeapAsync2(compare2),heap.heapArray=__spreadArray$1([],__read$1(iterable),!1),[4,heap.init()];case 1:return _a.sent(),[2,heap.top(n)]}})})},HeapAsync2.nsmallest=function(n,iterable,compare2){return __awaiter(this,void 0,void 0,function(){var heap;return __generator$1(this,function(_a){switch(_a.label){case 0:return heap=new HeapAsync2(compare2),heap.heapArray=__spreadArray$1([],__read$1(iterable),!1),[4,heap.init()];case 1:return _a.sent(),[2,heap.bottom(n)]}})})},HeapAsync2.prototype.add=function(element){return __awaiter(this,void 0,void 0,function(){var worstIdx;return __generator$1(this,function(_a){switch(_a.label){case 0:return this._limit>0?this.heapArray.length>this._limit?[4,this._applyLimit()]:[3,2]:[3,6];case 1:_a.sent(),_a.label=2;case 2:return this.heapArray.length>=this._limit?[4,this._worstIndex()]:[3,6];case 3:return worstIdx=_a.sent(),[4,this.compare(element,this.heapArray[worstIdx])];case 4:return _a.sent()>=0?[2,!1]:(this.heapArray[worstIdx]=element,[4,this._sortNodeUp(worstIdx)]);case 5:return _a.sent(),[2,!0];case 6:return[4,this._sortNodeUp(this.heapArray.push(element)-1)];case 7:return _a.sent(),[2,!0]}})})},HeapAsync2.prototype.addAll=function(elements){return __awaiter(this,void 0,void 0,function(){var start,length,j,i;return __generator$1(this,function(_a){switch(_a.label){case 0:for(start=this.length,length=elements.length,j=0;j<length;j++)this.heapArray.push(elements[j]);i=start,_a.label=1;case 1:return i<this.heapArray.length?[4,this._sortNodeUp(i)]:[3,4];case 2:_a.sent(),_a.label=3;case 3:return i++,[3,1];case 4:return[4,this._applyLimit()];case 5:return _a.sent(),[2,!0]}})})},HeapAsync2.prototype.bottom=function(){return __awaiter(this,arguments,void 0,function(n){return n===void 0&&(n=1),__generator$1(this,function(_a){return this.heapArray.length===0||n<=0?[2,[]]:this.heapArray.length===1?[2,[this.heapArray[0]]]:n>=this.heapArray.length?[2,__spreadArray$1([],__read$1(this.heapArray),!1)]:[2,this._bottomN_push(~~n)]})})},HeapAsync2.prototype.check=function(){return __awaiter(this,void 0,void 0,function(){var j,el,children,children_1,children_1_1,ch,e_1_1,e_1,_a;return __generator$1(this,function(_b){switch(_b.label){case 0:j=0,_b.label=1;case 1:if(!(j<this.heapArray.length))return[3,10];el=this.heapArray[j],children=this.getChildrenOf(j),_b.label=2;case 2:_b.trys.push([2,7,8,9]),children_1=(e_1=void 0,__values(children)),children_1_1=children_1.next(),_b.label=3;case 3:return children_1_1.done?[3,6]:(ch=children_1_1.value,[4,this.compare(el,ch)]);case 4:if(_b.sent()>0)return[2,el];_b.label=5;case 5:return children_1_1=children_1.next(),[3,3];case 6:return[3,9];case 7:return e_1_1=_b.sent(),e_1={error:e_1_1},[3,9];case 8:try{children_1_1&&!children_1_1.done&&(_a=children_1.return)&&_a.call(children_1)}finally{if(e_1)throw e_1.error}return[7];case 9:return++j,[3,1];case 10:return[2]}})})},HeapAsync2.prototype.clear=function(){this.heapArray=[]},HeapAsync2.prototype.clone=function(){var cloned=new HeapAsync2(this.comparator());return cloned.heapArray=this.toArray(),cloned._limit=this._limit,cloned.isEqual=this.isEqual,cloned},HeapAsync2.prototype.comparator=function(){return this.compare},HeapAsync2.prototype.contains=function(o,fn){return __awaiter(this,void 0,void 0,function(){return __generator$1(this,function(_a){switch(_a.label){case 0:return[4,this.indexOf(o,fn)];case 1:return[2,_a.sent()!==-1]}})})},HeapAsync2.prototype.indexOf=function(element,callbackFn){return __awaiter(this,void 0,void 0,function(){var arr,len,isEqual,i;return __generator$1(this,function(_a){switch(_a.label){case 0:if(arr=this.heapArray,len=arr.length,len===0)return[2,-1];if(isEqual=callbackFn??this.isEqual,isEqual===HeapAsync2.defaultIsEqual)return[2,arr.indexOf(element)];i=0,_a.label=1;case 1:return i<len?[4,isEqual(arr[i],element)]:[3,4];case 2:if(_a.sent())return[2,i];_a.label=3;case 3:return i++,[3,1];case 4:return[2,-1]}})})},HeapAsync2.prototype.indexOfEvery=function(element,callbackFn){return __awaiter(this,void 0,void 0,function(){var arr,len,isEqual,result,i,i;return __generator$1(this,function(_a){switch(_a.label){case 0:if(arr=this.heapArray,len=arr.length,len===0)return[2,[]];if(isEqual=callbackFn??this.isEqual,result=[],isEqual!==HeapAsync2.defaultIsEqual)return[3,1];for(i=0;i<len;i++)arr[i]===element&&result.push(i);return[3,5];case 1:i=0,_a.label=2;case 2:return i<len?[4,isEqual(arr[i],element)]:[3,5];case 3:_a.sent()&&result.push(i),_a.label=4;case 4:return i++,[3,2];case 5:return[2,result]}})})},HeapAsync2.prototype.init=function(array){return __awaiter(this,void 0,void 0,function(){var i;return __generator$1(this,function(_a){switch(_a.label){case 0:array&&(this.heapArray=__spreadArray$1([],__read$1(array),!1)),i=HeapAsync2.getParentIndexOf(this.length-1),_a.label=1;case 1:return i>=0?[4,this._sortNodeDown(i)]:[3,4];case 2:_a.sent(),_a.label=3;case 3:return--i,[3,1];case 4:return[4,this._applyLimit()];case 5:return _a.sent(),[2]}})})},HeapAsync2.prototype.isEmpty=function(){return this.length===0},HeapAsync2.prototype.leafs=function(){if(this.heapArray.length===0)return[];var pi=HeapAsync2.getParentIndexOf(this.heapArray.length-1);return this.heapArray.slice(pi+1)},Object.defineProperty(HeapAsync2.prototype,"length",{get:function(){return this.heapArray.length},enumerable:!1,configurable:!0}),Object.defineProperty(HeapAsync2.prototype,"limit",{get:function(){return this._limit},set:function(_l){_l<=0||!isFinite(_l)?this._limit=0:this._limit=Math.floor(_l)},enumerable:!1,configurable:!0}),HeapAsync2.prototype.setLimit=function(_l){return __awaiter(this,void 0,void 0,function(){return __generator$1(this,function(_a){switch(_a.label){case 0:return this.limit=_l,[4,this._applyLimit()];case 1:return _a.sent(),_l<0||isNaN(_l)?[2,NaN]:[2,this._limit]}})})},HeapAsync2.prototype.peek=function(){return this.heapArray[0]},HeapAsync2.prototype.pop=function(){return __awaiter(this,void 0,void 0,function(){var last;return __generator$1(this,function(_a){return last=this.heapArray.pop(),this.length>0&&last!==void 0?[2,this.replace(last)]:[2,last]})})},HeapAsync2.prototype.push=function(){for(var elements=[],_i=0;_i<arguments.length;_i++)elements[_i]=arguments[_i];return __awaiter(this,void 0,void 0,function(){return __generator$1(this,function(_a){return elements.length<1?[2,!1]:elements.length===1?[2,this.add(elements[0])]:[2,this.addAll(elements)]})})},HeapAsync2.prototype.pushpop=function(element){return __awaiter(this,void 0,void 0,function(){var _a,_b;return __generator$1(this,function(_c){switch(_c.label){case 0:return _a=this.heapArray.length>0,_a?[4,this.compare(this.heapArray[0],element)]:[3,2];case 1:_a=_c.sent()<0,_c.label=2;case 2:return _a?(_b=__read$1([this.heapArray[0],element],2),element=_b[0],this.heapArray[0]=_b[1],[4,this._sortNodeDown(0)]):[3,4];case 3:_c.sent(),_c.label=4;case 4:return[2,element]}})})},HeapAsync2.prototype.remove=function(o,fn){return __awaiter(this,void 0,void 0,function(){var idx;return __generator$1(this,function(_a){switch(_a.label){case 0:return this.heapArray.length?o!==void 0?[3,2]:[4,this.pop()]:[2,!1];case 1:return _a.sent(),[2,!0];case 2:return[4,this.indexOf(o,fn)];case 3:return idx=_a.sent(),idx===-1?[2,!1]:[4,this._removeAt(idx)];case 4:return _a.sent(),[2,!0]}})})},HeapAsync2.prototype.replace=function(element){return __awaiter(this,void 0,void 0,function(){var peek;return __generator$1(this,function(_a){switch(_a.label){case 0:return peek=this.heapArray[0],this.heapArray[0]=element,[4,this._sortNodeDown(0)];case 1:return _a.sent(),[2,peek]}})})},HeapAsync2.prototype.size=function(){return this.length},HeapAsync2.prototype.top=function(){return __awaiter(this,arguments,void 0,function(n){return n===void 0&&(n=1),__generator$1(this,function(_a){return this.heapArray.length===0||n<=0?[2,[]]:this.heapArray.length===1||n===1?[2,[this.heapArray[0]]]:n>=this.heapArray.length?[2,__spreadArray$1([],__read$1(this.heapArray),!1)]:[2,this._topN_fill(~~n)]})})},HeapAsync2.prototype.toArray=function(){return __spreadArray$1([],__read$1(this.heapArray),!1)},HeapAsync2.prototype.toString=function(){return this.heapArray.toString()},HeapAsync2.prototype.get=function(i){return this.heapArray[i]},HeapAsync2.prototype.getChildrenOf=function(idx){var _this=this;return HeapAsync2.getChildrenIndexOf(idx).map(function(i){return _this.heapArray[i]}).filter(function(e){return e!==void 0})},HeapAsync2.prototype.getParentOf=function(idx){var pi=HeapAsync2.getParentIndexOf(idx);return this.heapArray[pi]},HeapAsync2.prototype[Symbol.asyncIterator]=function(){return this.sortedIterator()},HeapAsync2.prototype.drain=function(){return __asyncGenerator(this,arguments,function(){return __generator$1(this,function(_a){switch(_a.label){case 0:return this.length?[4,__await(this.pop())]:[3,4];case 1:return[4,__await.apply(void 0,[_a.sent()])];case 2:return[4,_a.sent()];case 3:return _a.sent(),[3,0];case 4:return[2]}})})},HeapAsync2.prototype.iterator=function(){return this.toArray()},HeapAsync2.prototype.sortedIterator=function(){return __asyncGenerator(this,arguments,function(){var arr,length,compare2,frontier,idx,left,last,size,i,node,value,c,_a,right,j,rightValue,p;return __generator$1(this,function(_b){switch(_b.label){case 0:return arr=this.heapArray,length=arr.length,length!==0?[3,2]:[4,__await(void 0)];case 1:return[2,_b.sent()];case 2:compare2=this.compare,frontier=[0],_b.label=3;case 3:return idx=frontier[0],[4,__await(arr[idx])];case 4:return[4,_b.sent()];case 5:if(_b.sent(),this.heapArray!==arr||arr.length!==length)throw new Error("Heap modified during iteration, use drain() to consume it");if(left=2*idx+1,left<length)frontier[0]=left;else{if(last=frontier.pop(),!frontier.length)return[3,15];frontier[0]=last}size=frontier.length,i=0,node=frontier[0],value=arr[node],c=1,_b.label=6;case 6:return c<size?(_a=c+1<size,_a?[4,__await(compare2(arr[frontier[c+1]],arr[frontier[c]]))]:[3,8]):[3,10];case 7:_a=_b.sent()<0,_b.label=8;case 8:return _a&&c++,[4,__await(compare2(arr[frontier[c]],value))];case 9:return _b.sent()>=0?[3,10]:(frontier[i]=frontier[c],i=c,c=2*i+1,[3,6]);case 10:if(frontier[i]=node,right=left+1,!(right<length))return[3,14];j=frontier.length,rightValue=arr[right],_b.label=11;case 11:return j>0?(p=j-1>>1,[4,__await(compare2(rightValue,arr[frontier[p]]))]):[3,13];case 12:return _b.sent()>=0?[3,13]:(frontier[j]=frontier[p],j=p,[3,11]);case 13:frontier[j]=right,_b.label=14;case 14:return[3,3];case 15:return[2]}})})},HeapAsync2.prototype._removeAt=function(idx){return __awaiter(this,void 0,void 0,function(){return __generator$1(this,function(_a){switch(_a.label){case 0:return idx!==0?[3,2]:[4,this.pop()];case 1:return _a.sent(),[3,6];case 2:return idx!==this.heapArray.length-1?[3,3]:(this.heapArray.pop(),[3,6]);case 3:return this.heapArray[idx]=this.heapArray.pop(),[4,this._sortNodeUp(idx)];case 4:return _a.sent(),[4,this._sortNodeDown(idx)];case 5:_a.sent(),_a.label=6;case 6:return[2]}})})},HeapAsync2.prototype._applyLimit=function(){return __awaiter(this,void 0,void 0,function(){var n,len,rm,evictCost,popCost,j,w,kept,i,_a,_b;return __generator$1(this,function(_c){switch(_c.label){case 0:if(n=this._limit,n<=0||n>=this.heapArray.length)return[2];if(len=this.heapArray.length,rm=len-n,evictCost=rm*(len>>1),popCost=n*Math.ceil(Math.log2(len+1)),!(evictCost<=popCost))return[3,7];j=0,_c.label=1;case 1:return j<rm?[4,this._worstIndex()]:[3,6];case 2:return w=_c.sent(),w!==this.heapArray.length-1?[3,3]:(this.heapArray.pop(),[3,5]);case 3:return this.heapArray[w]=this.heapArray.pop(),[4,this._sortNodeUp(w)];case 4:_c.sent(),_c.label=5;case 5:return j++,[3,1];case 6:return[3,12];case 7:kept=new Array(n),i=0,_c.label=8;case 8:return i<n?(_a=kept,_b=i,[4,this.pop()]):[3,11];case 9:_a[_b]=_c.sent(),_c.label=10;case 10:return i++,[3,8];case 11:this.heapArray=kept,_c.label=12;case 12:return[2]}})})},HeapAsync2.prototype._bottomN_push=function(n){return __awaiter(this,void 0,void 0,function(){var bottomHeap,startAt,parentStartAt,indices,i,arr,q,i;return __generator$1(this,function(_a){switch(_a.label){case 0:return bottomHeap=new HeapAsync2(this.compare),bottomHeap.heapArray=this.heapArray.slice(-n),[4,bottomHeap.init()];case 1:for(_a.sent(),startAt=this.heapArray.length-1-n,parentStartAt=HeapAsync2.getParentIndexOf(startAt),indices=[],i=startAt;i>parentStartAt;--i)indices.push(i);arr=this.heapArray,q=0,_a.label=2;case 2:return q<indices.length?(i=indices[q],[4,this.compare(arr[i],bottomHeap.peek())]):[3,6];case 3:return _a.sent()>0?[4,bottomHeap.replace(arr[i])]:[3,5];case 4:_a.sent(),i%2&&indices.push(HeapAsync2.getParentIndexOf(i)),_a.label=5;case 5:return q++,[3,2];case 6:return[2,bottomHeap.toArray()]}})})},HeapAsync2.prototype._moveNode=function(j,k){var temp=this.heapArray[j];this.heapArray[j]=this.heapArray[k],this.heapArray[k]=temp},HeapAsync2.prototype._sortNodeDown=function(i){return __awaiter(this,void 0,void 0,function(){var length,originalIndex,value,left,right,best,_a;return __generator$1(this,function(_b){switch(_b.label){case 0:length=this.heapArray.length,originalIndex=i,value=this.heapArray[i],left=2*i+1,_b.label=1;case 1:return left<length?(right=left+1,_a=right>=length,_a?[3,3]:[4,this.compare(this.heapArray[left],this.heapArray[right])]):[3,5];case 2:_a=_b.sent()<0,_b.label=3;case 3:return best=_a?left:right,[4,this.compare(this.heapArray[best],value)];case 4:if(_b.sent()<0)this.heapArray[i]=this.heapArray[best],i=best,left=2*i+1;else return[3,5];return[3,1];case 5:return i!==originalIndex&&(this.heapArray[i]=value),[2]}})})},HeapAsync2.prototype._sortNodeUp=function(i){return __awaiter(this,void 0,void 0,function(){var value,originalIndex,pi;return __generator$1(this,function(_a){switch(_a.label){case 0:value=this.heapArray[i],originalIndex=i,_a.label=1;case 1:return i>0?(pi=HeapAsync2.getParentIndexOf(i),[4,this.compare(value,this.heapArray[pi])]):[3,3];case 2:if(_a.sent()<0)this.heapArray[i]=this.heapArray[pi],i=pi;else return[3,3];return[3,1];case 3:return i!==originalIndex&&(this.heapArray[i]=value),[2]}})})},HeapAsync2.prototype._topN_push=function(n){return __awaiter(this,void 0,void 0,function(){var topHeap,indices,arr,q,i,result,peekVal,idx;return __generator$1(this,function(_a){switch(_a.label){case 0:topHeap=new HeapAsync2(this._invertedCompare),indices=[0],arr=this.heapArray,q=0,_a.label=1;case 1:return q<indices.length?(i=indices[q],i<arr.length?topHeap.length<n?[4,topHeap.push(arr[i])]:[3,3]:[3,6]):[3,7];case 2:return _a.sent(),indices.push.apply(indices,__spreadArray$1([],__read$1(HeapAsync2.getChildrenIndexOf(i)),!1)),[3,6];case 3:return[4,this.compare(arr[i],topHeap.peek())];case 4:return _a.sent()<0?[4,topHeap.replace(arr[i])]:[3,6];case 5:_a.sent(),indices.push.apply(indices,__spreadArray$1([],__read$1(HeapAsync2.getChildrenIndexOf(i)),!1)),_a.label=6;case 6:return q++,[3,1];case 7:return result=topHeap.toArray(),peekVal=arr[0],idx=result.indexOf(peekVal),idx>0&&(result[idx]=result[0],result[0]=peekVal),[2,result]}})})},HeapAsync2.prototype._topN_fill=function(n){return __awaiter(this,void 0,void 0,function(){var heapArray,topHeap,branch,indices,i,q,i,result,peekVal,idx;return __generator$1(this,function(_a){switch(_a.label){case 0:return heapArray=this.heapArray,topHeap=new HeapAsync2(this._invertedCompare),topHeap.heapArray=heapArray.slice(0,n),[4,topHeap.init()];case 1:for(_a.sent(),branch=HeapAsync2.getParentIndexOf(n-1)+1,indices=[],i=branch;i<n;++i)indices.push.apply(indices,__spreadArray$1([],__read$1(HeapAsync2.getChildrenIndexOf(i).filter(function(l){return l<heapArray.length})),!1));(n-1)%2&&indices.push(n),q=0,_a.label=2;case 2:return q<indices.length?(i=indices[q],i<heapArray.length?[4,this.compare(heapArray[i],topHeap.peek())]:[3,5]):[3,6];case 3:return _a.sent()<0?[4,topHeap.replace(heapArray[i])]:[3,5];case 4:_a.sent(),indices.push.apply(indices,__spreadArray$1([],__read$1(HeapAsync2.getChildrenIndexOf(i)),!1)),_a.label=5;case 5:return q++,[3,2];case 6:return result=topHeap.toArray(),peekVal=heapArray[0],idx=result.indexOf(peekVal),idx>0&&(result[idx]=result[0],result[0]=peekVal),[2,result]}})})},HeapAsync2.prototype._topN_heap=function(n){return __awaiter(this,void 0,void 0,function(){var topHeap,result,i,_a,_b;return __generator$1(this,function(_c){switch(_c.label){case 0:topHeap=this.clone(),result=[],i=0,_c.label=1;case 1:return i<n?(_b=(_a=result).push,[4,topHeap.pop()]):[3,4];case 2:_b.apply(_a,[_c.sent()]),_c.label=3;case 3:return++i,[3,1];case 4:return[2,result]}})})},HeapAsync2.prototype._topIdxOf=function(list){return __awaiter(this,void 0,void 0,function(){var idx,top,i,comp;return __generator$1(this,function(_a){switch(_a.label){case 0:if(!list.length)return[2,-1];idx=0,top=list[idx],i=1,_a.label=1;case 1:return i<list.length?[4,this.compare(list[i],top)]:[3,4];case 2:comp=_a.sent(),comp<0&&(idx=i,top=list[i]),_a.label=3;case 3:return++i,[3,1];case 4:return[2,idx]}})})},HeapAsync2.prototype._topOf=function(){for(var list=[],_i=0;_i<arguments.length;_i++)list[_i]=arguments[_i];return __awaiter(this,void 0,void 0,function(){var heap;return __generator$1(this,function(_a){switch(_a.label){case 0:return heap=new HeapAsync2(this.compare),[4,heap.init(list)];case 1:return _a.sent(),[2,heap.peek()]}})})},HeapAsync2.prototype._worstIndex=function(){return __awaiter(this,void 0,void 0,function(){var arr,len,start,worstIdx,worst,i,el;return __generator$1(this,function(_a){switch(_a.label){case 0:if(arr=this.heapArray,len=arr.length,len===0)return[2,-1];if(start=len>>1,worstIdx=start,start===len-1)return[2,worstIdx];worst=arr[start],i=start+1,_a.label=1;case 1:return i<len?(el=arr[i],[4,this.compare(el,worst)]):[3,4];case 2:_a.sent()>0&&(worstIdx=i,worst=el),_a.label=3;case 3:return i++,[3,1];case 4:return[2,worstIdx]}})})},HeapAsync2})(),__generator=function(thisArg,body){var _={label:0,sent:function(){if(t[0]&1)throw t[1];return t[1]},trys:[],ops:[]},f,y,t,g=Object.create((typeof Iterator=="function"?Iterator:Object).prototype);return g.next=verb(0),g.throw=verb(1),g.return=verb(2),typeof Symbol=="function"&&(g[Symbol.iterator]=function(){return this}),g;function verb(n){return function(v){return step([n,v])}}function step(op){if(f)throw new TypeError("Generator is already executing.");for(;g&&(g=0,op[0]&&(_=0)),_;)try{if(f=1,y&&(t=op[0]&2?y.return:op[0]?y.throw||((t=y.return)&&t.call(y),0):y.next)&&!(t=t.call(y,op[1])).done)return t;switch(y=0,t&&(op=[op[0]&2,t.value]),op[0]){case 0:case 1:t=op;break;case 4:return _.label++,{value:op[1],done:!1};case 5:_.label++,y=op[1],op=[0];continue;case 7:op=_.ops.pop(),_.trys.pop();continue;default:if(t=_.trys,!(t=t.length>0&&t[t.length-1])&&(op[0]===6||op[0]===2)){_=0;continue}if(op[0]===3&&(!t||op[1]>t[0]&&op[1]<t[3])){_.label=op[1];break}if(op[0]===6&&_.label<t[1]){_.label=t[1],t=op;break}if(t&&_.label<t[2]){_.label=t[2],_.ops.push(op);break}t[2]&&_.ops.pop(),_.trys.pop();continue}op=body.call(thisArg,_)}catch(e){op=[6,e],y=0}finally{f=t=0}if(op[0]&5)throw op[1];return{value:op[0]?op[1]:void 0,done:!0}}},__read=function(o,n){var m=typeof Symbol=="function"&&o[Symbol.iterator];if(!m)return o;var i=m.call(o),r,ar=[],e;try{for(;(n===void 0||n-- >0)&&!(r=i.next()).done;)ar.push(r.value)}catch(error){e={error}}finally{try{r&&!r.done&&(m=i.return)&&m.call(i)}finally{if(e)throw e.error}}return ar},__spreadArray=function(to,from,pack){if(pack||arguments.length===2)for(var i=0,l=from.length,ar;i<l;i++)(ar||!(i in from))&&(ar||(ar=Array.prototype.slice.call(from,0,i)),ar[i]=from[i]);return to.concat(ar||Array.prototype.slice.call(from))};var Heap=(function(){function Heap2(compareOrOptions){var _this=this,_a,_b;this.heapArray=[],this._limit=0,this.isEqual=Heap2.defaultIsEqual,this.offer=this.add,this.element=this.peek,this.poll=this.pop,this.removeAll=this.clear,this._invertedCompare=function(a,b){return-1*_this.compare(a,b)},typeof compareOrOptions=="function"?this.compare=compareOrOptions:compareOrOptions?(this.compare=(_a=compareOrOptions.compare)!==null&&_a!==void 0?_a:Heap2.minComparator,this.isEqual=(_b=compareOrOptions.isEqual)!==null&&_b!==void 0?_b:Heap2.defaultIsEqual):this.compare=Heap2.minComparator}return Heap2.getChildrenIndexOf=function(idx){return[idx*2+1,idx*2+2]},Heap2.getParentIndexOf=function(idx){return idx<=0?-1:idx-1>>1},Heap2.getSiblingIndexOf=function(idx){if(idx<=0)return-1;var whichChildren=idx%2?1:-1;return idx+whichChildren},Heap2.minComparator=function(a,b){return a>b?1:a<b?-1:0},Heap2.maxComparator=function(a,b){return b>a?1:b<a?-1:0},Heap2.minComparatorNumber=function(a,b){return a-b},Heap2.maxComparatorNumber=function(a,b){return b-a},Heap2.defaultIsEqual=function(a,b){return a===b},Heap2.print=function(heap){function deep(i2){var pi=Heap2.getParentIndexOf(i2);return Math.floor(Math.log2(pi+1))}function repeat(str,times){for(var out="";times>0;--times)out+=str;return out}for(var node=0,lines=[],maxLines=deep(heap.length-1)+2,maxLength=0;node<heap.length;){var i=deep(node)+1;node===0&&(i=0);var nodeText=String(heap.get(node));nodeText.length>maxLength&&(maxLength=nodeText.length),lines[i]=lines[i]||[],lines[i].push(nodeText),node+=1}return lines.map(function(line,i2){var times=Math.pow(2,maxLines-i2)-1;return repeat(" ",Math.floor(times/2)*maxLength)+line.map(function(el){var half=(maxLength-el.length)/2;return repeat(" ",Math.ceil(half))+el+repeat(" ",Math.floor(half))}).join(repeat(" ",times*maxLength))}).join(`
`)},Heap2.heapify=function(arr,compare2){var heap=new Heap2(compare2);return heap.heapArray=arr,heap.init(),heap},Heap2.heappop=function(heapArr,compare2){var heap=new Heap2(compare2);return heap.heapArray=heapArr,heap.pop()},Heap2.heappush=function(heapArr,item,compare2){var heap=new Heap2(compare2);heap.heapArray=heapArr,heap.push(item)},Heap2.heappushpop=function(heapArr,item,compare2){var heap=new Heap2(compare2);return heap.heapArray=heapArr,heap.pushpop(item)},Heap2.heapreplace=function(heapArr,item,compare2){var heap=new Heap2(compare2);return heap.heapArray=heapArr,heap.replace(item)},Heap2.heaptop=function(heapArr,n,compare2){n===void 0&&(n=1);var heap=new Heap2(compare2);return heap.heapArray=heapArr,heap.top(n)},Heap2.heapbottom=function(heapArr,n,compare2){n===void 0&&(n=1);var heap=new Heap2(compare2);return heap.heapArray=heapArr,heap.bottom(n)},Heap2.nlargest=function(n,iterable,compare2){var heap=new Heap2(compare2);return heap.heapArray=__spreadArray([],__read(iterable),!1),heap.init(),heap.top(n)},Heap2.nsmallest=function(n,iterable,compare2){var heap=new Heap2(compare2);return heap.heapArray=__spreadArray([],__read(iterable),!1),heap.init(),heap.bottom(n)},Heap2.prototype.add=function(element){if(this._limit>0&&this.heapArray.length>=this._limit){var worstIdx=this._worstIndex();return this.compare(element,this.heapArray[worstIdx])>=0?!1:(this.heapArray[worstIdx]=element,this._sortNodeUp(worstIdx),!0)}return this._sortNodeUp(this.heapArray.push(element)-1),!0},Heap2.prototype.addAll=function(elements){for(var start=this.length,length=elements.length,j=0;j<length;j++)this.heapArray.push(elements[j]);for(var i=start;i<this.heapArray.length;i++)this._sortNodeUp(i);return this._applyLimit(),!0},Heap2.prototype.bottom=function(n){return n===void 0&&(n=1),this.heapArray.length===0||n<=0?[]:this.heapArray.length===1?[this.heapArray[0]]:n>=this.heapArray.length?__spreadArray([],__read(this.heapArray),!1):this._bottomN_push(~~n)},Heap2.prototype.check=function(){var _this=this;return this.heapArray.find(function(el,j){return _this.getChildrenOf(j).some(function(ch){return _this.compare(el,ch)>0})})},Heap2.prototype.clear=function(){this.heapArray=[]},Heap2.prototype.clone=function(){var cloned=new Heap2(this.comparator());return cloned.heapArray=this.toArray(),cloned._limit=this._limit,cloned.isEqual=this.isEqual,cloned},Heap2.prototype.comparator=function(){return this.compare},Heap2.prototype.contains=function(o,callbackFn){return this.indexOf(o,callbackFn)!==-1},Heap2.prototype.init=function(array){array&&(this.heapArray=__spreadArray([],__read(array),!1));for(var i=Heap2.getParentIndexOf(this.length-1);i>=0;--i)this._sortNodeDown(i);this._applyLimit()},Heap2.prototype.isEmpty=function(){return this.length===0},Heap2.prototype.indexOf=function(element,callbackFn){var arr=this.heapArray,len=arr.length;if(len===0)return-1;var isEqual=callbackFn??this.isEqual;if(isEqual===Heap2.defaultIsEqual)return arr.indexOf(element);for(var i=0;i<len;i++)if(isEqual(arr[i],element))return i;return-1},Heap2.prototype.indexOfEvery=function(element,callbackFn){var arr=this.heapArray,len=arr.length;if(len===0)return[];var isEqual=callbackFn??this.isEqual,result=[];if(isEqual===Heap2.defaultIsEqual)for(var i=0;i<len;i++)arr[i]===element&&result.push(i);else for(var i=0;i<len;i++)isEqual(arr[i],element)&&result.push(i);return result},Heap2.prototype.leafs=function(){if(this.heapArray.length===0)return[];var pi=Heap2.getParentIndexOf(this.heapArray.length-1);return this.heapArray.slice(pi+1)},Object.defineProperty(Heap2.prototype,"length",{get:function(){return this.heapArray.length},enumerable:!1,configurable:!0}),Object.defineProperty(Heap2.prototype,"limit",{get:function(){return this._limit},set:function(_l){_l<=0||!isFinite(_l)?this._limit=0:this._limit=Math.floor(_l),this._applyLimit()},enumerable:!1,configurable:!0}),Heap2.prototype.setLimit=function(_l){return this.limit=_l,_l<0||isNaN(_l)?NaN:this._limit},Heap2.prototype.peek=function(){return this.heapArray[0]},Heap2.prototype.pop=function(){var last=this.heapArray.pop();return this.length>0&&last!==void 0?this.replace(last):last},Heap2.prototype.push=function(){for(var elements=[],_i=0;_i<arguments.length;_i++)elements[_i]=arguments[_i];return elements.length<1?!1:elements.length===1?this.add(elements[0]):this.addAll(elements)},Heap2.prototype.pushpop=function(element){var _a;return this.heapArray.length>0&&this.compare(this.heapArray[0],element)<0&&(_a=__read([this.heapArray[0],element],2),element=_a[0],this.heapArray[0]=_a[1],this._sortNodeDown(0)),element},Heap2.prototype.remove=function(o,callbackFn){if(!this.heapArray.length)return!1;if(o===void 0)return this.pop(),!0;var idx=this.indexOf(o,callbackFn);return idx===-1?!1:(this._removeAt(idx),!0)},Heap2.prototype.replace=function(element){var peek=this.heapArray[0];return this.heapArray[0]=element,this._sortNodeDown(0),peek},Heap2.prototype.size=function(){return this.length},Heap2.prototype.top=function(n){return n===void 0&&(n=1),this.heapArray.length===0||n<=0?[]:this.heapArray.length===1||n===1?[this.heapArray[0]]:n>=this.heapArray.length?__spreadArray([],__read(this.heapArray),!1):this._topN_fill(~~n)},Heap2.prototype.toArray=function(){return __spreadArray([],__read(this.heapArray),!1)},Heap2.prototype.toString=function(){return this.heapArray.toString()},Heap2.prototype.get=function(i){return this.heapArray[i]},Heap2.prototype.getChildrenOf=function(idx){var _this=this;return Heap2.getChildrenIndexOf(idx).map(function(i){return _this.heapArray[i]}).filter(function(e){return e!==void 0})},Heap2.prototype.getParentOf=function(idx){var pi=Heap2.getParentIndexOf(idx);return this.heapArray[pi]},Heap2.prototype[Symbol.iterator]=function(){return this.sortedIterator()},Heap2.prototype.drain=function(){return __generator(this,function(_a){switch(_a.label){case 0:return this.length?[4,this.pop()]:[3,2];case 1:return _a.sent(),[3,0];case 2:return[2]}})},Heap2.prototype.iterator=function(){return this.toArray()},Heap2.prototype.sortedIterator=function(){var arr,length,compare2,frontier,idx,left,last,size,i,node,value,c,right,j,rightValue,p;return __generator(this,function(_a){switch(_a.label){case 0:if(arr=this.heapArray,length=arr.length,length===0)return[2];compare2=this.compare,frontier=[0],_a.label=1;case 1:return idx=frontier[0],[4,arr[idx]];case 2:if(_a.sent(),this.heapArray!==arr||arr.length!==length)throw new Error("Heap modified during iteration, use drain() to consume it");if(left=2*idx+1,left<length)frontier[0]=left;else{if(last=frontier.pop(),!frontier.length)return[3,4];frontier[0]=last}for(size=frontier.length,i=0,node=frontier[0],value=arr[node],c=1;c<size&&(c+1<size&&compare2(arr[frontier[c+1]],arr[frontier[c]])<0&&c++,!(compare2(arr[frontier[c]],value)>=0));)frontier[i]=frontier[c],i=c,c=2*i+1;if(frontier[i]=node,right=left+1,right<length){for(j=frontier.length,rightValue=arr[right];j>0&&(p=j-1>>1,!(compare2(rightValue,arr[frontier[p]])>=0));)frontier[j]=frontier[p],j=p;frontier[j]=right}_a.label=3;case 3:return[3,1];case 4:return[2]}})},Heap2.prototype._removeAt=function(idx){idx===0?this.pop():idx===this.heapArray.length-1?this.heapArray.pop():(this.heapArray[idx]=this.heapArray.pop(),this._sortNodeUp(idx),this._sortNodeDown(idx))},Heap2.prototype._applyLimit=function(){var n=this._limit;if(!(n<=0||n>=this.heapArray.length)){var len=this.heapArray.length,rm=len-n,evictCost=rm*(len>>1),popCost=n*Math.ceil(Math.log2(len+1));if(evictCost<=popCost)for(var j=0;j<rm;j++){var w=this._worstIndex();w===this.heapArray.length-1?this.heapArray.pop():(this.heapArray[w]=this.heapArray.pop(),this._sortNodeUp(w))}else{for(var kept=new Array(n),i=0;i<n;i++)kept[i]=this.pop();this.heapArray=kept}}},Heap2.prototype._bottomN_push=function(n){var bottomHeap=new Heap2(this.compare);bottomHeap.heapArray=this.heapArray.slice(-n),bottomHeap.init();for(var startAt=this.heapArray.length-1-n,parentStartAt=Heap2.getParentIndexOf(startAt),indices=[],i=startAt;i>parentStartAt;--i)indices.push(i);for(var arr=this.heapArray,q=0;q<indices.length;q++){var i=indices[q];this.compare(arr[i],bottomHeap.peek())>0&&(bottomHeap.replace(arr[i]),i%2&&indices.push(Heap2.getParentIndexOf(i)))}return bottomHeap.toArray()},Heap2.prototype._moveNode=function(j,k){var temp=this.heapArray[j];this.heapArray[j]=this.heapArray[k],this.heapArray[k]=temp},Heap2.prototype._sortNodeDown=function(i){for(var length=this.heapArray.length,originalIndex=i,value=this.heapArray[i],left=2*i+1;left<length;){var right=left+1,best=right>=length||this.compare(this.heapArray[left],this.heapArray[right])<0?left:right;if(this.compare(this.heapArray[best],value)<0)this.heapArray[i]=this.heapArray[best],i=best,left=2*i+1;else break}i!==originalIndex&&(this.heapArray[i]=value)},Heap2.prototype._sortNodeUp=function(i){for(var value=this.heapArray[i],originalIndex=i;i>0;){var pi=Heap2.getParentIndexOf(i);if(this.compare(value,this.heapArray[pi])<0)this.heapArray[i]=this.heapArray[pi],i=pi;else break}i!==originalIndex&&(this.heapArray[i]=value)},Heap2.prototype._topN_push=function(n){for(var topHeap=new Heap2(this._invertedCompare),indices=[0],arr=this.heapArray,q=0;q<indices.length;q++){var i=indices[q];i<arr.length&&(topHeap.length<n?(topHeap.push(arr[i]),indices.push.apply(indices,__spreadArray([],__read(Heap2.getChildrenIndexOf(i)),!1))):this.compare(arr[i],topHeap.peek())<0&&(topHeap.replace(arr[i]),indices.push.apply(indices,__spreadArray([],__read(Heap2.getChildrenIndexOf(i)),!1))))}var result=topHeap.toArray(),peekVal=arr[0],idx=result.indexOf(peekVal);return idx>0&&(result[idx]=result[0],result[0]=peekVal),result},Heap2.prototype._topN_fill=function(n){var heapArray=this.heapArray,topHeap=new Heap2(this._invertedCompare);topHeap.heapArray=heapArray.slice(0,n),topHeap.init();for(var branch=Heap2.getParentIndexOf(n-1)+1,indices=[],i=branch;i<n;++i)indices.push.apply(indices,__spreadArray([],__read(Heap2.getChildrenIndexOf(i).filter(function(l){return l<heapArray.length})),!1));(n-1)%2&&indices.push(n);for(var q=0;q<indices.length;q++){var i=indices[q];i<heapArray.length&&this.compare(heapArray[i],topHeap.peek())<0&&(topHeap.replace(heapArray[i]),indices.push.apply(indices,__spreadArray([],__read(Heap2.getChildrenIndexOf(i)),!1)))}var result=topHeap.toArray(),peekVal=heapArray[0],idx=result.indexOf(peekVal);return idx>0&&(result[idx]=result[0],result[0]=peekVal),result},Heap2.prototype._topN_heap=function(n){for(var topHeap=this.clone(),result=[],i=0;i<n;++i)result.push(topHeap.pop());return result},Heap2.prototype._topIdxOf=function(list){if(!list.length)return-1;for(var idx=0,top=list[idx],i=1;i<list.length;++i){var comp=this.compare(list[i],top);comp<0&&(idx=i,top=list[i])}return idx},Heap2.prototype._topOf=function(){for(var list=[],_i=0;_i<arguments.length;_i++)list[_i]=arguments[_i];var heap=new Heap2(this.compare);return heap.init(list),heap.peek()},Heap2.prototype._worstIndex=function(){var arr=this.heapArray,len=arr.length;if(len===0)return-1;var start=len>>1,worstIdx=start;if(start===len-1)return worstIdx;for(var worst=arr[start],i=start+1;i<len;i++){var el=arr[i];this.compare(el,worst)>0&&(worstIdx=i,worst=el)}return worstIdx},Heap2})();var EventQueue=class{constructor(){this.minHeap=new Heap((a,b)=>a.time-b.time)}addEvent(event){this.minHeap.push(event)}getNextEvent(){return this.minHeap.pop()}containsEventOfType(type){return this.minHeap.toArray().some(event=>event.type==type)}containsEventOfTypeAndHrid(type,hrid){return this.minHeap.toArray().some(event=>event.type==type&&event.hrid==hrid)}clear(){this.minHeap=new Heap((a,b)=>a.time-b.time)}clearEventsForUnit(unit){this.clearMatching(event=>(event.source==unit||event.target==unit)&&event.type!=checkBuffExpirationEvent_default.type)}clearEventsOfType(type){this.clearMatching(event=>event.type==type)}clearMatching(fn){let cleared=!1,heapEvents=this.minHeap.toArray();for(let event of heapEvents)fn(event)&&(this.minHeap.remove(event),cleared=!0);return cleared}getMatching(fn){let heapEvents=this.minHeap.toArray();for(let event of heapEvents)if(fn(event))return event;return null}},eventQueue_default=EventQueue;var PlayerRespawnEvent=class _PlayerRespawnEvent extends combatEvent_default{static type="playerRespawn";constructor(time,hrid){super(_PlayerRespawnEvent.type,time),this.hrid=hrid}},playerRespawnEvent_default=PlayerRespawnEvent;var RegenTickEvent=class _RegenTickEvent extends combatEvent_default{static type="regenTick";constructor(time){super(_RegenTickEvent.type,time)}},regenTickEvent_default=RegenTickEvent;var StunExpirationEvent=class _StunExpirationEvent extends combatEvent_default{static type="stunExpiration";constructor(time,source){super(_StunExpirationEvent.type,time),this.source=source}},stunExpirationEvent_default=StunExpirationEvent;var BlindExpirationEvent=class _BlindExpirationEvent extends combatEvent_default{static type="blindExpiration";constructor(time,source){super(_BlindExpirationEvent.type,time),this.source=source}},blindExpirationEvent_default=BlindExpirationEvent;var SilenceExpirationEvent=class _SilenceExpirationEvent extends combatEvent_default{static type="silenceExpiration";constructor(time,source){super(_SilenceExpirationEvent.type,time),this.source=source}},silenceExpirationEvent_default=SilenceExpirationEvent;var CurseExpirationEvent=class _CurseExpirationEvent extends combatEvent_default{static type="curseExpiration";static maxCurseStacks=5;constructor(time,curseAmount,source){super(_CurseExpirationEvent.type,time),this.curseAmount=Math.min(curseAmount+1,_CurseExpirationEvent.maxCurseStacks),this.source=source}},curseExpirationEvent_default=CurseExpirationEvent;var WeakenExpirationEvent=class _WeakenExpirationEvent extends combatEvent_default{static type="weakenExpiration";static maxWeakenStacks=5;constructor(time,weakenAmount,source){super(_WeakenExpirationEvent.type,time),this.weakenAmount=Math.min(weakenAmount+1,_WeakenExpirationEvent.maxWeakenStacks),this.source=source}},weakenExpirationEvent_default=WeakenExpirationEvent;var FortifyExpirationEvent=class _FortifyExpirationEvent extends combatEvent_default{static type="fortifyExpiration";static maxFortifyStacks=3;constructor(time,fortifyAmount,source){super(_FortifyExpirationEvent.type,time),this.fortifyAmount=Math.min(fortifyAmount+1,_FortifyExpirationEvent.maxFortifyStacks),this.source=source}},fortifyExpirationEvent_default=FortifyExpirationEvent;var FuryExpirationEvent=class _FuryExpirationEvent extends combatEvent_default{static type="furyExpiration";constructor(time,furyAmount,source){super(_FuryExpirationEvent.type,time),this.furyAmount=furyAmount,this.source=source}},furyExpirationEvent_default=FuryExpirationEvent;var ProvokeExposeExpirationEvent=class _ProvokeExposeExpirationEvent extends combatEvent_default{static type="provokeExposeExpiration";constructor(time,source){super(_ProvokeExposeExpirationEvent.type,time),this.source=source}},provokeExposeExpirationEvent_default=ProvokeExposeExpirationEvent;var EnrageTickEvent=class _EnrageTickEvent extends combatEvent_default{static type="enrageTick";constructor(time,encounterTime){super(_EnrageTickEvent.type,time),this.encounterTime=encounterTime}},enrageTickEvent_default=EnrageTickEvent;var import_combatStyleDetailMap=__toESM(require_combatStyleDetailMap()),SimResult=class{constructor(zone,labyrinth,numberOfPlayers){this.deaths={},this.experienceGained={},this.encounters=0,this.attacks={},this.consumablesUsed={},this.hitpointsGained={},this.manapointsGained={},this.debuffOnLevelGap={},this.dropRateMultiplier={},this.rareFindMultiplier={},this.combatDropQuantity={},this.playerRanOutOfMana={player1:!1,player2:!1,player3:!1,player4:!1,player5:!1},this.playerRanOutOfManaTime={},this.manaUsed={},this.timeSpentAlive=[],this.bossSpawns=[],this.hitpointsSpent={},this.zoneName=zone?.hrid,this.difficultyTier=zone?.difficultyTier,this.labyrinthName=labyrinth?.monsterHrid,this.roomLevel=labyrinth?.roomLevel,this.isDungeon=!1,this.isLabyrinth=!!labyrinth,this.dungeonsCompleted=0,this.dungeonsFailed=0,this.maxWaveReached=0,this.numberOfPlayers=numberOfPlayers,this.maxEnrageStack=0,this.minDungenonTime=0,this.maxDungenonTime=0,this.lastDungeonFinishTime=0,this.lastEncounterFinishTime=0,this.labyAttemptCount=0,this.wipeEvents=[],this.timeSeriesData={timestamps:[],players:{}}}addWipeEvent(logs,simulationTime,wave){this.wipeEvents.push({simulationTime,logs,wave,timestamp:new Date().toISOString()})}addDeath(unit){this.deaths[unit.hrid]||(this.deaths[unit.hrid]=0),this.deaths[unit.hrid]+=1}updateTimeSpentAlive(name,alive,time){let i=this.timeSpentAlive.findIndex(e=>e.name===name);if(alive)i!==-1?(this.timeSpentAlive[i].alive=!0,this.timeSpentAlive[i].spawnedAt=time):this.timeSpentAlive.push({name,timeSpentAlive:0,spawnedAt:time,alive:!0,count:0});else{if(i===-1)return;let timeAlive=time-this.timeSpentAlive[i].spawnedAt;this.timeSpentAlive[i].alive=!1,this.timeSpentAlive[i].timeSpentAlive+=timeAlive,this.timeSpentAlive[i].count+=1}}updateDungenonFinish(beginFlag,finishTime){let i=this.timeSpentAlive.findIndex(e=>e.name===beginFlag);if(i==-1)return;let currentDungenonTime=finishTime-this.timeSpentAlive[i].spawnedAt;(this.minDungenonTime==0||this.minDungenonTime>currentDungenonTime)&&(this.minDungenonTime=currentDungenonTime),this.maxDungenonTime<currentDungenonTime&&(this.maxDungenonTime=currentDungenonTime)}addExperienceGain(unit,experience){if(!unit.isPlayer)return;this.experienceGained[unit.hrid]||(this.experienceGained[unit.hrid]={stamina:0,intelligence:0,attack:0,melee:0,defense:0,ranged:0,magic:0});let experienceGainedRate={stamina:0,intelligence:0,attack:0,melee:0,defense:0,ranged:0,magic:0},primaryTraining=unit.combatDetails.combatStats.primaryTraining;experienceGainedRate[primaryTraining.split("/")[2]]=.3;let skillExpMap=import_combatStyleDetailMap.default[unit.combatDetails.combatStats.combatStyleHrid].skillExpMap,skillExpMapLength=Object.keys(skillExpMap).length,focusTraining=unit.combatDetails.combatStats.focusTraining;focusTraining&&skillExpMap[focusTraining]?experienceGainedRate[focusTraining.split("/")[2]]+=.7:Object.keys(skillExpMap).forEach(skillHrid=>{experienceGainedRate[skillHrid.split("/")[2]]+=.7/skillExpMapLength});for(let[type,rate]of Object.entries(experienceGainedRate)){if(rate<=0)continue;let skillExperience=rate*(1+unit.combatDetails.combatStats[type+"Experience"]);this.experienceGained[unit.hrid][type]+=experience*(1+unit.combatDetails.combatStats.combatExperience)*skillExperience*(1+unit.debuffOnLevelGap)}}addEncounterEnd(){this.encounters++}addAttack(source,target,ability,hit){this.attacks[source.hrid]||(this.attacks[source.hrid]={}),this.attacks[source.hrid][target.hrid]||(this.attacks[source.hrid][target.hrid]={}),this.attacks[source.hrid][target.hrid][ability]||(this.attacks[source.hrid][target.hrid][ability]={}),this.attacks[source.hrid][target.hrid][ability][hit]||(this.attacks[source.hrid][target.hrid][ability][hit]=0),this.attacks[source.hrid][target.hrid][ability][hit]+=1}addConsumableUse(unit,consumable){this.consumablesUsed[unit.hrid]||(this.consumablesUsed[unit.hrid]={}),this.consumablesUsed[unit.hrid][consumable.hrid]||(this.consumablesUsed[unit.hrid][consumable.hrid]=0),this.consumablesUsed[unit.hrid][consumable.hrid]+=1}addHitpointsGained(unit,source,amount){this.hitpointsGained[unit.hrid]||(this.hitpointsGained[unit.hrid]={}),this.hitpointsGained[unit.hrid][source]||(this.hitpointsGained[unit.hrid][source]=0),this.hitpointsGained[unit.hrid][source]+=amount}addManapointsGained(unit,source,amount){this.manapointsGained[unit.hrid]||(this.manapointsGained[unit.hrid]={}),this.manapointsGained[unit.hrid][source]||(this.manapointsGained[unit.hrid][source]=0),this.manapointsGained[unit.hrid][source]+=amount}setDropRateMultipliers(unit){this.dropRateMultiplier[unit.hrid]||(this.dropRateMultiplier[unit.hrid]={}),this.dropRateMultiplier[unit.hrid]=1+unit.combatDetails.combatStats.combatDropRate,this.rareFindMultiplier[unit.hrid]||(this.rareFindMultiplier[unit.hrid]={}),this.rareFindMultiplier[unit.hrid]=1+unit.combatDetails.combatStats.combatRareFind,this.combatDropQuantity[unit.hrid]||(this.combatDropQuantity[unit.hrid]={}),this.combatDropQuantity[unit.hrid]=unit.combatDetails.combatStats.combatDropQuantity,this.debuffOnLevelGap[unit.hrid]||(this.debuffOnLevelGap[unit.hrid]={}),this.debuffOnLevelGap[unit.hrid]=unit.debuffOnLevelGap}setManaUsed(unit){this.manaUsed[unit.hrid]={};for(let[key,value]of unit.abilityManaCosts.entries())this.manaUsed[unit.hrid][key]=value}addHitpointsSpent(unit,source,amount){this.hitpointsSpent[unit.hrid]||(this.hitpointsSpent[unit.hrid]={}),this.hitpointsSpent[unit.hrid][source]||(this.hitpointsSpent[unit.hrid][source]=0),this.hitpointsSpent[unit.hrid][source]+=amount}addRanOutOfManaCount(unit,isOutOfMana,time){isOutOfMana&&(this.playerRanOutOfMana[unit.hrid]=!0),this.playerRanOutOfManaTime[unit.hrid]||(this.playerRanOutOfManaTime[unit.hrid]={isOutOfMana:!1,startTimeForOutOfMana:0,totalTimeForOutOfMana:0}),isOutOfMana?this.playerRanOutOfManaTime[unit.hrid].isOutOfMana||(this.playerRanOutOfManaTime[unit.hrid].isOutOfMana=!0,this.playerRanOutOfManaTime[unit.hrid].startTimeForOutOfMana=time):this.playerRanOutOfManaTime[unit.hrid].isOutOfMana&&(this.playerRanOutOfManaTime[unit.hrid].isOutOfMana=!1,this.playerRanOutOfManaTime[unit.hrid].totalTimeForOutOfMana+=time-this.playerRanOutOfManaTime[unit.hrid].startTimeForOutOfMana)}addTimeSeriesSnapshot(time,players){this.timeSeriesData.timestamps.push(time),players.forEach(player=>{this.timeSeriesData.players[player.hrid]||(this.timeSeriesData.players[player.hrid]={hp:[],mp:[],maxHp:[],maxMp:[]});let playerData=this.timeSeriesData.players[player.hrid];playerData.hp.push(player.combatDetails.currentHitpoints),playerData.mp.push(player.combatDetails.currentManapoints),playerData.maxHp.push(player.combatDetails.maxHitpoints),playerData.maxMp.push(player.combatDetails.maxManapoints)})}},simResult_default=SimResult;var AbilityCastEndEvent=class _AbilityCastEndEvent extends combatEvent_default{static type="abilityCastEndEvent";constructor(time,source,ability){super(_AbilityCastEndEvent.type,time),this.source=source,this.ability=ability,this.ability.isCharged&&(this.source.isCharged=!0)}},abilityCastEndEvent_default=AbilityCastEndEvent;var AwaitCooldownEvent=class _AwaitCooldownEvent extends combatEvent_default{static type="awaitCooldownEvent";constructor(time,source){super(_AwaitCooldownEvent.type,time),this.source=source}},awaitCooldownEvent_default=AwaitCooldownEvent;var Buff=class{startTime;constructor(buff,level=1){this.uniqueHrid=buff.uniqueHrid,this.typeHrid=buff.typeHrid,this.ratioBoost=buff.ratioBoost+(level-1)*buff.ratioBoostLevelBonus,this.flatBoost=buff.flatBoost+(level-1)*buff.flatBoostLevelBonus,this.duration=buff.duration,this.multiplierForSkillHrid=buff.multiplierForSkillHrid??"",this.multiplierPerSkillLevel=buff.multiplierPerSkillLevel??0,this.isPerDamageDealt=buff.isPerDamageDealt??!1,this.casterHrid=buff.casterHrid??""}},buff_default=Buff;var import_abilityDetailMap=__toESM(require_abilityDetailMap());var import_combatTriggerDependencyDetailMap=__toESM(require_combatTriggerDependencyDetailMap()),Trigger=class _Trigger{constructor(dependencyHrid,conditionHrid,comparatorHrid,value=0){this.dependencyHrid=dependencyHrid,this.conditionHrid=conditionHrid,this.comparatorHrid=comparatorHrid,this.value=value,this.expectedStrength=null}static createFromDTO(dto){return new _Trigger(dto.dependencyHrid,dto.conditionHrid,dto.comparatorHrid,dto.value)}isActive(source,target,friendlies,enemies,currentTime){return import_combatTriggerDependencyDetailMap.default[this.dependencyHrid].isSingleTarget?this.isActiveSingleTarget(source,target,currentTime):this.isActiveMultiTarget(friendlies,enemies,currentTime)}isActiveSingleTarget(source,target,currentTime){let dependencyValue;switch(this.dependencyHrid){case"/combat_trigger_dependencies/self":dependencyValue=this.getDependencyValue(source,currentTime);break;case"/combat_trigger_dependencies/targeted_enemy":if(!target)return!1;dependencyValue=this.getDependencyValue(target,currentTime);break;default:throw new Error("Unknown dependencyHrid in trigger: "+this.dependencyHrid)}return this.compareValue(dependencyValue)}isActiveMultiTarget(friendlies,enemies,currentTime){let dependency;switch(this.dependencyHrid){case"/combat_trigger_dependencies/all_allies":dependency=friendlies;break;case"/combat_trigger_dependencies/all_enemies":if(!enemies)return!1;dependency=enemies;break;default:throw new Error("Unknown dependencyHrid in trigger: "+this.dependencyHrid)}let dependencyValue;switch(this.conditionHrid){case"/combat_trigger_conditions/number_of_active_units":dependencyValue=dependency.filter(unit=>unit.combatDetails.currentHitpoints>0).length;break;case"/combat_trigger_conditions/number_of_dead_units":dependencyValue=dependency.filter(unit=>unit.combatDetails.currentHitpoints<=0).length;break;case"/combat_trigger_conditions/lowest_hp_percentage":dependencyValue=dependency.filter(unit=>unit.combatDetails.currentHitpoints>0).reduce((prev,curr)=>{let currentHpPercentage=curr.combatDetails.currentHitpoints/curr.combatDetails.maxHitpoints;return currentHpPercentage<prev?currentHpPercentage:prev},2)*100;break;default:dependencyValue=dependency.filter(unit=>unit.combatDetails.currentHitpoints>0).map(unit=>this.getDependencyValue(unit,currentTime)).reduce((prev,cur)=>prev+cur,0);break}return this.compareValue(dependencyValue)}getDependencyValue(source,currentTime){switch(this.conditionHrid){case"/combat_trigger_conditions/berserk":case"/combat_trigger_conditions/frenzy":case"/combat_trigger_conditions/precision":case"/combat_trigger_conditions/vampirism":case"/combat_trigger_conditions/attack_coffee":case"/combat_trigger_conditions/defense_coffee":case"/combat_trigger_conditions/lucky_coffee":case"/combat_trigger_conditions/magic_coffee":case"/combat_trigger_conditions/melee_coffee":case"/combat_trigger_conditions/ranged_coffee":case"/combat_trigger_conditions/swiftness_coffee":case"/combat_trigger_conditions/wisdom_coffee":case"/combat_trigger_conditions/dragon_scale_coffee":case"/combat_trigger_conditions/ice_spear":case"/combat_trigger_conditions/puncture":case"/combat_trigger_conditions/frost_surge":case"/combat_trigger_conditions/elusiveness":case"/combat_trigger_conditions/channeling_coffee":case"/combat_trigger_conditions/fierce_aura":case"/combat_trigger_conditions/invincible_armor":case"/combat_trigger_conditions/invincible_fire_resistance":case"/combat_trigger_conditions/invincible_nature_resistance":case"/combat_trigger_conditions/invincible_water_resistance":case"/combat_trigger_conditions/provoke":case"/combat_trigger_conditions/taunt":case"/combat_trigger_conditions/crippling_slash":case"/combat_trigger_conditions/mana_spring":case"/combat_trigger_conditions/retribution":case"/combat_trigger_conditions/fracturing_impact":case"/combat_trigger_conditions/maim":case"/combat_trigger_conditions/curse":case"/combat_trigger_conditions/weaken":let buffHrid="/buff_uniques";return buffHrid+=this.conditionHrid.slice(this.conditionHrid.lastIndexOf("/")),this.getStrongestBuff(source,buff=>buff.uniqueHrid==buffHrid);case"/combat_trigger_conditions/critical_aura":case"/combat_trigger_conditions/critical_coffee":case"/combat_trigger_conditions/intelligence_coffee":case"/combat_trigger_conditions/stamina_coffee":case"/combat_trigger_conditions/elemental_affinity":case"/combat_trigger_conditions/fury":case"/combat_trigger_conditions/guardian_aura":case"/combat_trigger_conditions/insanity":case"/combat_trigger_conditions/spike_shell":case"/combat_trigger_conditions/toxic_pollen":case"/combat_trigger_conditions/invincible":case"/combat_trigger_conditions/mystic_aura":case"/combat_trigger_conditions/pestilent_shot":case"/combat_trigger_conditions/smoke_burst":case"/combat_trigger_conditions/speed_aura":case"/combat_trigger_conditions/toughness":case"/combat_trigger_conditions/enrage":let buffPrefix="/buff_uniques";return buffPrefix+=this.conditionHrid.slice(this.conditionHrid.lastIndexOf("/")),this.getStrongestBuff(source,buff=>buff.uniqueHrid.startsWith(buffPrefix));case"/combat_trigger_conditions/current_hp":return source.combatDetails.currentHitpoints;case"/combat_trigger_conditions/boss_status":return source.isBoss;case"/combat_trigger_conditions/current_mp":return source.combatDetails.currentManapoints;case"/combat_trigger_conditions/missing_hp":return source.combatDetails.maxHitpoints-source.combatDetails.currentHitpoints;case"/combat_trigger_conditions/missing_mp":return source.combatDetails.maxManapoints-source.combatDetails.currentManapoints;case"/combat_trigger_conditions/stun_status":return source.isStunned||source.stunExpireTime==currentTime;case"/combat_trigger_conditions/blind_status":return source.isBlinded||source.blindExpireTime==currentTime;case"/combat_trigger_conditions/silence_status":return source.isSilenced||source.silenceExpireTime==currentTime;case"/combat_trigger_conditions/charging_status":return source.isCharged;default:throw new Error("Unknown conditionHrid in trigger: "+this.conditionHrid)}}getStrongestBuff(source,matches){let strongest=null,strongestStrength=-1;for(let buff of Object.values(source.combatBuffs)){if(!matches(buff))continue;let strength=Math.abs(buff.ratioBoost??0)+Math.abs(buff.flatBoost??0);strength>strongestStrength&&(strongest=buff,strongestStrength=strength)}return strongest}compareValue(dependencyValue){switch(this.comparatorHrid){case"/combat_trigger_comparators/greater_than_equal":return dependencyValue>=this.value;case"/combat_trigger_comparators/less_than_equal":return dependencyValue<=this.value;case"/combat_trigger_comparators/is_active":return!!dependencyValue;case"/combat_trigger_comparators/is_inactive":return this.expectedStrength!=null?!dependencyValue||typeof dependencyValue!="object"?!0:Math.abs(dependencyValue.ratioBoost??0)+Math.abs(dependencyValue.flatBoost??0)<this.expectedStrength:!dependencyValue;default:throw new Error("Unknown comparatorHrid in trigger: "+this.comparatorHrid)}}},trigger_default=Trigger;var abilityFromCombatStat={blaze:{hrid:"/abilities/blaze",name:"Blaze",description:"",isSpecialAbility:!1,manaCost:0,cooldownDuration:0,castDuration:0,abilityEffects:[{targetType:"allEnemies",effectType:"/ability_effect_types/damage",combatStyleHrid:"/combat_styles/magic",damageType:"/damage_types/fire",baseDamageFlat:0,baseDamageFlatLevelBonus:0,baseDamageRatio:.3,baseDamageRatioLevelBonus:0,bonusAccuracyRatio:0,bonusAccuracyRatioLevelBonus:0,damageOverTimeRatio:0,damageOverTimeDuration:0,armorDamageRatio:0,armorDamageRatioLevelBonus:0,overallResistanceDamageRatio:0,overallResistanceDamageRatioLevelBonus:0,hpDrainRatio:0,pierceChance:0,blindChance:0,blindDuration:0,silenceChance:0,silenceDuration:0,stunChance:0,stunDuration:0,spendHpRatio:0,buffs:null}],defaultCombatTriggers:[{dependencyHrid:"/combat_trigger_dependencies/all_enemies",conditionHrid:"/combat_trigger_conditions/number_of_active_units",comparatorHrid:"/combat_trigger_comparators/greater_than_equal",value:1},{dependencyHrid:"/combat_trigger_dependencies/all_enemies",conditionHrid:"/combat_trigger_conditions/current_hp",comparatorHrid:"/combat_trigger_comparators/greater_than_equal",value:1}]},bloom:{hrid:"/abilities/bloom",name:"Bloom",description:"",isSpecialAbility:!1,manaCost:0,cooldownDuration:0,castDuration:0,abilityEffects:[{targetType:"lowestHpAlly",effectType:"/ability_effect_types/heal",combatStyleHrid:"/combat_styles/magic",damageType:"",baseDamageFlat:10,baseDamageFlatLevelBonus:0,baseDamageRatio:.15,baseDamageRatioLevelBonus:0,bonusAccuracyRatio:0,bonusAccuracyRatioLevelBonus:0,damageOverTimeRatio:0,damageOverTimeDuration:0,armorDamageRatio:0,armorDamageRatioLevelBonus:0,overallResistanceDamageRatio:0,overallResistanceDamageRatioLevelBonus:0,hpDrainRatio:0,pierceChance:0,blindChance:0,blindDuration:0,silenceChance:0,silenceDuration:0,stunChance:0,stunDuration:0,spendHpRatio:0,buffs:null}],defaultCombatTriggers:[{dependencyHrid:"/combat_trigger_dependencies/all_allies",conditionHrid:"/combat_trigger_conditions/lowest_hp_percentage",comparatorHrid:"/combat_trigger_comparators/less_than_equal",value:100}]}},Ability=class _Ability{constructor(hrid,level=1,triggers=null){this.hrid=hrid,this.level=level;let gameAbility=import_abilityDetailMap.default[hrid];if(gameAbility||(gameAbility=abilityFromCombatStat[hrid]),!gameAbility)throw new Error("No ability found for hrid: "+this.hrid);this.manaCost=gameAbility.manaCost,this.cooldownDuration=gameAbility.cooldownDuration,this.castDuration=gameAbility.castDuration,this.isSpecialAbility=gameAbility.isSpecialAbility,this.isCharged=gameAbility.isCharged,this.abilityEffects=[];for(let effect of gameAbility.abilityEffects){let abilityEffect={targetType:effect.targetType,effectType:effect.effectType,combatStyleHrid:effect.combatStyleHrid,damageType:effect.damageType,damageFlat:effect.baseDamageFlat+(this.level-1)*effect.baseDamageFlatLevelBonus,damageRatio:effect.baseDamageRatio+(this.level-1)*effect.baseDamageRatioLevelBonus,bonusAccuracyRatio:effect.bonusAccuracyRatio+(this.level-1)*effect.bonusAccuracyRatioLevelBonus,damageOverTimeRatio:effect.damageOverTimeRatio,damageOverTimeDuration:effect.damageOverTimeDuration,armorDamageRatio:effect.armorDamageRatio+(this.level-1)*effect.armorDamageRatioLevelBonus,overallResistanceDamageRatio:effect.overallResistanceDamageRatio+(this.level-1)*effect.overallResistanceDamageRatioLevelBonus,hpDrainRatio:effect.hpDrainRatio,pierceChance:effect.pierceChance,blindChance:effect.blindChance,blindDuration:effect.blindDuration,silenceChance:effect.silenceChance,silenceDuration:effect.silenceDuration,stunChance:effect.stunChance,stunDuration:effect.stunDuration,spendHpRatio:effect.spendHpRatio,buffs:null};if(effect.buffs){abilityEffect.buffs=[];for(let buff of effect.buffs)abilityEffect.buffs.push(new buff_default(buff,this.level))}this.abilityEffects.push(abilityEffect)}if(triggers)this.triggers=triggers;else{this.triggers=[];for(let defaultTrigger of gameAbility.defaultCombatTriggers){let trigger=new trigger_default(defaultTrigger.dependencyHrid,defaultTrigger.conditionHrid,defaultTrigger.comparatorHrid,defaultTrigger.value);this.triggers.push(trigger)}}this.allBuffs=[];for(let abilityEffect of this.abilityEffects)abilityEffect.buffs&&this.allBuffs.push(...abilityEffect.buffs);this.lastUsed=Number.MIN_SAFE_INTEGER}static createFromDTO(dto){let triggers=dto.triggers.map(trigger=>trigger_default.createFromDTO(trigger));return new _Ability(dto.hrid,dto.level,triggers)}shouldTrigger(currentTime,source,target,friendlies,enemies){if(source.isStunned||source.isSilenced)return!1;let haste=source.combatDetails.combatStats.abilityHaste,cooldownDuration=this.cooldownDuration;if(haste>0&&(cooldownDuration=cooldownDuration*100/(100+haste)),this.lastUsed+cooldownDuration>currentTime)return!1;if(this.triggers.length==0)return!0;this.updateExpectedBuffStrength(source);let shouldTrigger=!0;for(let trigger of this.triggers)trigger.isActive(source,target,friendlies,enemies,currentTime)||(shouldTrigger=!1);return shouldTrigger}updateExpectedBuffStrength(source){for(let trigger of this.triggers){if(trigger.comparatorHrid!="/combat_trigger_comparators/is_inactive")continue;let buffPrefix="/buff_uniques";buffPrefix+=trigger.conditionHrid.slice(trigger.conditionHrid.lastIndexOf("/"));let strongest=null;for(let buff of this.allBuffs){if(!buff.uniqueHrid.startsWith(buffPrefix))continue;let ratioBoost=buff.ratioBoost,flatBoost=buff.flatBoost;if(this.isSpecialAbility&&buff.multiplierForSkillHrid&&buff.multiplierPerSkillLevel>0){let multiplier=1+source.combatDetails[buff.multiplierForSkillHrid.split("/")[2]+"Level"]*buff.multiplierPerSkillLevel;ratioBoost*=multiplier,flatBoost*=multiplier}let strength=Math.abs(ratioBoost)+Math.abs(flatBoost);(strongest==null||strength>strongest)&&(strongest=strength)}trigger.expectedStrength=strongest}}},ability_default=Ability;var CombatUnit=class{isPlayer;isBoss=!1;isTaskMonster=!1;isStunned=!1;stunExpireTime=null;isBlinded=!1;blindExpireTime=null;isSilenced=!1;silenceExpireTime=null;isCharged=!1;isOutOfMana=!1;staminaLevel=1;intelligenceLevel=1;attackLevel=1;meleeLevel=1;defenseLevel=1;rangedLevel=1;magicLevel=1;experience=0;experienceRate=0;enrageTime=0;abilities=[null,null,null,null];food=[null,null,null];drinks=[null,null,null];houseRooms=[];labyrinthUpgrades=[];guildBuffs=[];achievements=null;dropTable=[];rareDropTable=[];abilityManaCosts=new Map;overkillPool=0;lastDamageDone=0;combatDetails={staminaLevel:1,intelligenceLevel:1,attackLevel:1,meleeLevel:1,defenseLevel:1,rangedLevel:1,magicLevel:1,maxHitpoints:110,currentHitpoints:110,maxManapoints:110,currentManapoints:110,stabAccuracyRating:11,slashAccuracyRating:11,smashAccuracyRating:11,rangedAccuracyRating:11,magicAccuracyRating:11,stabMaxDamage:11,slashMaxDamage:11,smashMaxDamage:11,rangedMaxDamage:11,magicMaxDamage:11,stabEvasionRating:11,slashEvasionRating:11,smashEvasionRating:11,rangedEvasionRating:11,magicEvasionRating:11,defensiveMaxDamage:0,totalArmor:.2,totalDamageTaken:0,totalWaterResistance:.4,totalNatureResistance:.4,totalFireResistance:.4,totalOverallResistance:.3,abilityHaste:0,tenacity:0,totalThreat:100,combatStats:{combatStyleHrid:"/combat_styles/smash",damageType:"/damage_types/physical",attackInterval:3e9,autoAttackDamage:0,abilityDamage:0,criticalRate:0,criticalDamage:0,stabAccuracy:0,slashAccuracy:0,smashAccuracy:0,rangedAccuracy:0,magicAccuracy:0,stabDamage:0,slashDamage:0,smashDamage:0,rangedDamage:0,magicDamage:0,defensiveDamage:0,taskDamage:0,physicalAmplify:0,waterAmplify:0,natureAmplify:0,fireAmplify:0,healingAmplify:0,physicalThorns:0,elementalThorns:0,maxHitpoints:0,maxManapoints:0,stabEvasion:0,slashEvasion:0,smashEvasion:0,rangedEvasion:0,magicEvasion:0,armor:0,waterResistance:0,natureResistance:0,fireResistance:0,overallResistance:0,lifeSteal:0,hpRegenPer10:.01,mpRegenPer10:.01,combatDropRate:0,combatDropQuantity:0,combatRareFind:0,combatExperience:0,foodSlots:1,drinkSlots:1,talismanSlots:0,talismanPower:0,armorPenetration:0,waterPenetration:0,naturePenetration:0,firePenetration:0,manaLeech:0,castSpeed:0,threat:100,parry:0,mayhem:0,pierce:0,curse:0,ripple:0,bloom:0,blaze:0,weaken:0,fury:0,finisher:0,smite:0,shatter:0,overkill:0,echo:0,fortify:0,consistency:0,foodHaste:0,drinkConcentration:0,damageTaken:0,attackSpeed:0,armorDamageRatio:0,hpDrainRatio:0,primaryTraining:"",focusTraining:"",staminaExperience:0,intelligenceExperience:0,attackExperience:0,defenseExperience:0,meleeExperience:0,rangedExperience:0,magicExperience:0,retaliation:0,maxHitpointsRatio:0,maxManapointsRatio:0}};combatBuffs={};permanentBuffs={};zoneBuffs={};extraBuffs={};constructor(){}updateCombatDetails(){this.byType=boostsByType(this.combatBuffs),this.updateAllDetails(),this.byType=null}updateAllDetails(){this.isPlayer&&(this.combatDetails.combatStats.hpRegenPer10===0?this.combatDetails.combatStats.hpRegenPer10=.01:this.combatDetails.combatStats.hpRegenPer10=.01+this.combatDetails.combatStats.hpRegenPer10,this.combatDetails.combatStats.mpRegenPer10===0?this.combatDetails.combatStats.mpRegenPer10=.01:this.combatDetails.combatStats.mpRegenPer10=.01+this.combatDetails.combatStats.mpRegenPer10),["stamina","intelligence","attack","melee","defense","ranged","magic"].forEach(stat=>{this.combatDetails[stat+"Level"]=this[stat+"Level"],this.getBuffBoosts("/buff_types/"+stat+"_level").forEach(buff=>{this.combatDetails[stat+"Level"]+=this[stat+"Level"]*buff.ratioBoost,this.combatDetails[stat+"Level"]+=buff.flatBoost})});let maxHitpointsRatio=this.getBuffBoost("/buff_types/max_hitpoints").ratioBoost,maxManapointsRatio=this.getBuffBoost("/buff_types/max_manapoints").ratioBoost;this.combatDetails.maxHitpoints=Math.floor((10*(10+this.combatDetails.staminaLevel)+this.combatDetails.combatStats.maxHitpoints)*(1+this.combatDetails.combatStats.maxHitpointsRatio+maxHitpointsRatio)),this.combatDetails.maxManapoints=Math.floor((10*(10+this.combatDetails.intelligenceLevel)+this.combatDetails.combatStats.maxManapoints)*(1+this.combatDetails.combatStats.maxManapointsRatio+maxManapointsRatio));let accuracyRatioBoost=this.getBuffBoost("/buff_types/accuracy").ratioBoost,damageRatioBoost=this.getBuffBoost("/buff_types/damage").ratioBoost;["stab","slash","smash"].forEach(style=>{this.combatDetails[style+"AccuracyRating"]=(10+this.combatDetails.attackLevel)*(1+this.combatDetails.combatStats[style+"Accuracy"])*(1+accuracyRatioBoost),this.combatDetails[style+"MaxDamage"]=(10+this.combatDetails.meleeLevel)*(1+this.combatDetails.combatStats[style+"Damage"])*(1+damageRatioBoost);let baseEvasion=(10+this.combatDetails.defenseLevel)*(1+this.combatDetails.combatStats[style+"Evasion"]);this.combatDetails[style+"EvasionRating"]=baseEvasion;let evasionBoosts2=this.getBuffBoosts("/buff_types/evasion");for(let boost of evasionBoosts2)this.combatDetails[style+"EvasionRating"]+=boost.flatBoost,this.combatDetails[style+"EvasionRating"]+=baseEvasion*boost.ratioBoost}),this.combatDetails.defensiveMaxDamage=(10+this.combatDetails.defenseLevel)*(1+this.combatDetails.combatStats.defensiveDamage)*(1+damageRatioBoost),this.equipment?.["/equipment_types/two_hand"]?.hrid.includes("bulwark")&&(this.combatDetails.smashMaxDamage+=this.combatDetails.defensiveMaxDamage),this.combatDetails.rangedAccuracyRating=(10+this.combatDetails.attackLevel)*(1+this.combatDetails.combatStats.rangedAccuracy)*(1+accuracyRatioBoost),this.combatDetails.rangedMaxDamage=(10+this.combatDetails.rangedLevel)*(1+this.combatDetails.combatStats.rangedDamage)*(1+damageRatioBoost);let baseRangedEvasion=(10+this.combatDetails.defenseLevel)*(1+this.combatDetails.combatStats.rangedEvasion);this.combatDetails.rangedEvasionRating=baseRangedEvasion;let evasionBoosts=this.getBuffBoosts("/buff_types/evasion");for(let boost of evasionBoosts)this.combatDetails.rangedEvasionRating+=boost.flatBoost,this.combatDetails.rangedEvasionRating+=baseRangedEvasion*boost.ratioBoost;let baseDamageTaken=this.combatDetails.combatStats.damageTaken;this.combatDetails.totalDamageTaken=baseDamageTaken;let damageTakenBoosts=this.getBuffBoosts("/buff_types/damage_taken");for(let boost of damageTakenBoosts)this.combatDetails.totalDamageTaken+=boost.flatBoost,this.combatDetails.totalDamageTaken+=baseDamageTaken*boost.ratioBoost;this.combatDetails.magicAccuracyRating=(10+this.combatDetails.attackLevel)*(1+this.combatDetails.combatStats.magicAccuracy)*(1+accuracyRatioBoost),this.combatDetails.magicMaxDamage=(10+this.combatDetails.magicLevel)*(1+this.combatDetails.combatStats.magicDamage)*(1+damageRatioBoost);let baseMagicEvasion=(10+this.combatDetails.defenseLevel)*(1+this.combatDetails.combatStats.magicEvasion);this.combatDetails.magicEvasionRating=baseMagicEvasion;for(let boost of evasionBoosts)this.combatDetails.magicEvasionRating+=boost.flatBoost,this.combatDetails.magicEvasionRating+=baseMagicEvasion*boost.ratioBoost;this.combatDetails.combatStats.physicalAmplify+=this.getBuffBoost("/buff_types/physical_amplify").flatBoost,this.combatDetails.combatStats.waterAmplify+=this.getBuffBoost("/buff_types/water_amplify").flatBoost,this.combatDetails.combatStats.natureAmplify+=this.getBuffBoost("/buff_types/nature_amplify").flatBoost,this.combatDetails.combatStats.fireAmplify+=this.getBuffBoost("/buff_types/fire_amplify").flatBoost,this.combatDetails.combatStats.healingAmplify+=this.getBuffBoost("/buff_types/healing_amplify").flatBoost,this.combatDetails.combatStats.attackInterval/=1+this.combatDetails.attackLevel/2e3;let baseAttackSpeed=this.combatDetails.combatStats.attackSpeed;this.combatDetails.combatStats.attackInterval/=1+baseAttackSpeed;let attackIntervalRatioBoost=this.getBuffBoosts("/buff_types/attack_speed").map(boost=>boost.ratioBoost).reduce((prev,cur)=>prev+cur,0);this.combatDetails.combatStats.attackInterval/=1+attackIntervalRatioBoost,this.combatDetails.combatStats.attackInterval=Math.max(5e8,this.combatDetails.combatStats.attackInterval);let baseArmor=.2*this.combatDetails.defenseLevel+this.combatDetails.combatStats.armor;this.combatDetails.totalArmor=baseArmor;let armorBoosts=this.getBuffBoosts("/buff_types/armor");for(let boost of armorBoosts)this.combatDetails.totalArmor+=boost.flatBoost,this.combatDetails.totalArmor+=baseArmor*boost.ratioBoost;let baseWaterResistance=.2*this.combatDetails.defenseLevel+this.combatDetails.combatStats.waterResistance;this.combatDetails.totalWaterResistance=baseWaterResistance;let waterResistanceBoosts=this.getBuffBoosts("/buff_types/water_resistance");for(let boost of waterResistanceBoosts)this.combatDetails.totalWaterResistance+=boost.flatBoost,this.combatDetails.totalWaterResistance+=baseWaterResistance*boost.ratioBoost;let baseNatureResistance=.2*this.combatDetails.defenseLevel+this.combatDetails.combatStats.natureResistance;this.combatDetails.totalNatureResistance=baseNatureResistance;let natureResistanceBoosts=this.getBuffBoosts("/buff_types/nature_resistance");for(let boost of natureResistanceBoosts)this.combatDetails.totalNatureResistance+=boost.flatBoost,this.combatDetails.totalNatureResistance+=baseNatureResistance*boost.ratioBoost;let baseFireResistance=.2*this.combatDetails.defenseLevel+this.combatDetails.combatStats.fireResistance;this.combatDetails.totalFireResistance=baseFireResistance;let fireResistanceBoosts=this.getBuffBoosts("/buff_types/fire_resistance");for(let boost of fireResistanceBoosts)this.combatDetails.totalFireResistance+=boost.flatBoost,this.combatDetails.totalFireResistance+=baseFireResistance*boost.ratioBoost;let baseOverallResistance=(this.combatDetails.totalFireResistance+this.combatDetails.totalNatureResistance+this.combatDetails.totalWaterResistance)/3;baseOverallResistance=(baseOverallResistance+this.combatDetails.totalArmor)/2,this.combatDetails.totalOverallResistance=baseOverallResistance;let hpRegenBoosts=this.getBuffBoost("/buff_types/hp_regen");this.combatDetails.combatStats.hpRegenPer10+=this.combatDetails.combatStats.hpRegenPer10*hpRegenBoosts.ratioBoost,this.combatDetails.combatStats.hpRegenPer10+=hpRegenBoosts.flatBoost;let mpRegenBoosts=this.getBuffBoost("/buff_types/mp_regen");this.combatDetails.combatStats.mpRegenPer10+=this.combatDetails.combatStats.mpRegenPer10*mpRegenBoosts.ratioBoost,this.combatDetails.combatStats.mpRegenPer10+=mpRegenBoosts.flatBoost,this.combatDetails.combatStats.lifeSteal+=this.getBuffBoost("/buff_types/life_steal").flatBoost,this.combatDetails.combatStats.physicalThorns+=this.getBuffBoost("/buff_types/physical_thorns").flatBoost,this.combatDetails.combatStats.elementalThorns+=this.getBuffBoost("/buff_types/elemental_thorns").flatBoost,this.combatDetails.combatStats.combatExperience+=this.getBuffBoost("/buff_types/wisdom").flatBoost,this.combatDetails.combatStats.criticalRate+=this.getBuffBoost("/buff_types/critical_rate").flatBoost,this.combatDetails.combatStats.criticalDamage+=this.getBuffBoost("/buff_types/critical_damage").flatBoost,this.combatDetails.combatStats.castSpeed+=this.getBuffBoost("/buff_types/cast_speed").flatBoost,this.combatDetails.combatStats.castSpeed+=this.combatDetails.attackLevel/2e3;let combatDropRateBoosts=this.getBuffBoost("/buff_types/combat_drop_rate");this.combatDetails.combatStats.combatDropRate+=(1+this.combatDetails.combatStats.combatDropRate)*combatDropRateBoosts.ratioBoost,this.combatDetails.combatStats.combatDropRate+=combatDropRateBoosts.flatBoost;let combatRareFindBoosts=this.getBuffBoost("/buff_types/rare_find");this.combatDetails.combatStats.combatRareFind+=(1+this.combatDetails.combatStats.combatRareFind)*combatRareFindBoosts.ratioBoost,this.combatDetails.combatStats.combatRareFind+=combatRareFindBoosts.flatBoost;let combatDropQuantityBoosts=this.getBuffBoost("/buff_types/combat_drop_quantity");this.combatDetails.combatStats.combatDropQuantity+=(1+this.combatDetails.combatStats.combatDropQuantity)*combatDropQuantityBoosts.ratioBoost,this.combatDetails.combatStats.combatDropQuantity+=combatDropQuantityBoosts.flatBoost;let baseThreat=100+this.combatDetails.combatStats.threat,threatBoosts=this.getBuffBoost("/buff_types/threat");this.combatDetails.combatStats.threat=baseThreat*(1+threatBoosts.ratioBoost)+threatBoosts.flatBoost,this.combatDetails.totalThreat=this.combatDetails.combatStats.threat,this.combatDetails.combatStats.retaliation+=this.getBuffBoost("/buff_types/retaliation").flatBoost,this.combatDetails.combatStats.tenacity+=this.getBuffBoost("/buff_types/tenacity").flatBoost}addBuffs(buffs,currentTime){buffs.forEach(buff=>buff.startTime=currentTime);let needUpdate=!1;for(let buff of buffs){let buffKey=buff.casterHrid?buff.uniqueHrid+"|"+buff.casterHrid:buff.uniqueHrid;(!this.combatBuffs[buffKey]||this.combatBuffs[buffKey].ratioBoost!=buff.ratioBoost||this.combatBuffs[buffKey].flatBoost!=buff.flatBoost)&&(needUpdate=!0),this.combatBuffs[buffKey]=buff}needUpdate&&this.updateCombatDetails()}addBuff(buff,currentTime){buff.startTime=currentTime;let buffKey=buff.casterHrid?buff.uniqueHrid+"|"+buff.casterHrid:buff.uniqueHrid,needUpdate=!0;this.combatBuffs[buffKey]&&this.combatBuffs[buffKey].ratioBoost===buff.ratioBoost&&this.combatBuffs[buffKey].flatBoost===buff.flatBoost&&(needUpdate=!1),this.combatBuffs[buffKey]=buff,needUpdate&&this.updateCombatDetails()}removeBuffs(buffs){let needUpdate=!1;buffs.forEach(buff=>{let buffKey=buff.casterHrid?buff.uniqueHrid+"|"+buff.casterHrid:buff.uniqueHrid;this.combatBuffs[buffKey]&&(delete this.combatBuffs[buffKey],needUpdate=!0)}),needUpdate&&this.updateCombatDetails()}removeBuff(buff){let buffKey=buff.casterHrid?buff.uniqueHrid+"|"+buff.casterHrid:buff.uniqueHrid;this.combatBuffs[buffKey]&&(delete this.combatBuffs[buffKey],this.updateCombatDetails())}addPermanentBuff(buff){this.permanentBuffs[buff.typeHrid]?(this.permanentBuffs[buff.typeHrid].flatBoost+=buff.flatBoost,this.permanentBuffs[buff.typeHrid].ratioBoost+=buff.ratioBoost):this.permanentBuffs[buff.typeHrid]={uniqueHrid:buff.uniqueHrid,typeHrid:buff.typeHrid,flatBoost:buff.flatBoost,ratioBoost:buff.ratioBoost,duration:buff.duration}}generatePermanentBuffs(){for(let i=0;i<this.houseRooms.length;i++)this.houseRooms[i].buffs.forEach(buff=>{this.addPermanentBuff(buff)});for(let i=0;i<this.labyrinthUpgrades.length;i++)this.labyrinthUpgrades[i].buffs.forEach(buff=>{this.addPermanentBuff(buff)});for(let i=0;i<this.guildBuffs.length;i++)this.guildBuffs[i].buffs.forEach(buff=>{this.addPermanentBuff(buff)});this.achievements&&this.achievements.buffs.forEach(buff=>{this.addPermanentBuff(buff)}),this.zoneBuffs&&this.zoneBuffs.forEach(buff=>{this.addPermanentBuff(buff)}),this.extraBuffs&&this.extraBuffs.forEach(buff=>{this.addPermanentBuff(buff)})}removeExpiredBuffs(currentTime){Object.values(this.combatBuffs).filter(buff=>buff.startTime+buff.duration<=currentTime).forEach(buff=>{delete this.combatBuffs[buff.casterHrid?buff.uniqueHrid+"|"+buff.casterHrid:buff.uniqueHrid]}),this.updateCombatDetails()}clearBuffs(){this.combatBuffs=structuredClone(this.permanentBuffs),this.updateCombatDetails()}clearCCs(){this.isStunned=!1,this.stunExpireTime=null,this.isSilenced=!1,this.silenceExpireTime=null,this.isBlinded=!1,this.blindExpireTime=null,this.isCharged=!1,this.updateCombatDetails()}getBuffBoosts(type){if(this.byType)return this.byType.get(type)||[];let strongestByUnique=new Map;Object.values(this.combatBuffs).filter(buff=>buff.typeHrid==type).forEach(buff=>{let strength=Math.abs(buff.ratioBoost??0)+Math.abs(buff.flatBoost??0),existing=strongestByUnique.get(buff.uniqueHrid),existingStrength=existing?Math.abs(existing.ratioBoost??0)+Math.abs(existing.flatBoost??0):-1;strength>existingStrength&&strongestByUnique.set(buff.uniqueHrid,buff)});let boosts=[];return strongestByUnique.forEach(buff=>{boosts.push({ratioBoost:buff.ratioBoost,flatBoost:buff.flatBoost})}),boosts}getBuffBoost(type){let boosts=this.getBuffBoosts(type),boost={ratioBoost:0,flatBoost:0};for(let i=0;i<boosts.length;i++)boost.ratioBoost+=boosts[i]?.ratioBoost??0,boost.flatBoost+=boosts[i]?.flatBoost??0;return boost}reset(currentTime=0){this.clearCCs(),this.overkillPool=0,currentTime==0||!this.isPlayer?(this.clearBuffs(),this.resetCooldowns(currentTime)):this.removeExpiredBuffs(currentTime),this.combatDetails.currentHitpoints=this.combatDetails.maxHitpoints,this.combatDetails.currentManapoints=this.combatDetails.maxManapoints}resetCooldowns(currentTime=0){this.food.filter(food=>food!=null).forEach(food=>food.lastUsed=Number.MIN_SAFE_INTEGER),this.drinks.filter(drink=>drink!=null).forEach(drink=>drink.lastUsed=Number.MIN_SAFE_INTEGER);let haste=this.combatDetails.combatStats.abilityHaste;this.abilities.filter(ability=>ability!=null).forEach(ability=>{if(this.isPlayer)ability.lastUsed=Number.MIN_SAFE_INTEGER;else{let cooldownDuration=ability.cooldownDuration;haste>0&&(cooldownDuration=cooldownDuration*100/(100+haste)),ability.isSpecialAbility?ability.lastUsed=currentTime-cooldownDuration+Math.floor((.1+.3*Math.random())*cooldownDuration):ability.lastUsed=currentTime-Math.floor(cooldownDuration*.7)+Math.floor(Math.random()*cooldownDuration*.4)}})}addHitpoints(hitpoints){let hitpointsAdded=0;if(this.combatDetails.currentHitpoints>=this.combatDetails.maxHitpoints)return hitpointsAdded;let newHitpoints=Math.min(this.combatDetails.currentHitpoints+hitpoints,this.combatDetails.maxHitpoints);return hitpointsAdded=newHitpoints-this.combatDetails.currentHitpoints,this.combatDetails.currentHitpoints=newHitpoints,hitpointsAdded}addManapoints(manapoints){let manapointsAdded=0;if(this.combatDetails.currentManapoints>=this.combatDetails.maxManapoints)return manapointsAdded;let newManapoints=Math.min(this.combatDetails.currentManapoints+manapoints,this.combatDetails.maxManapoints);return manapointsAdded=newManapoints-this.combatDetails.currentManapoints,this.combatDetails.currentManapoints=newManapoints,manapointsAdded}},combatUnit_default=CombatUnit;function boostsByType(buffs){let best=new Map,size=b=>Math.abs(b.ratioBoost??0)+Math.abs(b.flatBoost??0);for(let k in buffs){let b=buffs[k],m=best.get(b.typeHrid);m||best.set(b.typeHrid,m=new Map);let old=m.get(b.uniqueHrid);(!old||size(b)>size(old))&&m.set(b.uniqueHrid,b)}for(let[t,m]of best)best.set(t,[...m.values()]);return best}var import_combatMonsterDetailMap=__toESM(require_combatMonsterDetailMap());var Drops=class{constructor(itemHrid,dropRate,minCount,maxCount,difficultyTier){this.itemHrid=itemHrid,this.dropRate=dropRate,this.minCount=minCount,this.maxCount=maxCount,this.difficultyTier=difficultyTier}},drops_default=Drops;var Monster=class extends combatUnit_default{difficultyTier=0;LabyrinthMonsterBaseRoomLevel=100;roomLevel=0;constructor(hrid,difficultyTier=0,roomLevel=0){super(),this.isPlayer=!1,this.hrid=hrid,this.difficultyTier=difficultyTier,this.roomLevel=roomLevel,this.roomLevel<=0&&(this.roomLevel=this.LabyrinthMonsterBaseRoomLevel);let gameMonster=import_combatMonsterDetailMap.default[this.hrid];if(!gameMonster)throw new Error("No monster found for hrid: "+this.hrid);this.isBoss=gameMonster.isBoss??!1,this.isTaskMonster=gameMonster.isTaskMonster??!1,this.enrageTime=gameMonster.enrageTime;let labyrinthScaleFactor=this.roomLevel/this.LabyrinthMonsterBaseRoomLevel;for(let i=0;i<gameMonster.abilities.length;i++)gameMonster.abilities[i].minDifficultyTier>this.difficultyTier||(this.abilities[i]=new ability_default(gameMonster.abilities[i].abilityHrid,Math.floor(gameMonster.abilities[i].level*labyrinthScaleFactor)));if(gameMonster.dropTable)for(let i=0;i<gameMonster.dropTable.length;i++)this.dropTable[i]=new drops_default(gameMonster.dropTable[i].itemHrid,gameMonster.dropTable[i].dropRate,gameMonster.dropTable[i].minCount,gameMonster.dropTable[i].maxCount,gameMonster.dropTable[i].difficultyTier);for(let i=0;i<gameMonster.rareDropTable.length;i++){let difficultyTier2=(gameMonster.dropTable&&i<gameMonster.dropTable.length?gameMonster.dropTable[i]:null)?.difficultyTier??gameMonster.rareDropTable[i].minDifficultyTier;this.rareDropTable[i]=new drops_default(gameMonster.rareDropTable[i].itemHrid,gameMonster.rareDropTable[i].dropRate,gameMonster.rareDropTable[i].minCount,difficultyTier2)}}updateCombatDetails(){let gameMonster=import_combatMonsterDetailMap.default[this.hrid],levelMultiplier=1+.25*this.difficultyTier,staminaLevelMultiplier=1+.5*this.difficultyTier,defLevelMultiplier=1+.15*this.difficultyTier,levelBonus=20*this.difficultyTier,labyrinthScaleFactor=this.roomLevel/this.LabyrinthMonsterBaseRoomLevel;this.staminaLevel=staminaLevelMultiplier*(gameMonster.combatDetails.staminaLevel+levelBonus)*labyrinthScaleFactor,this.intelligenceLevel=levelMultiplier*(gameMonster.combatDetails.intelligenceLevel+levelBonus)*labyrinthScaleFactor,this.attackLevel=levelMultiplier*(gameMonster.combatDetails.attackLevel+levelBonus)*labyrinthScaleFactor,this.meleeLevel=levelMultiplier*(gameMonster.combatDetails.meleeLevel+levelBonus)*labyrinthScaleFactor,this.defenseLevel=defLevelMultiplier*(gameMonster.combatDetails.defenseLevel+levelBonus)*labyrinthScaleFactor,this.rangedLevel=levelMultiplier*(gameMonster.combatDetails.rangedLevel+levelBonus)*labyrinthScaleFactor,this.magicLevel=levelMultiplier*(gameMonster.combatDetails.magicLevel+levelBonus)*labyrinthScaleFactor;let expMultiplier=1+.45*this.difficultyTier+.15*this.difficultyTier*this.difficultyTier,expBonus=5*this.difficultyTier;this.experience=expMultiplier*(gameMonster.experience+expBonus),this.combatDetails.combatStats.combatStyleHrid=gameMonster.combatDetails.combatStats.combatStyleHrids[0];for(let[key,value]of Object.entries(gameMonster.combatDetails.combatStats))this.combatDetails.combatStats[key]=value;this.combatDetails.combatStats.armor*=labyrinthScaleFactor,this.combatDetails.combatStats.waterResistance*=labyrinthScaleFactor,this.combatDetails.combatStats.natureResistance*=labyrinthScaleFactor,this.combatDetails.combatStats.fireResistance*=labyrinthScaleFactor,["stabAccuracy","slashAccuracy","smashAccuracy","rangedAccuracy","magicAccuracy","stabDamage","slashDamage","smashDamage","rangedDamage","magicDamage","defensiveDamage","taskDamage","physicalAmplify","waterAmplify","natureAmplify","fireAmplify","healingAmplify","stabEvasion","slashEvasion","smashEvasion","rangedEvasion","magicEvasion","armor","waterResistance","natureResistance","fireResistance","overallResistance","maxHitpoints","maxManapoints","lifeSteal","hpRegenPer10","mpRegenPer10","physicalThorns","elementalThorns","combatDropRate","combatRareFind","combatDropQuantity","combatExperience","criticalRate","criticalDamage","armorPenetration","waterPenetration","naturePenetration","firePenetration","abilityHaste","tenacity","manaLeech","castSpeed","threat","parry","mayhem","pierce","curse","fury","weaken","ripple","bloom","blaze","finisher","smite","shatter","overkill","echo","fortify","consistency","attackSpeed","foodHaste","drinkConcentration","autoAttackDamage","abilityDamage","retaliation"].forEach(stat=>{gameMonster.combatDetails.combatStats[stat]==null&&(this.combatDetails.combatStats[stat]=0)}),this.combatDetails.combatStats.attackInterval==0&&(this.combatDetails.combatStats.attackInterval=gameMonster.combatDetails.attackInterval),super.updateCombatDetails()}},monster_default=Monster;var ONE_SECOND=1e9,HOT_TICK_INTERVAL=5*ONE_SECOND,DOT_TICK_INTERVAL=3*ONE_SECOND,REGEN_TICK_INTERVAL=10*ONE_SECOND,ENEMY_RESPAWN_INTERVAL=3*ONE_SECOND,PLAYER_RESPAWN_INTERVAL=150*ONE_SECOND,RESTART_INTERVAL=3*ONE_SECOND,ENRAGE_TICK_INTERVAL=60*ONE_SECOND,CombatSimulator=class extends EventTarget{constructor(players,zone,labyrinth,options={}){super(),this.players=players,this.zone=zone,this.labyrinth=labyrinth,this.eventQueue=new eventQueue_default,this.simResult=new simResult_default(zone,labyrinth,players.length),this.allPlayersDead=!1,this.enableHpMpVisualization=options.enableHpMpVisualization||!1,this.wipeLogs={buffer:new Array(200),index:0,count:0,maxSize:200}}addToWipeLogs(logEntry){let{buffer,maxSize}=this.wipeLogs;buffer[this.wipeLogs.index]=logEntry,this.wipeLogs.index=(this.wipeLogs.index+1)%maxSize,this.wipeLogs.count=Math.min(this.wipeLogs.count+1,maxSize)}logAndResetWipeLogs(){this.getOrderedWipeLogs().forEach(log=>{if(log.error)return;let time=(log.time/1e9).toFixed(2)}),this.wipeLogs.index=0,this.wipeLogs.count=0}buildCombatLog(source,ability,target,damageDone){try{let sourceHrid=source?.hrid||"UNKNOWN_SOURCE",targetHrid=target?.hrid||"UNKNOWN_TARGET",afterHp=target?.combatDetails?.currentHitpoints||0,beforeHp=Math.max(0,afterHp+damageDone),playersHp=this.players.map(p=>({hrid:p.hrid||"UNKNOWN_PLAYER",current:p.combatDetails?.currentHitpoints??0,max:p.combatDetails?.maxHitpoints??0}));return{time:this.simulationTime,wave:this.zone.encountersKilled-1,source:sourceHrid,ability,target:targetHrid,damage:damageDone,beforeHp,afterHp,playersHp,isCrit:!1}}catch(e){return{error:`[日志生成错误] ${e.message}`}}}generateCombatLog(source,ability,target,attackResult){try{let sourceHrid=source?.hrid||"UNKNOWN_SOURCE",targetHrid=target?.hrid||"UNKNOWN_TARGET",damage=attackResult?.damageDone||0,afterHp=target?.combatDetails?.currentHitpoints||0,beforeHp=Math.max(0,afterHp+damage),playersHp=this.players.map(p=>({hrid:p.hrid||"UNKNOWN_PLAYER",current:p.combatDetails?.currentHitpoints??0,max:p.combatDetails?.maxHitpoints??0}));return{time:this.simulationTime,wave:this.zone.encountersKilled-1,source:sourceHrid,ability,target:targetHrid,damage,beforeHp,afterHp,playersHp,isCrit:attackResult?.isCrit||!1}}catch(e){return{error:`[日志生成错误] ${e.message}`}}}getOrderedWipeLogs(){let{buffer,maxSize,count}=this.wipeLogs,logs=[];for(let i=0;i<count;i++){let idx=(this.wipeLogs.index-count+maxSize+i)%maxSize;logs.push(buffer[idx])}return logs}saveWipeLogsToSimResult(wave){let logs=this.getOrderedWipeLogs();this.simResult.addWipeEvent(logs,this.simulationTime,wave)}*simulate(simulationTimeLimit){this.reset();let ticks=0,combatStartEvent=new combatStartEvent_default(0);for(this.eventQueue.addEvent(combatStartEvent);this.simulationTime<simulationTimeLimit;){let nextEvent=this.eventQueue.getNextEvent();this.processEvent(nextEvent),ticks++,ticks==(this.labyrinth?200:1e3)&&(ticks=0,this.enableHpMpVisualization&&this.simResult.addTimeSeriesSnapshot(this.simulationTime,this.players),yield this.simulationTime/simulationTimeLimit)}if(this.simResult.isDungeon=this.zone?.isDungeon??!1,this.zone&&this.simResult.isDungeon)if(this.simResult.dungeonsCompleted=this.zone.dungeonsCompleted,this.simResult.dungeonsFailed=this.zone.dungeonsFailed,this.simResult.dungeonsCompleted<1){this.simResult.maxWaveReached=0;for(let i=1;i<=this.zone.dungeonSpawnInfo.maxWaves;i++){let waveName="#"+i.toString(),idx=this.simResult.timeSpentAlive.findIndex(e=>e.name===waveName);if(idx==-1||this.simResult.timeSpentAlive[idx].count==0)break;this.simResult.maxWaveReached=i}}else this.simResult.maxWaveReached=this.zone.dungeonSpawnInfo.maxWaves;this.simResult.simulatedTime=this.simulationTime;for(let i=0;i<this.players.length;i++)this.simResult.setDropRateMultipliers(this.players[i]),this.simResult.setManaUsed(this.players[i]);if(this.zone?.isDungeon&&Object.entries(this.zone.dungeonSpawnInfo.fixedSpawnsMap).forEach(([wave,monsters])=>{let waveName="#"+wave.toString();monsters.forEach(monster=>{waveName+=","+monster.combatMonsterHrid}),this.simResult.bossSpawns.push(waveName)}),this.zone?.isDungeon&&this.zone.monsterSpawnInfo.bossSpawns)for(let boss of this.zone.monsterSpawnInfo.bossSpawns)this.simResult.bossSpawns.push(boss.combatMonsterHrid);return this.labyrinth&&(this.simResult.labyAttemptCount=this.labyrinth.attemptCount),this.simResult}reset(){this.tempDungeonCount=0,this.simulationTime=0,this.eventQueue.clear(),this.simResult=new simResult_default(this.zone,this.labyrinth,this.players.length)}processEvent(event){switch(this.simulationTime=event.time,event.type){case combatStartEvent_default.type:this.processCombatStartEvent(event);break;case playerRespawnEvent_default.type:this.processPlayerRespawnEvent(event);break;case enemyRespawnEvent_default.type:this.processEnemyRespawnEvent(event);break;case autoAttackEvent_default.type:this.processAutoAttackEvent(event);break;case consumableTickEvent_default.type:this.processConsumableTickEvent(event);break;case damageOverTimeEvent_default.type:this.processDamageOverTimeTickEvent(event);break;case checkBuffExpirationEvent_default.type:this.processCheckBuffExpirationEvent(event);break;case regenTickEvent_default.type:this.processRegenTickEvent(event);break;case stunExpirationEvent_default.type:this.processStunExpirationEvent(event);break;case blindExpirationEvent_default.type:this.processBlindExpirationEvent(event);break;case silenceExpirationEvent_default.type:this.processSilenceExpirationEvent(event);break;case curseExpirationEvent_default.type:this.processCurseExpirationEvent(event);break;case weakenExpirationEvent_default.type:this.processWeakenExpirationEvent(event);break;case fortifyExpirationEvent_default.type:this.processFortifyExpirationEvent(event);break;case furyExpirationEvent_default.type:this.processFuryExpirationEvent(event);break;case provokeExposeExpirationEvent_default.type:this.processProvokeExposeExpirationEvent(event);break;case enrageTickEvent_default.type:this.processEnrageTickEvent(event);break;case abilityCastEndEvent_default.type:this.tryUseAbility(event.source,event.ability);break;case awaitCooldownEvent_default.type:this.addNextAttackEvent(event.source);break;case cooldownReadyEvent_default.type:break}this.checkTriggers()}processCombatStartEvent(event){for(let i=0;i<this.players.length;i++)event.time==0&&this.players[i].generatePermanentBuffs(),this.labyrinth?this.players[i].reset():this.players[i].reset(this.simulationTime);let regenTickEvent=new regenTickEvent_default(this.simulationTime+REGEN_TICK_INTERVAL);this.eventQueue.addEvent(regenTickEvent),this.startNewEncounter()}processPlayerRespawnEvent(event){let respawningPlayer=this.players.find(player=>player.hrid===event.hrid);respawningPlayer.combatDetails.currentHitpoints=respawningPlayer.combatDetails.maxHitpoints,respawningPlayer.combatDetails.currentManapoints=respawningPlayer.combatDetails.maxManapoints,respawningPlayer.clearCCs(),this.allPlayersDead?(this.allPlayersDead=!1,this.startAttacks()):this.addNextAttackEvent(respawningPlayer)}processEnemyRespawnEvent(event){this.startNewEncounter()}startNewEncounter(){if(this.allPlayersDead&&(this.allPlayersDead=!1,this.zone&&this.zone.failWave()),this.zone)if(!this.zone.isDungeon)this.enemies=this.zone.getRandomEncounter();else{this.enemies=this.zone.getNextWave(),this.simResult.updateTimeSpentAlive("#"+(this.zone.encountersKilled-1).toString(),!0,this.simulationTime);let currentDungeonCount=this.zone.dungeonsCompleted;if(currentDungeonCount>this.tempDungeonCount){this.tempDungeonCount=currentDungeonCount;for(let i=0;i<this.players.length;i++)this.players[i].combatDetails.currentHitpoints=this.players[i].combatDetails.maxHitpoints,this.players[i].combatDetails.currentManapoints=this.players[i].combatDetails.maxManapoints}}this.labyrinth&&(this.enemies=this.labyrinth.getMonster(),this.labyrinth.updateEnconterStartTime(this.simulationTime)),this.enemies.forEach(enemy=>{enemy.reset(this.simulationTime),this.simResult.updateTimeSpentAlive(enemy.hrid,!0,this.simulationTime)}),this.eventQueue.clearEventsOfType(enrageTickEvent_default.type);let enrageTickEvent=new enrageTickEvent_default(this.simulationTime+ENRAGE_TICK_INTERVAL,ENRAGE_TICK_INTERVAL);this.eventQueue.addEvent(enrageTickEvent),this.enrageBeginTime=this.simulationTime,this.eventQueue.clearEventsOfType(abilityCastEndEvent_default.type),this.checkTriggers(),this.startAttacks()}startAttacks(){let units=[...this.players];this.enemies&&units.push(...this.enemies);for(let unit of units)unit.combatDetails.currentHitpoints<=0||this.addNextAttackEvent(unit)}checkParry(targets){let parryUnits=targets.filter(unit=>unit&&unit.combatDetails.currentHitpoints>0&&unit.combatDetails.combatStats.parry>0);if(parryUnits.length<=0)return;let maxAttempts=Math.min(parryUnits.length,5);for(let i=0;i<maxAttempts;i++)if(parryUnits[i].combatDetails.combatStats.parry>Math.random())return parryUnits[i]}processAutoAttackEvent(event){let targets=event.source.isPlayer?this.enemies:this.players;if(!targets)return;let aliveTargets=targets.filter(unit=>unit&&unit.combatDetails.currentHitpoints>0);for(let i=0;i<aliveTargets.length;i++){let target=aliveTargets[i];if(!event.source.isPlayer&&aliveTargets.length>1){let cumulativeThreat=0,cumulativeRanges=[];aliveTargets.forEach(player=>{let playerThreat=player.combatDetails.combatStats.threat;cumulativeThreat+=playerThreat,cumulativeRanges.push({player,rangeStart:cumulativeThreat-playerThreat,rangeEnd:cumulativeThreat})});let randomValueHit=Math.random()*cumulativeThreat;target=cumulativeRanges.find(range=>randomValueHit>=range.rangeStart&&randomValueHit<range.rangeEnd).player}let source=event.source,parryTarget=this.checkParry(targets),isParryCounter=!1;if(parryTarget&&(target=source,source=parryTarget,isParryCounter=!0),isParryCounter){let lowestHpParryPartyUnit=aliveTargets.reduce((prev,cur)=>prev.combatDetails.currentHitpoints<cur.combatDetails.currentHitpoints?prev:cur),addedHealth=lowestHpParryPartyUnit.addHitpoints(100);this.simResult.addHitpointsGained(lowestHpParryPartyUnit,"parry",addedHealth)}let attackResult=combatUtilities_default.processAttack(source,target,null,!0,!isParryCounter&&i==aliveTargets.length-1);if(this.zone?.isDungeon&&target.isPlayer&&attackResult.didHit&&attackResult.damageDone>0){let log=this.generateCombatLog(source,"autoAttack",target,attackResult);this.addToWipeLogs(log)}let mayhem=source.combatDetails.combatStats.mayhem>Math.random();if(!isParryCounter&&attackResult.didHit&&source.combatDetails.combatStats.curse>0){let currentCurseEvent=this.eventQueue.getMatching(event2=>event2.type==curseExpirationEvent_default.type&&event2.source==target),currentCurseAmount=0;currentCurseEvent&&(currentCurseAmount=currentCurseEvent.curseAmount),this.eventQueue.clearMatching(event2=>event2.type==curseExpirationEvent_default.type&&event2.source==target);let curseExpirationEvent=new curseExpirationEvent_default(this.simulationTime+15e9,currentCurseAmount,target),curseBuff={uniqueHrid:"/buff_uniques/curse",typeHrid:"/buff_types/damage_taken",ratioBoost:0,ratioBoostLevelBonus:0,flatBoost:source.combatDetails.combatStats.curse*curseExpirationEvent.curseAmount,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:15e9,casterHrid:source.hrid};target.addBuff(curseBuff,this.simulationTime),this.eventQueue.addEvent(curseExpirationEvent)}if(!isParryCounter&&source.combatDetails.combatStats.fury>0){let currentFuryEvent=this.eventQueue.getMatching(event2=>event2.type==furyExpirationEvent_default.type&&event2.source==source);this.eventQueue.clearMatching(event2=>event2.type==furyExpirationEvent_default.type&&event2.source==source);let furyExpireTime=15e9,maxFuryStack=5,furyAmount=0;currentFuryEvent&&(furyAmount=currentFuryEvent.furyAmount),attackResult.didHit?furyAmount=Math.min(furyAmount+1,maxFuryStack):furyAmount=furyAmount/2;let furyAccuracyBuf={uniqueHrid:"/buff_uniques/fury_accuracy",typeHrid:"/buff_types/accuracy",ratioBoost:furyAmount*source.combatDetails.combatStats.fury,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:furyExpireTime},furyDamageBuf={uniqueHrid:"/buff_uniques/fury_damage",typeHrid:"/buff_types/damage",ratioBoost:furyAmount*source.combatDetails.combatStats.fury,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:furyExpireTime};if(furyAmount>0){let furyExpirationEvent=new furyExpirationEvent_default(this.simulationTime+furyExpireTime,furyAmount,source);this.eventQueue.addEvent(furyExpirationEvent),source.addBuffs([furyAccuracyBuf,furyDamageBuf],this.simulationTime)}else source.removeBuffs([furyAccuracyBuf,furyDamageBuf])}if(!isParryCounter&&target.combatDetails.combatStats.weaken>0){let currentWeakenEvent=this.eventQueue.getMatching(event2=>event2.type==weakenExpirationEvent_default.type&&event2.source==source),weakenAmount=0;currentWeakenEvent&&(weakenAmount=currentWeakenEvent.weakenAmount),this.eventQueue.clearMatching(event2=>event2.type==weakenExpirationEvent_default.type&&event2.source==source);let weakenExpirationEvent=new weakenExpirationEvent_default(this.simulationTime+15e9,weakenAmount,source),weakenBuff={uniqueHrid:"/buff_uniques/weaken",typeHrid:"/buff_types/damage",ratioBoost:-1*target.combatDetails.combatStats.weaken*weakenExpirationEvent.weakenAmount,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:15e9,casterHrid:target.hrid};source.addBuff(weakenBuff,this.simulationTime),this.eventQueue.addEvent(weakenExpirationEvent)}!isParryCounter&&target.combatDetails.combatStats.fortify>0&&this.processFortifyEffect(target);let provokeExposeBuffBoost=target.getBuffBoost("/buff_types/expose");if(!isParryCounter&&provokeExposeBuffBoost.ratioBoost>0){let provokeExposeRatio=Math.min(.5,target.combatDetails.totalOverallResistance*provokeExposeBuffBoost.ratioBoost/100);provokeExposeRatio>0&&this.processProvokeExposeEffect(source,provokeExposeRatio)}if(!mayhem||mayhem&&attackResult.didHit||mayhem&&i==aliveTargets.length-1){let attackType="autoAttack";parryTarget&&(attackType="parry"),this.simResult.addAttack(source,target,attackType,attackResult.didHit?attackResult.damageDone:"miss"),attackResult.overkillDamageDone>0&&this.simResult.addAttack(source,target,"overkill",attackResult.overkillDamageDone)}if(attackResult.lifeStealHeal>0&&this.simResult.addHitpointsGained(source,"lifesteal",attackResult.lifeStealHeal),attackResult.manaLeechMana>0&&this.simResult.addManapointsGained(source,"manaLeech",attackResult.manaLeechMana),attackResult.thornDamageDone>0&&this.simResult.addAttack(target,source,attackResult.thornType,attackResult.thornDamageDone),this.zone?.isDungeon&&attackResult.thornDamageDone>0&&source.isPlayer){let log=this.buildCombatLog(target,attackResult.thornType,source,attackResult.thornDamageDone);this.addToWipeLogs(log)}if(target.combatDetails.combatStats.retaliation>0&&this.simResult.addAttack(target,source,"retaliation",attackResult.retaliationDamageDone>0?attackResult.retaliationDamageDone:"miss"),this.zone?.isDungeon&&attackResult.retaliationDamageDone>0&&source.isPlayer){let log=this.buildCombatLog(target,"retaliation",source,attackResult.retaliationDamageDone);this.addToWipeLogs(log)}if(target.combatDetails.currentHitpoints==0&&(this.eventQueue.clearEventsForUnit(target),this.simResult.addDeath(target),target.isPlayer||this.simResult.updateTimeSpentAlive(target.hrid,!1,this.simulationTime)),source.combatDetails.currentHitpoints==0&&(attackResult.thornDamageDone!=0||attackResult.retaliationDamageDone!=0)){this.eventQueue.clearEventsForUnit(source),this.simResult.addDeath(source),source.isPlayer||this.simResult.updateTimeSpentAlive(source.hrid,!1,this.simulationTime);break}if(!(mayhem&&!attackResult.didHit)&&(!attackResult.didHit||parryTarget||source.combatDetails.combatStats.pierce<=Math.random()))break}this.checkEncounterEnd()||this.addNextAttackEvent(event.source)}checkEncounterEnd(){if(this.enemies){let deadEnemies=this.enemies.filter(enemy=>enemy.combatDetails.currentHitpoints<=0&&enemy.experienceRate==0);deadEnemies.length>0&&deadEnemies.forEach(enemy=>{let aliveDuration=this.simulationTime-this.enrageBeginTime;aliveDuration>enemy.enrageTime&&(aliveDuration=enemy.enrageTime),enemy.experienceRate=1+aliveDuration/enemy.enrageTime})}let encounterEnded=!1;if(this.enemies&&!this.enemies.some(enemy=>enemy.combatDetails.currentHitpoints>0)){this.eventQueue.clearEventsOfType(autoAttackEvent_default.type);let enemyRespawnEvent=new enemyRespawnEvent_default(this.simulationTime+ENEMY_RESPAWN_INTERVAL);this.eventQueue.addEvent(enemyRespawnEvent),this.enemies.some(enemy=>enemy.experienceRate<=0);let totalExp=this.enemies.map(enemy=>enemy.experience*enemy.experienceRate).reduce((a,b)=>a+b,0);this.players.forEach(player=>{this.simResult.addExperienceGain(player,totalExp/this.players.length)}),this.enemies=null,this.zone?.isDungeon&&(this.simResult.updateTimeSpentAlive("#"+(this.zone.encountersKilled-1).toString(),!1,this.simulationTime),this.zone.encountersKilled>this.zone.dungeonSpawnInfo.maxWaves&&(this.simResult.updateDungenonFinish("#1",this.simulationTime),this.simResult.lastDungeonFinishTime=this.simulationTime)),this.simResult.addEncounterEnd(),this.simResult.lastEncounterFinishTime=this.simulationTime,encounterEnded=!0}if(this.players.forEach(player=>{if(player.combatDetails.currentHitpoints<=0&&!this.eventQueue.containsEventOfTypeAndHrid(playerRespawnEvent_default.type,player.hrid)){if(this.zone&&!this.zone.isDungeon){let playerRespawnEvent=new playerRespawnEvent_default(this.simulationTime+PLAYER_RESPAWN_INTERVAL,player.hrid);this.eventQueue.addEvent(playerRespawnEvent)}this.simResult.addRanOutOfManaCount(player,!1,this.simulationTime)}}),!this.players.some(player=>player.combatDetails.currentHitpoints>0)){if(this.zone)if(this.zone.isDungeon){this.saveWipeLogsToSimResult(this.zone.encountersKilled-1),this.wipeLogs.index=0,this.wipeLogs.count=0,this.eventQueue.clearEventsOfType(autoAttackEvent_default.type),this.eventQueue.clearEventsOfType(abilityCastEndEvent_default.type),this.eventQueue.clearEventsOfType(damageOverTimeEvent_default.type),this.eventQueue.clearEventsOfType(consumableTickEvent_default.type),this.eventQueue.clearEventsOfType(regenTickEvent_default.type),this.eventQueue.clearEventsOfType(enrageTickEvent_default.type),this.eventQueue.clearEventsOfType(stunExpirationEvent_default.type),this.eventQueue.clearEventsOfType(blindExpirationEvent_default.type),this.eventQueue.clearEventsOfType(silenceExpirationEvent_default.type),this.eventQueue.clearEventsOfType(awaitCooldownEvent_default.type),this.enemies=null;let combatStartEvent=new combatStartEvent_default(this.simulationTime+RESTART_INTERVAL);this.eventQueue.addEvent(combatStartEvent)}else this.eventQueue.clearEventsOfType(autoAttackEvent_default.type),this.eventQueue.clearEventsOfType(abilityCastEndEvent_default.type);encounterEnded=!0,this.allPlayersDead=!0}if(this.labyrinth&&(this.labyrinth.checkTimeout(this.simulationTime)||encounterEnded)){this.enemies=null,encounterEnded=!0,this.eventQueue.clear();let combatStartEvent=new combatStartEvent_default(this.simulationTime);this.eventQueue.addEvent(combatStartEvent)}return encounterEnded}addNextAttackEvent(source){if(this.eventQueue.getMatching(event=>(event.type==abilityCastEndEvent_default.type||event.type==autoAttackEvent_default.type)&&event.source==source))return;let target,friendlies,enemies;source.isPlayer?(target=combatUtilities_default.getTarget(this.enemies),friendlies=this.players,enemies=this.enemies):(target=combatUtilities_default.getTarget(this.players),friendlies=this.enemies,enemies=this.players);let usedAbility=!1,skipNextAbility=!1,abilitiesToTry=source.abilities.filter(ability=>ability!=null);if(source.isPlayer&&(abilitiesToTry=[...abilitiesToTry.filter(ability=>ability.cooldownDuration>0),...abilitiesToTry.filter(ability=>ability.cooldownDuration<=0)]),abilitiesToTry.forEach(ability=>{if(!usedAbility&&!skipNextAbility&&ability.shouldTrigger(this.simulationTime,source,target,friendlies,enemies)&&(this.canUseAbility(source,ability,!0)||(skipNextAbility=!0),!skipNextAbility)){let castDuration=ability.castDuration;castDuration/=1+source.combatDetails.combatStats.castSpeed;let abilityCastEndEvent=new abilityCastEndEvent_default(this.simulationTime+castDuration,source,ability);this.eventQueue.addEvent(abilityCastEndEvent),ability.isCharged&&(ability.lastUsed=this.simulationTime),usedAbility=!0}}),usedAbility){source.isOutOfMana=!1;return}if(enemies)if(source.isBlinded)source.isOutOfMana=!0;else{let autoAttackEvent=new autoAttackEvent_default(this.simulationTime+source.combatDetails.combatStats.attackInterval,source);this.eventQueue.addEvent(autoAttackEvent)}}processConsumableTickEvent(event){if(event.consumable.hitpointRestore>0){let tickValue=combatUtilities_default.calculateTickValue(event.consumable.hitpointRestore,event.totalTicks,event.currentTick),hitpointsAdded=event.source.addHitpoints(tickValue);this.simResult.addHitpointsGained(event.source,event.consumable.hrid,hitpointsAdded)}if(event.consumable.manapointRestore>0){let tickValue=combatUtilities_default.calculateTickValue(event.consumable.manapointRestore,event.totalTicks,event.currentTick),manapointsAdded=event.source.addManapoints(tickValue);if(this.simResult.addManapointsGained(event.source,event.consumable.hrid,manapointsAdded),event.source.isOutOfMana){let awaitCooldownEvent=new awaitCooldownEvent_default(this.simulationTime,event.source);this.eventQueue.addEvent(awaitCooldownEvent)}}if(event.currentTick<event.totalTicks){let consumableTickEvent=new consumableTickEvent_default(this.simulationTime+HOT_TICK_INTERVAL,event.source,event.consumable,event.totalTicks,event.currentTick+1);this.eventQueue.addEvent(consumableTickEvent)}}processDamageOverTimeTickEvent(event){let tickDamage=combatUtilities_default.calculateTickValue(event.damage,event.totalTicks,event.currentTick),damage=Math.min(tickDamage,event.target.combatDetails.currentHitpoints);if(event.target.combatDetails.currentHitpoints-=damage,this.simResult.addAttack(event.sourceRef,event.target,"damageOverTime",damage),this.zone?.isDungeon&&event.target.isPlayer){let log=this.buildCombatLog("","damageOverTime",event.target,damage);this.addToWipeLogs(log)}if(event.currentTick<event.totalTicks){let damageOverTimeTickEvent=new damageOverTimeEvent_default(this.simulationTime+DOT_TICK_INTERVAL,event.sourceRef,event.target,event.damage,event.totalTicks,event.currentTick+1,event.combatStyleHrid);this.eventQueue.addEvent(damageOverTimeTickEvent)}event.target.combatDetails.currentHitpoints==0&&(this.eventQueue.clearEventsForUnit(event.target),this.simResult.addDeath(event.target),event.target.isPlayer||this.simResult.updateTimeSpentAlive(event.target.hrid,!1,this.simulationTime)),this.checkEncounterEnd()}processRegenTickEvent(event){let units=[...this.players];for(let unit of units){if(unit.combatDetails.currentHitpoints<=0)continue;let hitpointRegen=Math.floor(unit.combatDetails.maxHitpoints*unit.combatDetails.combatStats.hpRegenPer10),hitpointsAdded=unit.addHitpoints(hitpointRegen);this.simResult.addHitpointsGained(unit,"regen",hitpointsAdded);let manapointRegen=Math.floor(unit.combatDetails.maxManapoints*unit.combatDetails.combatStats.mpRegenPer10),manapointsAdded=unit.addManapoints(manapointRegen);if(this.simResult.addManapointsGained(unit,"regen",manapointsAdded),unit.isOutOfMana){let awaitCooldownEvent=new awaitCooldownEvent_default(this.simulationTime,unit);this.eventQueue.addEvent(awaitCooldownEvent)}}let regenTickEvent=new regenTickEvent_default(this.simulationTime+REGEN_TICK_INTERVAL);this.eventQueue.addEvent(regenTickEvent)}processCheckBuffExpirationEvent(event){event.source.removeExpiredBuffs(this.simulationTime)}processStunExpirationEvent(event){event.source.isStunned=!1,this.addNextAttackEvent(event.source)}processBlindExpirationEvent(event){event.source.isBlinded=!1,this.addNextAttackEvent(event.source)}processSilenceExpirationEvent(event){event.source.isSilenced=!1}processCurseExpirationEvent(event){event.source.removeExpiredBuffs(this.simulationTime)}processWeakenExpirationEvent(event){event.source.removeExpiredBuffs(this.simulationTime)}processFortifyExpirationEvent(event){event.source.removeExpiredBuffs(this.simulationTime)}processFuryExpirationEvent(event){event.source.removeExpiredBuffs(this.simulationTime)}processProvokeExposeExpirationEvent(event){event.source.removeExpiredBuffs(this.simulationTime)}processEnrageTickEvent(event){if(!this.enemies)return;let maxEnrageStack=10;this.enemies.filter(enemy=>enemy.combatDetails.currentHitpoints>0).forEach(enemy=>{let nowStack=Math.min(maxEnrageStack,Math.floor(event.encounterTime/enemy.enrageTime));if(nowStack<=0)return;let enrageDamageBuff={uniqueHrid:"/buff_uniques/enrage_damage",typeHrid:"/buff_types/damage",ratioBoost:nowStack*.1,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:ENRAGE_TICK_INTERVAL},enrageAccuracyBuff={uniqueHrid:"/buff_uniques/enrage_accuracy",typeHrid:"/buff_types/accuracy",ratioBoost:nowStack*.1,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:ENRAGE_TICK_INTERVAL};enemy.addBuffs([enrageDamageBuff,enrageAccuracyBuff]),this.simResult.maxEnrageStack=Math.max(this.simResult.maxEnrageStack,nowStack)});let enrageTickEvent=new enrageTickEvent_default(this.simulationTime+ENRAGE_TICK_INTERVAL,event.encounterTime+ENRAGE_TICK_INTERVAL);this.eventQueue.addEvent(enrageTickEvent)}checkTriggers(){let triggeredSomething;do triggeredSomething=!1,this.players.filter(player=>player.combatDetails.currentHitpoints>0).forEach(player=>{this.checkTriggersForUnit(player,this.players,this.enemies)&&(triggeredSomething=!0)}),this.enemies&&this.enemies.filter(enemy=>enemy.combatDetails.currentHitpoints>0).forEach(enemy=>{this.checkTriggersForUnit(enemy,this.enemies,this.players)&&(triggeredSomething=!0)});while(triggeredSomething)}checkTriggersForUnit(unit,friendlies,enemies){if(unit.combatDetails.currentHitpoints<=0)throw new Error("Checking triggers for a dead unit");let triggeredSomething=!1,target=combatUtilities_default.getTarget(enemies);for(let food of unit.food)food&&food.shouldTrigger(this.simulationTime,unit,target,friendlies,enemies)&&this.tryUseConsumable(unit,food)&&(triggeredSomething=!0);for(let drink of unit.drinks)drink&&drink.shouldTrigger(this.simulationTime,unit,target,friendlies,enemies)&&this.tryUseConsumable(unit,drink)&&(triggeredSomething=!0);return triggeredSomething}tryUseConsumable(source,consumable){if(source.combatDetails.currentHitpoints<=0)return!1;consumable.lastUsed=this.simulationTime;let consumeCooldown=consumable.cooldownDuration;source.combatDetails.combatStats.drinkConcentration>0&&consumable.catagoryHrid.includes("drink")?consumeCooldown=consumeCooldown/(1+source.combatDetails.combatStats.drinkConcentration):source.combatDetails.combatStats.foodHaste>0&&consumable.catagoryHrid.includes("food")&&(consumeCooldown=consumeCooldown/(1+source.combatDetails.combatStats.foodHaste));let cooldownReadyEvent=new cooldownReadyEvent_default(this.simulationTime+consumeCooldown);if(this.eventQueue.addEvent(cooldownReadyEvent),this.simResult.addConsumableUse(source,consumable),consumable.recoveryDuration==0){if(consumable.hitpointRestore>0){let hitpointsAdded=source.addHitpoints(consumable.hitpointRestore);this.simResult.addHitpointsGained(source,consumable.hrid,hitpointsAdded)}if(consumable.manapointRestore>0){let manapointsAdded=source.addManapoints(consumable.manapointRestore);if(this.simResult.addManapointsGained(source,consumable.hrid,manapointsAdded),source.isOutOfMana){let awaitCooldownEvent=new awaitCooldownEvent_default(this.simulationTime,source);this.eventQueue.addEvent(awaitCooldownEvent)}}}else{let consumableTickEvent=new consumableTickEvent_default(this.simulationTime+HOT_TICK_INTERVAL,source,consumable,consumable.recoveryDuration/HOT_TICK_INTERVAL,1);this.eventQueue.addEvent(consumableTickEvent)}for(let buff of consumable.buffs){let currentBuff=structuredClone(buff);source.combatDetails.combatStats.drinkConcentration>0&&consumable.catagoryHrid.includes("drink")&&(currentBuff.ratioBoost*=1+source.combatDetails.combatStats.drinkConcentration,currentBuff.flatBoost*=1+source.combatDetails.combatStats.drinkConcentration,currentBuff.duration=currentBuff.duration/(1+source.combatDetails.combatStats.drinkConcentration)),source.addBuff(currentBuff,this.simulationTime);let checkBuffExpirationEvent=new checkBuffExpirationEvent_default(this.simulationTime+currentBuff.duration,source);this.eventQueue.addEvent(checkBuffExpirationEvent)}return!0}canUseAbility(source,ability,oomCheck){return source.combatDetails.currentHitpoints<=0?!1:source.combatDetails.currentManapoints<ability.manaCost?(source.isPlayer&&oomCheck&&this.simResult.addRanOutOfManaCount(source,!0,this.simulationTime),!1):(source.isPlayer&&oomCheck&&this.simResult.addRanOutOfManaCount(source,!1,this.simulationTime),!0)}tryUseAbility(source,ability){if(ability.isCharged&&(source.isCharged=!1),!this.canUseAbility(source,ability,!0))return!1;source.isPlayer&&(source.abilityManaCosts.has(ability.hrid)?source.abilityManaCosts.set(ability.hrid,source.abilityManaCosts.get(ability.hrid)+ability.manaCost):source.abilityManaCosts.set(ability.hrid,ability.manaCost)),source.combatDetails.currentManapoints-=ability.manaCost,ability.isCharged||(ability.lastUsed=this.simulationTime);let haste=source.combatDetails.combatStats.abilityHaste,cooldownDuration=ability.cooldownDuration;haste>0&&(cooldownDuration=cooldownDuration*100/(100+haste));let todoAbilities=[ability];source.combatDetails.combatStats.blaze>0&&Math.random()<source.combatDetails.combatStats.blaze&&todoAbilities.push(new ability_default("blaze")),source.combatDetails.combatStats.bloom>0&&Math.random()<source.combatDetails.combatStats.bloom&&todoAbilities.push(new ability_default("bloom"));let isEchoTriggered=source.combatDetails.combatStats.echo>0&&Math.random()<source.combatDetails.combatStats.echo;for(let todoAbilityIndex=0;todoAbilityIndex<todoAbilities.length;todoAbilityIndex++){let todoAbility=todoAbilities[todoAbilityIndex];for(let abilityEffect of todoAbility.abilityEffects)switch(abilityEffect.effectType){case"/ability_effect_types/buff":this.processAbilityBuffEffect(source,todoAbility,abilityEffect);break;case"/ability_effect_types/damage":todoAbility.hrid=="blaze"?this.processAbilityDamageEffect(source,todoAbility,{...abilityEffect,ignoreAbilityDamage:!0,ignoreParry:!0}):this.processAbilityDamageEffect(source,todoAbility,abilityEffect);break;case"/ability_effect_types/heal":this.processAbilityHealEffect(source,todoAbility,abilityEffect);break;case"/ability_effect_types/spend_hp":this.processAbilitySpendHpEffect(source,todoAbility,abilityEffect);break;case"/ability_effect_types/revive":this.processAbilityReviveEffect(source,todoAbility,abilityEffect);break;case"/ability_effect_types/promote":this.eventQueue.clearEventsForUnit(source),source=this.processAbilityPromoteEffect(source,todoAbility,abilityEffect),this.addNextAttackEvent(source);break;default:throw new Error("Unsupported effect type for ability: "+todoAbility.hrid+" effectType: "+abilityEffect.effectType)}}if(isEchoTriggered)for(let abilityEffect of ability.abilityEffects)abilityEffect.effectType=="/ability_effect_types/damage"?this.processAbilityDamageEffect(source,ability,this.buildEchoAbilityEffect(abilityEffect)):abilityEffect.effectType=="/ability_effect_types/heal"&&this.processAbilityHealEffect(source,ability,this.buildEchoAbilityEffect(abilityEffect));if(source.combatDetails.combatStats.ripple>0&&Math.random()<source.combatDetails.combatStats.ripple){let manapointsAdded=source.addManapoints(10);this.simResult.addManapointsGained(source,"ripple",manapointsAdded);for(let ability2 of source.abilities)ability2&&ability2.lastUsed&&ability2.lastUsed+ability2.cooldownDuration-this.simulationTime>0&&(ability2.lastUsed=Math.max(ability2.lastUsed-ONE_SECOND*2,this.simulationTime-ability2.cooldownDuration))}return this.addNextAttackEvent(source),source.combatDetails.currentHitpoints==0&&(this.eventQueue.clearEventsForUnit(source),this.simResult.addDeath(source),source.isPlayer||this.simResult.updateTimeSpentAlive(source.hrid,!1,this.simulationTime)),this.checkEncounterEnd(),!0}buildEchoAbilityEffect(abilityEffect){return{...abilityEffect,damageFlat:(abilityEffect.damageFlat??0)*.5,damageRatio:(abilityEffect.damageRatio??0)*.5,armorDamageRatio:(abilityEffect.armorDamageRatio??0)*.5,overallResistanceDamageRatio:(abilityEffect.overallResistanceDamageRatio??0)*.5,damageOverTimeRatio:0,damageOverTimeDuration:0,pierceChance:0,blindChance:0,blindDuration:0,silenceChance:0,silenceDuration:0,stunChance:0,stunDuration:0,buffs:null,isEchoHit:!0,ignoreParry:!0}}processAbilityBuffEffect(source,ability,abilityEffect){if(abilityEffect.targetType=="allAllies"){let targets=source.isPlayer?this.players:this.enemies;for(let target of targets.filter(unit=>unit&&unit.combatDetails.currentHitpoints>0))for(let buff of abilityEffect.buffs){let currentBuff=structuredClone(buff);if(ability.isSpecialAbility&&buff.multiplierForSkillHrid&&buff.multiplierPerSkillLevel>0){let multiplier=1+source.combatDetails[buff.multiplierForSkillHrid.split("/")[2]+"Level"]*buff.multiplierPerSkillLevel;currentBuff.flatBoost*=multiplier,currentBuff.ratioBoost*=multiplier}currentBuff.casterHrid=source.hrid,target.addBuff(currentBuff,this.simulationTime);let checkBuffExpirationEvent=new checkBuffExpirationEvent_default(this.simulationTime+buff.duration,target);this.eventQueue.addEvent(checkBuffExpirationEvent)}return}if(abilityEffect.targetType!="self")throw new Error("Unsupported target type for buff ability effect: "+ability.hrid);for(let buff of abilityEffect.buffs){let currentBuff=structuredClone(buff);if(currentBuff.isPerDamageDealt){if(source.lastDamageDone==0)continue;currentBuff.flatBoost=source.lastDamageDone*currentBuff.flatBoost}currentBuff.casterHrid=source.hrid,source.addBuff(currentBuff,this.simulationTime);let checkBuffExpirationEvent=new checkBuffExpirationEvent_default(this.simulationTime+buff.duration,source);this.eventQueue.addEvent(checkBuffExpirationEvent)}}processAbilityDamageEffect(source,ability,abilityEffect){let targets;switch(abilityEffect.targetType){case"enemy":case"allEnemies":targets=source.isPlayer?this.enemies:this.players;break;default:throw new Error("Unsupported target type for damage ability effect: "+ability.hrid)}if(!targets)return;let avoidTarget=[],isSkipParry=!!abilityEffect.ignoreParry,isEchoHit=abilityEffect.isEchoHit??!1,isFirstTarget=!0,aliveTargets=targets.filter(unit=>unit&&unit.combatDetails.currentHitpoints>0);for(let target of aliveTargets){let parryTarget;if(isSkipParry||(parryTarget=this.checkParry(aliveTargets),isSkipParry=!0),parryTarget){let tempTarget=source,tempSource=parryTarget,lowestHpParryPartyUnit=aliveTargets.reduce((prev,cur)=>prev.combatDetails.currentHitpoints<cur.combatDetails.currentHitpoints?prev:cur),addedHealth=lowestHpParryPartyUnit.addHitpoints(100);this.simResult.addHitpointsGained(lowestHpParryPartyUnit,"parry",addedHealth);let attackResult=combatUtilities_default.processAttack(tempSource,tempTarget);this.simResult.addAttack(tempSource,tempTarget,"parry",attackResult.didHit?attackResult.damageDone:"miss"),attackResult.overkillDamageDone>0&&this.simResult.addAttack(tempSource,tempTarget,"overkill",attackResult.overkillDamageDone),attackResult.lifeStealHeal>0&&this.simResult.addHitpointsGained(tempSource,"lifesteal",attackResult.lifeStealHeal),attackResult.manaLeechMana>0&&this.simResult.addManapointsGained(tempSource,"manaLeech",attackResult.manaLeechMana),attackResult.thornDamageDone>0&&this.simResult.addAttack(tempTarget,tempSource,attackResult.thornType,attackResult.thornDamageDone),tempTarget.combatDetails.combatStats.retaliation>0&&this.simResult.addAttack(tempTarget,tempSource,"retaliation",attackResult.retaliationDamageDone>0?attackResult.retaliationDamageDone:"miss"),tempTarget.combatDetails.currentHitpoints==0&&(this.eventQueue.clearEventsForUnit(tempTarget),this.simResult.addDeath(tempTarget),tempTarget.isPlayer||this.simResult.updateTimeSpentAlive(tempTarget.hrid,!1,this.simulationTime)),tempSource.combatDetails.currentHitpoints==0&&(attackResult.thornDamageDone!=0||attackResult.retaliationDamageDone!=0)&&(this.eventQueue.clearEventsForUnit(tempSource),this.simResult.addDeath(tempSource),tempSource.isPlayer||this.simResult.updateTimeSpentAlive(tempSource.hrid,!1,this.simulationTime))}else{if(targets=targets.filter(unit=>unit&&!avoidTarget.includes(unit.hrid)&&unit.combatDetails.currentHitpoints>0),!source.isPlayer&&targets.length>0&&abilityEffect.targetType=="enemy"){let cumulativeThreat=0,cumulativeRanges=[];targets.forEach(player=>{let playerThreat=player.combatDetails.combatStats.threat;cumulativeThreat+=playerThreat,cumulativeRanges.push({player,rangeStart:cumulativeThreat-playerThreat,rangeEnd:cumulativeThreat})});let randomValueHit=Math.random()*cumulativeThreat;target=cumulativeRanges.find(range=>randomValueHit>=range.rangeStart&&randomValueHit<range.rangeEnd).player,avoidTarget.push(target.hrid)}if(targets.length<=0)break;let attackResult=combatUtilities_default.processAttack(source,target,abilityEffect,isFirstTarget&&!isEchoHit);if(isFirstTarget=!1,this.zone?.isDungeon&&target.isPlayer&&attackResult.didHit&&attackResult.damageDone>0){let log=this.generateCombatLog(source,ability.hrid,target,attackResult);this.addToWipeLogs(log)}if(source.lastDamageDone=attackResult.damageDone,attackResult.hpDrain>0&&this.simResult.addHitpointsGained(source,ability.hrid,attackResult.hpDrain),!isEchoHit&&attackResult.didHit&&abilityEffect.buffs)for(let buff of abilityEffect.buffs){let currentBuff=structuredClone(buff);currentBuff.casterHrid=source.hrid,target.addBuff(currentBuff,this.simulationTime);let checkBuffExpirationEvent=new checkBuffExpirationEvent_default(this.simulationTime+buff.duration,target);this.eventQueue.addEvent(checkBuffExpirationEvent)}if(!isEchoHit&&abilityEffect.damageOverTimeRatio>0&&attackResult.damageDone+attackResult.overkillDamageDone>0){let damageOverTimeEvent=new damageOverTimeEvent_default(this.simulationTime+DOT_TICK_INTERVAL,source,target,(attackResult.damageDone+attackResult.overkillDamageDone)*abilityEffect.damageOverTimeRatio,abilityEffect.damageOverTimeDuration/DOT_TICK_INTERVAL,1,abilityEffect.combatStyleHrid);this.eventQueue.addEvent(damageOverTimeEvent)}if(attackResult.didHit&&abilityEffect.stunChance>0&&Math.random()<abilityEffect.stunChance*100/(100+target.combatDetails.combatStats.tenacity)){target.isStunned=!0,target.isCharged=!1,target.stunExpireTime=this.simulationTime+abilityEffect.stunDuration,this.eventQueue.clearMatching(event=>(event.type==autoAttackEvent_default.type||event.type==abilityCastEndEvent_default.type||event.type==stunExpirationEvent_default.type)&&event.source==target);let stunExpirationEvent=new stunExpirationEvent_default(target.stunExpireTime,target);this.eventQueue.addEvent(stunExpirationEvent)}if(attackResult.didHit&&abilityEffect.blindChance>0&&Math.random()<abilityEffect.blindChance*100/(100+target.combatDetails.combatStats.tenacity)){target.isBlinded=!0,target.blindExpireTime=this.simulationTime+abilityEffect.blindDuration,this.eventQueue.clearMatching(event=>event.type==blindExpirationEvent_default.type&&event.source==target),this.eventQueue.clearMatching(event=>event.type==autoAttackEvent_default.type&&event.source==target)&&this.addNextAttackEvent(target);let blindExpirationEvent=new blindExpirationEvent_default(target.blindExpireTime,target);this.eventQueue.addEvent(blindExpirationEvent)}if(attackResult.didHit&&abilityEffect.silenceChance>0&&Math.random()<abilityEffect.silenceChance*100/(100+target.combatDetails.combatStats.tenacity)){target.isSilenced=!0,target.isCharged=!1,target.silenceExpireTime=this.simulationTime+abilityEffect.silenceDuration,this.eventQueue.clearMatching(event=>event.type==silenceExpirationEvent_default.type&&event.source==target),this.eventQueue.clearMatching(event=>event.type==abilityCastEndEvent_default.type&&event.source==target)&&this.addNextAttackEvent(target);let silenceExpirationEvent=new silenceExpirationEvent_default(target.silenceExpireTime,target);this.eventQueue.addEvent(silenceExpirationEvent)}if(!isEchoHit&&attackResult.didHit&&source.combatDetails.combatStats.curse>0){let currentCurseEvent=this.eventQueue.getMatching(event=>event.type==curseExpirationEvent_default.type&&event.source==target),currentCurseAmount=0;currentCurseEvent&&(currentCurseAmount=currentCurseEvent.curseAmount),this.eventQueue.clearMatching(event=>event.type==curseExpirationEvent_default.type&&event.source==target);let curseExpirationEvent=new curseExpirationEvent_default(this.simulationTime+15e9,currentCurseAmount,target),curseBuff={uniqueHrid:"/buff_uniques/curse",typeHrid:"/buff_types/damage_taken",ratioBoost:0,ratioBoostLevelBonus:0,flatBoost:source.combatDetails.combatStats.curse*curseExpirationEvent.curseAmount,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:15e9,casterHrid:source.hrid};target.addBuff(curseBuff,this.simulationTime),this.eventQueue.addEvent(curseExpirationEvent)}if(!isEchoHit&&source.combatDetails.combatStats.fury>0){let currentFuryEvent=this.eventQueue.getMatching(event=>event.type==furyExpirationEvent_default.type&&event.source==source);this.eventQueue.clearMatching(event=>event.type==furyExpirationEvent_default.type&&event.source==source);let furyExpireTime=15e9,maxFuryStack=5,furyAmount=0;currentFuryEvent&&(furyAmount=currentFuryEvent.furyAmount),attackResult.didHit?furyAmount=Math.min(furyAmount+1,maxFuryStack):furyAmount=furyAmount/2;let furyAccuracyBuf={uniqueHrid:"/buff_uniques/fury_accuracy",typeHrid:"/buff_types/accuracy",ratioBoost:furyAmount*source.combatDetails.combatStats.fury,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:furyExpireTime},furyDamageBuf={uniqueHrid:"/buff_uniques/fury_damage",typeHrid:"/buff_types/damage",ratioBoost:furyAmount*source.combatDetails.combatStats.fury,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:furyExpireTime};if(furyAmount>0){let furyExpirationEvent=new furyExpirationEvent_default(this.simulationTime+furyExpireTime,furyAmount,source);this.eventQueue.addEvent(furyExpirationEvent),source.addBuffs([furyAccuracyBuf,furyDamageBuf],this.simulationTime)}else source.removeBuffs([furyAccuracyBuf,furyDamageBuf])}if(!isEchoHit&&target.combatDetails.combatStats.weaken>0){source.weakenExpireTime=this.simulationTime+15e9;let currentWeakenEvent=this.eventQueue.getMatching(event=>event.type==weakenExpirationEvent_default.type&&event.source==source),weakenAmount=0;currentWeakenEvent&&(weakenAmount=currentWeakenEvent.weakenAmount),this.eventQueue.clearMatching(event=>event.type==weakenExpirationEvent_default.type&&event.source==source);let weakenExpirationEvent=new weakenExpirationEvent_default(this.simulationTime+15e9,weakenAmount,source),weakenBuff={uniqueHrid:"/buff_uniques/weaken",typeHrid:"/buff_types/damage",ratioBoost:-1*target.combatDetails.combatStats.weaken*weakenExpirationEvent.weakenAmount,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:15e9,casterHrid:target.hrid};source.addBuff(weakenBuff,this.simulationTime),this.eventQueue.addEvent(weakenExpirationEvent)}!isEchoHit&&target.combatDetails.combatStats.fortify>0&&this.processFortifyEffect(target);let provokeExposeBuffBoost=target.getBuffBoost("/buff_types/expose");if(!isEchoHit&&provokeExposeBuffBoost.ratioBoost>0){let provokeExposeRatio=Math.min(.5,target.combatDetails.totalOverallResistance*provokeExposeBuffBoost.ratioBoost/100);provokeExposeRatio>0&&this.processProvokeExposeEffect(source,provokeExposeRatio)}if(this.simResult.addAttack(source,target,ability.hrid,attackResult.didHit?attackResult.damageDone:"miss"),attackResult.overkillDamageDone>0&&this.simResult.addAttack(source,target,"overkill",attackResult.overkillDamageDone),attackResult.thornDamageDone>0&&this.simResult.addAttack(target,source,attackResult.thornType,attackResult.thornDamageDone),this.zone?.isDungeon&&attackResult.thornDamageDone>0&&source.isPlayer){let log=this.buildCombatLog(target,attackResult.thornType,source,attackResult.thornDamageDone);this.addToWipeLogs(log)}if(target.combatDetails.combatStats.retaliation>0&&this.simResult.addAttack(target,source,"retaliation",attackResult.retaliationDamageDone>0?attackResult.retaliationDamageDone:"miss"),this.zone?.isDungeon&&attackResult.retaliationDamageDone>0&&source.isPlayer){let log=this.buildCombatLog(target,"retaliation",source,attackResult.retaliationDamageDone);this.addToWipeLogs(log)}if(target.combatDetails.currentHitpoints==0&&(this.eventQueue.clearEventsForUnit(target),this.simResult.addDeath(target),target.isPlayer||this.simResult.updateTimeSpentAlive(target.hrid,!1,this.simulationTime)),attackResult.didHit&&abilityEffect.pierceChance>Math.random())continue}if(parryTarget||abilityEffect.targetType=="enemy")break}}processFortifyEffect(source){let fortifyExpireTime=5*ONE_SECOND,currentFortifyEvent=this.eventQueue.getMatching(event=>event.type==fortifyExpirationEvent_default.type&&event.source==source),fortifyAmount=0;currentFortifyEvent&&(fortifyAmount=currentFortifyEvent.fortifyAmount),this.eventQueue.clearMatching(event=>event.type==fortifyExpirationEvent_default.type&&event.source==source);let fortifyExpirationEvent=new fortifyExpirationEvent_default(this.simulationTime+fortifyExpireTime,fortifyAmount,source),fortifyBuffTypes=["/buff_types/armor","/buff_types/fire_resistance","/buff_types/nature_resistance","/buff_types/water_resistance"];source.addBuffs(fortifyBuffTypes.map(typeHrid=>({uniqueHrid:"/buff_uniques/fortify"+typeHrid.replace("/buff_types/","_"),typeHrid,ratioBoost:source.combatDetails.combatStats.fortify*fortifyExpirationEvent.fortifyAmount,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:fortifyExpireTime})),this.simulationTime),this.eventQueue.addEvent(fortifyExpirationEvent)}processProvokeExposeEffect(source,provokeExposeRatioBoost){let provokeExposeExpireTime=6*ONE_SECOND;this.eventQueue.clearMatching(event=>event.type==provokeExposeExpirationEvent_default.type&&event.source==source);let provokeExposeExpirationEvent=new provokeExposeExpirationEvent_default(this.simulationTime+provokeExposeExpireTime,source),provokeExposeBuffTypes=["/buff_types/armor","/buff_types/fire_resistance","/buff_types/nature_resistance","/buff_types/water_resistance"];source.addBuffs(provokeExposeBuffTypes.map(typeHrid=>({uniqueHrid:"/buff_uniques/provoke_expose"+typeHrid.replace("/buff_types/","_"),typeHrid,ratioBoost:-1*provokeExposeRatioBoost,ratioBoostLevelBonus:0,flatBoost:0,flatBoostLevelBonus:0,startTime:"0001-01-01T00:00:00Z",duration:provokeExposeExpireTime})),this.simulationTime),this.eventQueue.addEvent(provokeExposeExpirationEvent)}processAbilityHealEffect(source,ability,abilityEffect){if(abilityEffect.targetType=="allAllies"){let targets=source.isPlayer?this.players:this.enemies;for(let target of targets.filter(unit=>unit&&unit.combatDetails.currentHitpoints>0)){let amountHealed2=combatUtilities_default.processHeal(source,abilityEffect,target);this.simResult.addHitpointsGained(target,ability.hrid,amountHealed2)}return}if(abilityEffect.targetType=="lowestHpAlly"){let targets=source.isPlayer?this.players:this.enemies,healTarget;for(let target of targets.filter(unit=>unit&&unit.combatDetails.currentHitpoints>0)){if(!healTarget){healTarget=target;continue}let targetHpPercent=target.combatDetails.currentHitpoints/target.combatDetails.maxHitpoints,healTargetHpPercent=healTarget.combatDetails.currentHitpoints/healTarget.combatDetails.maxHitpoints;targetHpPercent<healTargetHpPercent&&(healTarget=target)}if(healTarget){let amountHealed2=combatUtilities_default.processHeal(source,abilityEffect,healTarget);this.simResult.addHitpointsGained(healTarget,ability.hrid,amountHealed2)}return}if(abilityEffect.targetType!="self")throw new Error("Unsupported target type for heal ability effect: "+ability.hrid);let amountHealed=combatUtilities_default.processHeal(source,abilityEffect,source);this.simResult.addHitpointsGained(source,ability.hrid,amountHealed)}processAbilityReviveEffect(source,ability,abilityEffect){if(abilityEffect.targetType!="deadAlly")throw new Error("Unsupported target type for revive ability effect: "+ability.hrid);let reviveTarget=(source.isPlayer?this.players:this.enemies).find(unit=>unit&&unit.combatDetails.currentHitpoints<=0);if(reviveTarget){this.eventQueue.clearMatching(event=>event.type==playerRespawnEvent_default.type&&event.hrid==reviveTarget.hrid),reviveTarget.removeExpiredBuffs(this.simulationTime);let amountHealed=combatUtilities_default.processRevive(source,abilityEffect,reviveTarget);this.simResult.addHitpointsGained(reviveTarget,ability.hrid,amountHealed),this.addNextAttackEvent(reviveTarget),source.isPlayer||this.simResult.updateTimeSpentAlive(reviveTarget.hrid,!0,this.simulationTime)}}processAbilityPromoteEffect(source,ability,abilityEffect){let promotionHrids=["/monsters/enchanted_rook","/monsters/enchanted_knight","/monsters/enchanted_bishop"],randomPromotionIndex=Math.floor(Math.random()*promotionHrids.length),promotedMonster=new monster_default(promotionHrids[randomPromotionIndex],source.difficultyTier,source.roomLevel),hitpointsRatio=source.combatDetails.currentHitpoints/source.combatDetails.maxHitpoints,manapointsRatio=source.combatDetails.maxManapoints>0?source.combatDetails.currentManapoints/source.combatDetails.maxManapoints:0;promotedMonster.reset(this.simulationTime),promotedMonster.combatDetails.currentHitpoints=Math.max(1,Math.floor(promotedMonster.combatDetails.maxHitpoints*hitpointsRatio)),promotedMonster.combatDetails.currentManapoints=Math.floor(promotedMonster.combatDetails.maxManapoints*manapointsRatio);let promotedIndex=this.enemies?this.enemies.indexOf(source):-1;return promotedIndex>=0&&(this.enemies[promotedIndex]=promotedMonster),source.isPlayer||(this.simResult.updateTimeSpentAlive(source.hrid,!1,this.simulationTime),this.simResult.updateTimeSpentAlive(promotedMonster.hrid,!0,this.simulationTime)),promotedMonster}processAbilitySpendHpEffect(source,ability,abilityEffect){if(abilityEffect.targetType!="self")throw new Error("Unsupported target type for spend hp ability effect: "+ability.hrid);let hpSpent=combatUtilities_default.processSpendHp(source,abilityEffect);this.simResult.addHitpointsSpent(source,ability.hrid,hpSpent)}},combatSimulator_default=CombatSimulator;var import_itemDetailMap=__toESM(require_itemDetailMap());var Consumable=class _Consumable{constructor(hrid,triggers=null){this.hrid=hrid;let gameConsumable=import_itemDetailMap.default[this.hrid];if(!gameConsumable)throw new Error("No consumable found for hrid: "+this.hrid);if(this.cooldownDuration=gameConsumable.consumableDetail.cooldownDuration,this.hitpointRestore=gameConsumable.consumableDetail.hitpointRestore,this.manapointRestore=gameConsumable.consumableDetail.manapointRestore,this.recoveryDuration=gameConsumable.consumableDetail.recoveryDuration,this.catagoryHrid=gameConsumable.categoryHrid,this.buffs=[],gameConsumable.consumableDetail.buffs)for(let consumableBuff of gameConsumable.consumableDetail.buffs){let buff=new buff_default(consumableBuff);this.buffs.push(buff)}if(triggers)this.triggers=triggers;else{this.triggers=[];for(let defaultTrigger of gameConsumable.consumableDetail.defaultCombatTriggers){let trigger=new trigger_default(defaultTrigger.dependencyHrid,defaultTrigger.conditionHrid,defaultTrigger.comparatorHrid,defaultTrigger.value);this.triggers.push(trigger)}}this.lastUsed=Number.MIN_SAFE_INTEGER}static createFromDTO(dto){let triggers=dto.triggers.map(trigger=>trigger_default.createFromDTO(trigger));return new _Consumable(dto.hrid,triggers)}shouldTrigger(currentTime,source,target,friendlies,enemies){if(source.isStunned)return!1;let consumableHaste;this.catagoryHrid.includes("food")?consumableHaste=source.combatDetails.combatStats.foodHaste:consumableHaste=source.combatDetails.combatStats.drinkConcentration;let cooldownDuration=this.cooldownDuration;if(consumableHaste>0&&(cooldownDuration=cooldownDuration/(1+consumableHaste)),this.lastUsed+cooldownDuration>currentTime)return!1;if(this.triggers.length==0)return!0;let shouldTrigger=!0;for(let trigger of this.triggers)trigger.isActive(source,target,friendlies,enemies,currentTime)||(shouldTrigger=!1);return shouldTrigger}},consumable_default=Consumable;var import_itemDetailMap2=__toESM(require_itemDetailMap()),import_enhancementLevelTotalBonusMultiplierTable=__toESM(require_enhancementLevelTotalBonusMultiplierTable()),Equipment=class _Equipment{constructor(hrid,enhancementLevel){this.hrid=hrid;let gameItem=import_itemDetailMap2.default[this.hrid];if(!gameItem)throw new Error("No equipment found for hrid: "+this.hrid);this.gameItem=gameItem,this.enhancementLevel=enhancementLevel}static createFromDTO(dto){return new _Equipment(dto.hrid,dto.enhancementLevel)}getCombatStat(combatStat){let multiplier=import_enhancementLevelTotalBonusMultiplierTable.default[this.enhancementLevel];if(this.gameItem.equipmentDetail.combatStats[combatStat]){let enhancementBonus=this.gameItem.equipmentDetail.combatEnhancementBonuses[combatStat]||0;return this.gameItem.equipmentDetail.combatStats[combatStat]+multiplier*enhancementBonus}return 0}getCombatStyle(){return this.gameItem.equipmentDetail.combatStats.combatStyleHrids[0]}getDamageType(){return this.gameItem.equipmentDetail.combatStats.damageType}getPrimaryTraining(){return this.gameItem.equipmentDetail.combatStats.primaryTraining}getFocusTraining(){return this.gameItem.equipmentDetail.combatStats.focusTraining}},equipment_default=Equipment;var import_houseRoomDetailMap=__toESM(require_houseRoomDetailMap()),HouseRoom=class{constructor(hrid,level){this.hrid=hrid,this.level=level;let gameHouseRoom=import_houseRoomDetailMap.default[this.hrid];if(!gameHouseRoom)throw new Error("No house room found for hrid: "+this.hrid);if(this.buffs=[],gameHouseRoom.actionBuffs)for(let actionBuff of gameHouseRoom.actionBuffs){let buff=new buff_default(actionBuff,level);this.buffs.push(buff)}if(gameHouseRoom.globalBuffs)for(let globalBuff of gameHouseRoom.globalBuffs){let buff=new buff_default(globalBuff,level);this.buffs.push(buff)}}},houseRoom_default=HouseRoom;var import_labyrinthUpgradeDetailMap=__toESM(require_labyrinthUpgradeDetailMap()),LabyrinthUpgrade=class{constructor(hrid,level){this.hrid=hrid,this.level=level;let gameLabyrinthUpgrade=import_labyrinthUpgradeDetailMap.default[this.hrid];if(!gameLabyrinthUpgrade)throw new Error("No labyrinth upgrade found for hrid: "+this.hrid);this.buffs=[new buff_default(gameLabyrinthUpgrade,level)]}},labyrinthUpgrade_default=LabyrinthUpgrade;var import_guildBuffDetailMap=__toESM(require_guildBuffDetailMap()),GuildBuff=class{constructor(hrid,level){this.hrid=hrid,this.level=level;let gameGuildBuff=import_guildBuffDetailMap.default[this.hrid];if(!gameGuildBuff)throw new Error("No guild buff found for hrid: "+this.hrid);this.buffs=[];for(let buffDetail of gameGuildBuff.buffs)this.buffs.push(new buff_default(buffDetail,level))}},guildBuff_default=GuildBuff;var import_achievementTierDetailMap=__toESM(require_achievementTierDetailMap()),import_achievementDetailMap=__toESM(require_achievementDetailMap()),Achievement=class{constructor(achievements){this.achievements=achievements,this.buffs=[];for(let tier of Object.values(import_achievementTierDetailMap.default)){let isGetAll=!0,detailMap=Object.values(import_achievementDetailMap.default).filter(detail=>detail.tierHrid==tier.hrid);for(let achievement of Object.values(detailMap))if(!this.achievements[achievement.hrid]||this.achievements[achievement.hrid]==!1){isGetAll=!1;break}if(isGetAll){let buff=new buff_default(tier.buff);this.buffs.push(buff)}}}},achievement_default=Achievement;var import_talismanModifierDetailMap=__toESM(require_talismanModifierDetailMap()),SPECIAL_MODIFIER_GROUP_HRID="/talisman_modifier_groups/special",Talisman=class _Talisman{constructor(talismanTypeHrid,modifiers,slotIndex){this.talismanTypeHrid=talismanTypeHrid,this.modifiers=modifiers??[],this.slotIndex=slotIndex}static createFromDTO(dto){return new _Talisman(dto.talismanTypeHrid,(dto.modifiers??[]).map(modifier=>({hrid:modifier.hrid,grade:modifier.grade})),dto.slotIndex)}static isSpecialModifier(modifier){return import_talismanModifierDetailMap.default[modifier.hrid]?.groupHrid==SPECIAL_MODIFIER_GROUP_HRID}static getActiveModifierPositions(modifierLists){let activePositions=new Set,bestSpecialPositions=new Map;return modifierLists.forEach((modifiers,listIndex)=>{let seenHrids=new Set;(modifiers??[]).forEach((modifier,modifierIndex)=>{if(seenHrids.has(modifier.hrid))return;seenHrids.add(modifier.hrid);let positionKey=listIndex+":"+modifierIndex;if(!_Talisman.isSpecialModifier(modifier)){activePositions.add(positionKey);return}let grade=modifier.grade??1,bestSpecial=bestSpecialPositions.get(modifier.hrid);(!bestSpecial||grade>bestSpecial.grade)&&bestSpecialPositions.set(modifier.hrid,{positionKey,grade})})}),bestSpecialPositions.forEach(bestSpecial=>activePositions.add(bestSpecial.positionKey)),activePositions}getModifierValue(modifier,talismanPower){let detail=import_talismanModifierDetailMap.default[modifier.hrid];if(!detail)return 0;let grade=Math.min(Math.max(modifier.grade??1,1),detail.gradeValues.length);return detail.gradeValues[grade-1]*(1+(talismanPower??0))}getCombatStats(talismanPower,isModifierActive){let stats2={};return this.modifiers.forEach((modifier,modifierIndex)=>{if(isModifierActive&&!isModifierActive(modifier,modifierIndex))return;let detail=import_talismanModifierDetailMap.default[modifier.hrid];if(!detail||detail.talismanTypeHrid!=this.talismanTypeHrid||detail.targetHrid!="/talisman_modifier_targets/combat_stat")return;let value=this.getModifierValue(modifier,talismanPower);detail.keys.forEach(key=>{let stat=key.charAt(0).toLowerCase()+key.slice(1);stats2[stat]=(stats2[stat]??0)+value})}),stats2}},talisman_default=Talisman;var Player=class _Player extends combatUnit_default{slottedTalismans=[];equipment={"/equipment_types/head":null,"/equipment_types/body":null,"/equipment_types/legs":null,"/equipment_types/feet":null,"/equipment_types/hands":null,"/equipment_types/main_hand":null,"/equipment_types/two_hand":null,"/equipment_types/off_hand":null,"/equipment_types/pouch":null,"/equipment_types/back":null};constructor(){super(),this.isPlayer=!0,this.hrid="player"}static createFromDTO(dto){let player=new _Player;player.staminaLevel=dto.staminaLevel,player.intelligenceLevel=dto.intelligenceLevel,player.attackLevel=dto.attackLevel,player.meleeLevel=dto.meleeLevel,player.defenseLevel=dto.defenseLevel,player.rangedLevel=dto.rangedLevel,player.magicLevel=dto.magicLevel,player.hrid=dto.hrid;for(let[key,value]of Object.entries(dto.equipment))player.equipment[key]=value?equipment_default.createFromDTO(value):null;return player.slottedTalismans=(dto.slottedTalismans??[]).map(talisman=>talisman_default.createFromDTO(talisman)),player.food=dto.food.map(food=>food?consumable_default.createFromDTO(food):null),player.drinks=dto.drinks.map(drink=>drink?consumable_default.createFromDTO(drink):null),player.abilities=dto.abilities.map(ability=>ability?ability_default.createFromDTO(ability):null),Object.entries(dto.houseRooms).forEach(houseRoom=>{houseRoom[1]>0&&player.houseRooms.push(new houseRoom_default(houseRoom[0],houseRoom[1]))}),Object.entries(dto.labyrinthUpgrades??{}).forEach(labyrinthUpgrade=>{labyrinthUpgrade[1]>0&&player.labyrinthUpgrades.push(new labyrinthUpgrade_default(labyrinthUpgrade[0],labyrinthUpgrade[1]))}),Object.entries(dto.guildBuffs??{}).forEach(guildBuff=>{guildBuff[1]>0&&player.guildBuffs.push(new guildBuff_default(guildBuff[0],guildBuff[1]))}),player.achievements=new achievement_default(dto.achievements),player.debuffOnLevelGap=dto.debuffOnLevelGap,player}updateCombatDetails(){if(this.gearStats){Object.assign(this.combatDetails.combatStats,this.gearStats),super.updateCombatDetails();return}this.equipment["/equipment_types/main_hand"]?(this.combatDetails.combatStats.combatStyleHrid=this.equipment["/equipment_types/main_hand"].getCombatStyle(),this.combatDetails.combatStats.damageType=this.equipment["/equipment_types/main_hand"].getDamageType(),this.combatDetails.combatStats.attackInterval=this.equipment["/equipment_types/main_hand"].getCombatStat("attackInterval"),this.combatDetails.combatStats.primaryTraining=this.equipment["/equipment_types/main_hand"].getPrimaryTraining()):this.equipment["/equipment_types/two_hand"]?(this.combatDetails.combatStats.combatStyleHrid=this.equipment["/equipment_types/two_hand"].getCombatStyle(),this.combatDetails.combatStats.damageType=this.equipment["/equipment_types/two_hand"].getDamageType(),this.combatDetails.combatStats.attackInterval=this.equipment["/equipment_types/two_hand"].getCombatStat("attackInterval"),this.combatDetails.combatStats.primaryTraining=this.equipment["/equipment_types/two_hand"].getPrimaryTraining()):(this.combatDetails.combatStats.combatStyleHrid="/combat_styles/smash",this.combatDetails.combatStats.damageType="/damage_types/physical",this.combatDetails.combatStats.attackInterval=3e9,this.combatDetails.combatStats.primaryTraining="/skills/melee"),this.equipment["/equipment_types/charm"]?this.combatDetails.combatStats.focusTraining=this.equipment["/equipment_types/charm"].getFocusTraining():this.combatDetails.combatStats.focusTraining="",this.equipment["/equipment_types/belt"]?(this.combatDetails.combatStats.talismanSlots=this.equipment["/equipment_types/belt"].getCombatStat("talismanSlots"),this.combatDetails.combatStats.talismanPower=this.equipment["/equipment_types/belt"].getCombatStat("talismanPower")):(this.combatDetails.combatStats.talismanSlots=0,this.combatDetails.combatStats.talismanPower=0);let activeTalismans=this.slottedTalismans.filter(talisman=>talisman.slotIndex<=this.combatDetails.combatStats.talismanSlots),activeModifierPositions=talisman_default.getActiveModifierPositions(activeTalismans.map(talisman=>talisman.modifiers)),talismanCombatStats={};activeTalismans.forEach((talisman,talismanIndex)=>{let stats2=talisman.getCombatStats(this.combatDetails.combatStats.talismanPower,(modifier,modifierIndex)=>activeModifierPositions.has(talismanIndex+":"+modifierIndex));Object.entries(stats2).forEach(([key,value])=>{talismanCombatStats[key]=(talismanCombatStats[key]??0)+value})}),["stabAccuracy","slashAccuracy","smashAccuracy","rangedAccuracy","magicAccuracy","stabDamage","slashDamage","smashDamage","rangedDamage","magicDamage","defensiveDamage","taskDamage","physicalAmplify","waterAmplify","natureAmplify","fireAmplify","healingAmplify","stabEvasion","slashEvasion","smashEvasion","rangedEvasion","magicEvasion","armor","waterResistance","natureResistance","fireResistance","overallResistance","maxHitpoints","maxManapoints","lifeSteal","hpRegenPer10","mpRegenPer10","physicalThorns","elementalThorns","combatDropRate","combatRareFind","combatDropQuantity","combatExperience","criticalRate","criticalDamage","armorPenetration","waterPenetration","naturePenetration","firePenetration","abilityHaste","tenacity","manaLeech","castSpeed","threat","parry","mayhem","pierce","curse","fury","weaken","ripple","bloom","blaze","finisher","smite","shatter","overkill","echo","fortify","consistency","attackSpeed","foodHaste","drinkConcentration","autoAttackDamage","abilityDamage","staminaExperience","intelligenceExperience","attackExperience","defenseExperience","meleeExperience","rangedExperience","magicExperience","retaliation","damageTaken"].forEach(stat=>{this.combatDetails.combatStats[stat]=Object.values(this.equipment).filter(equipment=>equipment!=null).map(equipment=>equipment.getCombatStat(stat)).reduce((prev,cur)=>prev+cur,0)+(talismanCombatStats[stat]??0)}),this.equipment["/equipment_types/pouch"]?(this.combatDetails.combatStats.foodSlots=1+this.equipment["/equipment_types/pouch"].getCombatStat("foodSlots"),this.combatDetails.combatStats.drinkSlots=1+this.equipment["/equipment_types/pouch"].getCombatStat("drinkSlots")):(this.combatDetails.combatStats.foodSlots=1,this.combatDetails.combatStats.drinkSlots=1),this.gearStats={...this.combatDetails.combatStats},super.updateCombatDetails()}},player_default=Player;var import_actionDetailMap=__toESM(require_actionDetailMap());var Zone=class{constructor(hrid,difficultyTier){this.hrid=hrid,this.difficultyTier=difficultyTier;let gameZone=import_actionDetailMap.default[this.hrid];this.monsterSpawnInfo=gameZone.combatZoneInfo.fightInfo,this.dungeonSpawnInfo=gameZone.combatZoneInfo.dungeonInfo,this.encountersKilled=1,this.monsterSpawnInfo.battlesPerBoss=10,this.buffs=gameZone.buffs,this.isDungeon=gameZone.combatZoneInfo.isDungeon,this.dungeonsCompleted=0,this.dungeonsFailed=0,this.finalWave=!1}getRandomEncounter(){if(this.monsterSpawnInfo.bossSpawns&&this.encountersKilled==this.monsterSpawnInfo.battlesPerBoss)return this.encountersKilled=1,this.monsterSpawnInfo.bossSpawns.map(monster=>new monster_default(monster.combatMonsterHrid,monster.difficultyTier+this.difficultyTier));let totalWeight=this.monsterSpawnInfo.randomSpawnInfo.spawns.reduce((prev,cur)=>prev+cur.rate,0),encounterHrids=[],totalStrength=0;outer:for(let i=0;i<this.monsterSpawnInfo.randomSpawnInfo.maxSpawnCount;i++){let randomWeight=totalWeight*Math.random(),cumulativeWeight=0;for(let spawn of this.monsterSpawnInfo.randomSpawnInfo.spawns)if(cumulativeWeight+=spawn.rate,randomWeight<=cumulativeWeight){if(totalStrength+=spawn.strength,totalStrength<=this.monsterSpawnInfo.randomSpawnInfo.maxTotalStrength)encounterHrids.push({hrid:spawn.combatMonsterHrid,difficultyTier:spawn.difficultyTier});else break outer;break}}return this.encountersKilled++,encounterHrids.map(hrid=>new monster_default(hrid.hrid,hrid.difficultyTier+this.difficultyTier))}failWave(){this.dungeonsFailed++,this.encountersKilled=1}getNextWave(){if(this.encountersKilled>this.dungeonSpawnInfo.maxWaves&&(this.dungeonsCompleted++,this.encountersKilled=1),this.dungeonSpawnInfo.fixedSpawnsMap.hasOwnProperty(this.encountersKilled.toString())){let currentMonsters=this.dungeonSpawnInfo.fixedSpawnsMap[this.encountersKilled.toString()];return this.encountersKilled++,currentMonsters.map(monster=>new monster_default(monster.combatMonsterHrid,monster.difficultyTier+this.difficultyTier))}else{let monsterSpawns={},waveKeys=Object.keys(this.dungeonSpawnInfo.randomSpawnInfoMap).map(Number).sort((a,b)=>a-b);if(this.encountersKilled>waveKeys[waveKeys.length-1])monsterSpawns=this.dungeonSpawnInfo.randomSpawnInfoMap[waveKeys[waveKeys.length-1]];else for(let i=0;i<waveKeys.length-1;i++)if(this.encountersKilled>=waveKeys[i]&&this.encountersKilled<=waveKeys[i+1]){monsterSpawns=this.dungeonSpawnInfo.randomSpawnInfoMap[waveKeys[i]];break}let totalWeight=monsterSpawns.spawns.reduce((prev,cur)=>prev+cur.rate,0),encounterHrids=[],totalStrength=0;outer:for(let i=0;i<monsterSpawns.maxSpawnCount;i++){let randomWeight=totalWeight*Math.random(),cumulativeWeight=0;for(let spawn of monsterSpawns.spawns)if(cumulativeWeight+=spawn.rate,randomWeight<=cumulativeWeight){if(totalStrength+=spawn.strength,totalStrength<=monsterSpawns.maxTotalStrength)encounterHrids.push({hrid:spawn.combatMonsterHrid,difficultyTier:spawn.difficultyTier});else break outer;break}}return this.encountersKilled++,encounterHrids.map(hrid=>new monster_default(hrid.hrid,hrid.difficultyTier+this.difficultyTier))}}},zone_default=Zone;var import_labyrinthCrateDetailMap=__toESM(require_labyrinthCrateDetailMap()),Labyrinth=class{constructor(monsterHrid,roomLevel,crates=[]){if(this.monsterHrid=monsterHrid,this.roomLevel=roomLevel,this.buffs=[],crates)for(let crate of crates)this.buffs=this.buffs.concat(import_labyrinthCrateDetailMap.default[crate]);this.attemptCount=0}getMonster(){return this.attemptCount++,[new monster_default(this.monsterHrid,0,this.roomLevel)]}updateEnconterStartTime(enconterStartTime){this.enconterStartTime=enconterStartTime}checkTimeout(currentTime){return currentTime-this.enconterStartTime>120*1e9}},labyrinth_default=Labyrinth;var import_itemDetailMap3=__toESM(require_itemDetailMap()),import_abilityDetailMap2=__toESM(require_abilityDetailMap()),NS_PER_HOUR=36e11;function buildPlayer(dto,buffs,lab){let supplies=list=>(lab?[]:list).map(c=>c&&{hrid:c.hrid,triggers:c.triggers||import_itemDetailMap3.default[c.hrid].consumableDetail.defaultCombatTriggers||[]}),player=player_default.createFromDTO({...structuredClone(dto),hrid:"player1",food:supplies(dto.food),drinks:supplies(dto.drinks),abilities:dto.abilities.map(a=>a&&{hrid:a.hrid,level:a.level,triggers:a.triggers||import_abilityDetailMap2.default[a.hrid].defaultCombatTriggers||[]}),houseRooms:{},achievements:{},debuffOnLevelGap:0});return player.zoneBuffs=[],player.extraBuffs=structuredClone(buffs),player}function stats(dto,buffs){let player=buildPlayer(dto,buffs);return player.generatePermanentBuffs(),player.reset(0),player.combatDetails}function*run(job){let zone=new zone_default(job.zone,job.tier),player=buildPlayer(job.player,job.buffs);player.zoneBuffs=zone.buffs||[];let r=yield*new combatSimulator_default([player],zone,null,{}).simulate(job.hours*NS_PER_HOUR),hours=r.simulatedTime/NS_PER_HOUR,xp={},total=0;for(let[skill,v]of Object.entries(r.experienceGained.player1||{}))v>0&&(xp[skill]=v/hours,total+=v/hours);let used={};for(let[hrid,n]of Object.entries(r.consumablesUsed.player1||{}))used[hrid]=n/hours;let oom=r.playerRanOutOfManaTime.player1,oomTime=oom?oom.totalTimeForOutOfMana+(oom.isOutOfMana?r.simulatedTime-oom.startTimeForOutOfMana:0):0;return{zone:job.zone,tier:job.tier,hours,total,xp,used,deaths:(r.deaths.player1||0)/hours,fights:r.encounters/hours,oom:oomTime/r.simulatedTime,kills:Object.fromEntries(Object.entries(r.deaths).filter(([k])=>k!=="player1").map(([k,n])=>[k,n/hours])),loot:{rate:r.dropRateMultiplier.player1||1,rare:r.rareFindMultiplier.player1||1,extra:r.combatDropQuantity.player1||0}}}var betterFirst=(a,b)=>b.total-a.total;function*search({loadouts,zones,buffs}){for(let l=0;l<loadouts.length;l++){let{id,player}=loadouts[l],at=x=>(l+x)/loadouts.length,rows=new Map;function*one(zone,tier,hours,from,to){let g=run({zone,tier,hours,player,buffs}),s=g.next();for(;!s.done;)yield{p:at(from+(to-from)*s.value)},s=g.next();let row={...s.value,loadout:id};return rows.set(zone+tier,row),yield{p:at(to),row},row}for(let z=0;z<zones.length;z++){let from=.5*z/zones.length,step=.5/zones.length/(zones[z].max+1),best=0;for(let tier=0;tier<=zones[z].max;tier++){let r=yield*one(zones[z].hrid,tier,.5,from+tier*step,from+(tier+1)*step);if(best=Math.max(best,r.total),r.deaths>2&&r.total<best*.6||r.total===0)break}}for(let[count,hours,from,to]of[[14,3,.5,.75],[6,12,.75,1]]){let top=[...rows.values()].sort(betterFirst).slice(0,count);for(let i=0;i<top.length;i++)yield*one(top[i].zone,top[i].tier,hours,from+(to-from)*i/top.length,from+(to-from)*(i+1)/top.length)}}}function*room({monster,level,player,buffs,crates,fights,target}){let lab=new labyrinth_default(monster,level,crates||[]),p=buildPlayer(player,buffs,!0);p.zoneBuffs=lab.buffs||[];let sim=new combatSimulator_default([p],null,lab,{}),g=sim.simulate(1e6*NS_PER_HOUR),s=g.next(),won=0,tried=0;for(;!s.done&&(won=sim.simResult.deaths[monster]||0,tried=lab.attemptCount-1,!(tried>=fights));){if(target&&tried>=12){let c=won/tried,slack=1.8*Math.sqrt(Math.max(c*(1-c),.04)/tried);if(c-slack>target||c+slack<target)break}yield won/Math.max(1,tried),s=g.next()}return{chance:Math.min(1,won/Math.max(1,tried)),tried}}function*rooms({jobs,buffs,crates,target,from,to}){for(let j=0;j<jobs.length;j++){let{monster,player,id}=jobs[j],seen={},lo=from,hi=to,total=Math.ceil(Math.log2((to-from)/4))+1,step=0;function*at(level,fights){let g=room({monster,level,player,buffs,crates,fights,target}),s=g.next();for(;!s.done;)yield{p:(j+Math.min(.98,step/total))/jobs.length},s=g.next();return seen[level]=s.value.chance,step++,s.value.chance}for(;hi-lo>4;){let mid=Math.round((lo+hi)/2);(yield*at(mid,60))>=target?lo=mid:hi=mid}yield{p:(j+1)/jobs.length,row:{monster,loadout:id,level:Math.round((lo+hi)/2)-1,floor:lo===from,seen}}}}function*compare({jobs,hours}){for(let j=0;j<jobs.length;j++){let g=run({...jobs[j],hours}),s=g.next();for(;!s.done;)yield{p:(j+s.value)/jobs.length},s=g.next();yield{p:(j+1)/jobs.length,row:{...s.value,id:jobs[j].id}}}}var Arena=class extends labyrinth_default{constructor(monster,level,crates){super(monster,level,crates),Object.assign(this,{n:0,won:0,sum:0,sq:0,foe:null,sim:null})}getMonster(){if(this.foe){let{currentHitpoints:hp,maxHitpoints:max}=this.foe.combatDetails,seconds=Math.max(1,(this.sim.simulationTime-this.enconterStartTime)/1e9),score=hp<=0?1+.25*Math.min(1,Math.max(0,120/seconds-1)):.8*(1-hp/max);this.n++,this.sum+=score,this.sq+=score*score,hp<=0&&this.won++}let list=super.getMonster();return this.foe=list[0],list}};function*fight(job,monster,level,abilities,fights,into){let lab=new Arena(monster,level,job.crates||[]),p=buildPlayer({...job.player,abilities},job.buffs,!0);p.zoneBuffs=lab.buffs||[];let sim=new combatSimulator_default([p],null,lab,{});lab.sim=sim;let g=sim.simulate(1e6*NS_PER_HOUR),s=g.next();for(;!s.done&&lab.n<fights;)yield,s=g.next();into.n+=lab.n,into.won+=lab.won,into.sum+=lab.sum,into.sq+=lab.sq}function*tune({jobs,buffs,crates,target,from,to}){for(let j=0;j<jobs.length;j++){let job={...jobs[j],buffs,crates},{monsters,pool,specials,slots}=job,done=0,tick=x=>(done=Math.max(done,Math.min(.99,x)),{p:(j+done)/jobs.length}),list=set=>[set.special,...set.normal],key=set=>list(set).map(a=>a?a.hrid:"").join(),levels={},memo=new Map;function*reach(set,monster,chance,lo,hi,fights,at){let floor=lo;for(;hi-lo>2;){let mid=Math.round((lo+hi)/2),g=room({monster,level:mid,player:{...job.player,abilities:list(set)},buffs,crates,fights,target:chance}),s=g.next();for(;!s.done;)yield tick(at),s=g.next();s.value.chance>=chance?lo=mid:hi=mid}return lo===floor?floor:Math.round((lo+hi)/2)}let fresh=()=>monsters.map(()=>({n:0,won:0,sum:0,sq:0}));function*test(set,fights,at){let k=key(set);memo.has(k)||memo.set(k,{set,by:fresh()});let e=memo.get(k),each=Math.ceil(fights*(.65+.35*monsters.length)/monsters.length);for(let m=0;m<monsters.length;m++){if(e.by[m].n>=each)continue;let g=fight(job,monsters[m],levels[monsters[m]],list(set),each-e.by[m].n,e.by[m]),s=g.next();for(;!s.done;)yield tick(at),s=g.next()}return e.score=e.by.reduce((t,b)=>t+b.sum/b.n,0)/monsters.length,e.won=e.by.reduce((t,b)=>t+b.won/b.n,0)/monsters.length,e.error=Math.sqrt(e.by.reduce((t,b)=>t+Math.max(b.sq/b.n-(b.sum/b.n)**2,1e-4)/b.n,0))/monsters.length,e}function*race(sets,rounds,a,b){let left=[...new Map(sets.map(s=>[key(s),s])).values()],total=rounds.length;for(let r=0;r<total;r++){let seen=[];for(let i=0;i<left.length;i++)seen.push(yield*test(left[i],rounds[r][0],a+(b-a)*(r+i/left.length)/total));if(seen.sort((x,y)=>y.score-x.score),r===total-1)return seen;left=seen.slice(0,rounds[r+1][1]).map(e=>e.set)}return[]}let now={special:job.player.abilities[0]||null,normal:job.player.abilities.slice(1).filter(Boolean).slice(0,slots)};for(let m=0;m<monsters.length;m++)levels[monsters[m]]=yield*reach(now,monsters[m],.5,from,to,40,.08*(m+1)/monsters.length);let goingUp=function*(set,at){for(let m of monsters)levels[m]=yield*reach(set,m,.5,levels[m],levels[m]+60,40,at);memo=new Map},useful=new Map(now.normal.map(a=>[a.hrid,a])),built={special:now.special||specials[0]||null,normal:[]};for(let i=0;i<slots;i++){let options=pool.filter(a=>!built.normal.some(b=>b.hrid===a.hrid)).map(a=>({special:built.special,normal:[...built.normal,a]}));if(!options.length)break;let seen=yield*race(options,[[6],[18,12],[50,5]],.08+.28*i/slots,.08+.28*(i+1)/slots);for(let e of seen.slice(0,5)){let a=e.set.normal[i];useful.set(a.hrid,a)}built=seen[0].set,seen[0].won>.75&&(yield*goingUp(built,.36))}let best=(yield*race([now,built],[[240]],.36,.4))[0],jumped=!1;for(let round=0;round<5;round++){let a=.4+.1*round,b=a+.1;best.won>.7&&(yield*goingUp(best.set,a),best=yield*test(best.set,240,a));let{special,normal}=best.set,next=[],auras=specials.length>1?yield*race(specials.map(s=>({special:s,normal})),[[50],[250,4],[700,2]],a,a+.02):[];for(let e of auras.slice(0,2))key(e.set)!==key(best.set)&&next.push(e.set);for(let u of useful.values())if(!normal.some(x=>x.hrid===u.hrid)){for(let i=0;i<normal.length;i++)next.push({special,normal:normal.map((x,k)=>k===i?u:x)});normal.length<slots&&next.push({special,normal:[...normal,u]})}for(let i=0;i<normal.length;i++){normal.length>1&&next.push({special,normal:normal.filter((_,k)=>k!==i)});for(let k=i+1;k<normal.length;k++){let x=[...normal];[x[i],x[k]]=[x[k],x[i]],next.push({special,normal:x})}}let top=(yield*race(next,[[8],[30,14],[100,6],[350,3]],a+.02,b))[0];if(top&&(yield*test(top.set,700,b)),best=yield*test(best.set,700,b),top&&top.score-best.score>=Math.hypot(top.error,best.error)){best=top;continue}if(jumped||normal.length<2)break;jumped=!0;let extra=[...useful.values()].filter(u=>!normal.some(x=>x.hrid===u.hrid)),pairs=[];for(let t=0;t<60&&extra.length>1;t++){let[u,v]=[...extra].sort(()=>Math.random()-.5),[i,k]=normal.map((_,n)=>n).sort(()=>Math.random()-.5);pairs.push({special:auras.length&&t%2?auras[Math.min(1,auras.length-1)].set.special:special,normal:normal.map((x,n)=>n===i?u:n===k?v:x)})}if(!pairs.length)break;let two=(yield*race(pairs,[[8],[40,12],[200,4]],b,b))[0];if(yield*test(two.set,700,b),two.score-best.score<Math.hypot(two.error,best.error))break;best=two}let rows=[],same=key(best.set)===key(now);for(let m=0;m<monsters.length;m++){let at=.9+.1*m/monsters.length,lo=Math.max(from,levels[monsters[m]]-70),hi=Math.min(to,levels[monsters[m]]+50),before=yield*reach(now,monsters[m],target,lo,hi,200,at);rows.push({monster:monsters[m],before,after:same?before:yield*reach(best.set,monsters[m],target,lo,hi,200,at),floor:before===from})}yield{p:(j+1)/jobs.length,row:{id:job.id,now:list(now).map(a=>a&&a.hrid),best:list(best.set).map(a=>a&&a.hrid),rows}}}}function*chances({jobs,buffs,crates,fights}){for(let j=0;j<jobs.length;j++){let{key,monster,level,player}=jobs[j],lab=new Arena(monster,level,crates||[]),p=buildPlayer(player,buffs,!0);p.zoneBuffs=lab.buffs||[];let sim=new combatSimulator_default([p],null,lab,{});lab.sim=sim;let g=sim.simulate(1e6*NS_PER_HOUR),s=g.next();for(;!s.done&&lab.n<fights&&!(lab.n>=60&&(lab.won===0||lab.won===lab.n));)yield{p:j/jobs.length},s=g.next();yield{p:(j+1)/jobs.length,row:{key,chance:lab.won/Math.max(1,lab.n)}}}}
/* Added for the Companion: which single piece of gear raises the clearable room level most.
   items = [{ hrid, type, own, levels: [[enhancement, cost], ...] }], cheapest level first. */
function* gear({ jobs, buffs, crates, target, from, to, table }) {
  const err = (b) => Math.sqrt(Math.max(b.sq / b.n - (b.sum / b.n) ** 2, 1e-4) / b.n);
  for (let j = 0; j < jobs.length; j++) {
    const { id, player, monsters, items } = jobs[j];
    const M = monsters.length;
    let done = 0;
    const tick = (x) => { done = Math.max(done, Math.min(0.99, x)); return { p: (j + done) / jobs.length }; };
    // Fewer fights per monster when a loadout is used for many of them.
    const each = (n) => Math.max(8, Math.ceil(n * (0.65 + 0.35 * M) / M));
    const wearing = (it, enh) => ({ ...player, equipment: { ...player.equipment, [it.type]: { hrid: it.hrid, enhancementLevel: enh } } });
    function* test(who, monster, level, n, at) {
      const into = { n: 0, won: 0, sum: 0, sq: 0 };
      const g = fight({ player: who, buffs, crates }, monster, Math.max(1, Math.round(level)), who.abilities, n, into);
      let s = g.next();
      while (!s.done) { yield tick(at); s = g.next(); }
      return { score: into.sum / into.n, err: err(into) };
    }
    // Where the loadout stands now, and how much the result of a fight changes per room level.
    const refs = [];
    for (let m = 0; m < M; m++) {
      let lo = from;
      let hi = to;
      while (hi - lo > 1) {
        const mid = Math.round((lo + hi) / 2);
        const g = room({ monster: monsters[m], level: mid, player, buffs, crates, fights: 300, target });
        let s = g.next();
        while (!s.done) { yield tick(0.12 * m / M); s = g.next(); }
        if (s.value.chance >= target) lo = mid; else hi = mid;
      }
      const d = Math.max(4, Math.round(lo * 0.06));
      const at = 0.12 * (m + 0.6) / M;
      const mid = yield* test(player, monsters[m], lo, 800, at);
      const under = yield* test(player, monsters[m], Math.max(1, lo - d), 400, at);
      const over = yield* test(player, monsters[m], lo + d, 400, at);
      refs.push({ level: lo, floor: lo === from, score: mid.score, err: mid.err, slope: Math.max(0.004, (under.score - over.score) / (lo + d - Math.max(1, lo - d))) });
    }
    /* Room levels gained with one piece. A better piece moves the level where the fight is just as hard as it
       was, so the test moves along with it. times = 1 is a rough first look. */
    function* gain(it, enh, n, times, at) {
      const who = wearing(it, enh);
      const by = [];
      let e2 = 0;
      for (let m = 0; m < M; m++) {
        const ref = refs[m];
        let g = 0;
        let t;
        for (let i = 0; i < times; i++) {
          t = yield* test(who, monsters[m], ref.level + g, n, at);
          const step = Math.max(-30, Math.min(30, (t.score - ref.score) / ref.slope));
          g = Math.max(1 - ref.level, Math.round(ref.level + g) - ref.level + step);
          if (Math.abs(step) < 4) break;
        }
        by.push(g);
        e2 += (t.err ** 2 + ref.err ** 2) / ref.slope ** 2;
      }
      return { enh, avg: by.reduce((a, b) => a + b, 0) / M, err: Math.sqrt(e2) / M, by };
    }
    const between = (pts, enh) => {
      const x = table[enh];
      let a = pts[0];
      let b = pts[pts.length - 1];
      for (const p of pts) { if (p.enh <= enh && p.enh >= a.enh) a = p; if (p.enh >= enh && p.enh <= b.enh) b = p; }
      const f = a.enh === b.enh ? 0 : (x - table[a.enh]) / (table[b.enh] - table[a.enh]);
      return a.avg + (b.avg - a.avg) * f;
    };
    const ends = (it) => [...new Set([it.levels[0][0], it.levels[it.levels.length - 1][0]])];
    const costAt = (it, enh) => Math.max(1, it.levels.find((l) => l[0] === enh)[1]);

    // 1. A quick look at every piece, at its cheapest and its best level.
    let seen = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const at = 0.12 + 0.3 * i / items.length;
      const top = yield* gain(it, it.levels[it.levels.length - 1][0], each(24), 1, at);
      if (top.avg + 2 * top.err < 1) continue;
      const low = it.levels.length > 1 ? yield* gain(it, it.levels[0][0], each(24), 1, at) : top;
      const value = Math.min(...[low, top].map((p) => costAt(it, p.enh) / Math.max(0.5, p.avg + p.err)));
      seen.push({ it, top: top.avg, value });
    }
    // 2. The promising ones per slot, properly.
    const slots = {};
    for (const s of seen) (slots[s.it.type] = slots[s.it.type] || []).push(s);
    const keep = new Set(seen.filter((s) => s.it.own));
    for (const list of Object.values(slots)) {
      for (const s of [...list].sort((a, b) => a.value - b.value).slice(0, 4)) keep.add(s);
      for (const s of [...list].sort((a, b) => b.top - a.top).slice(0, 2)) keep.add(s);
    }
    seen = [...keep];
    const good = [];
    for (let i = 0; i < seen.length; i++) {
      const it = seen[i].it;
      const pts = [];
      for (const enh of ends(it)) pts.push(yield* gain(it, enh, each(80), 4, 0.42 + 0.33 * i / seen.length));
      if (pts[pts.length - 1].avg >= 1) good.push({ it, pts });
    }
    // 3. The likely winners once more, at the exact level that would be bought.
    const picks = [];
    for (const g of good) {
      const all = g.it.levels.map(([enh, cost]) => ({ g, enh, gain: between(g.pts, enh), cost: Math.max(1, cost) })).filter((x) => x.gain >= 0.8);
      if (!all.length) continue;
      picks.push(all.reduce((a, b) => (b.cost / b.gain < a.cost / a.gain ? b : a)));
    }
    picks.sort((a, b) => a.cost / a.gain - b.cost / b.gain);
    const big = [...good].sort((a, b) => b.pts[b.pts.length - 1].avg - a.pts[a.pts.length - 1].avg).slice(0, 5)
      .map((g) => ({ g, enh: g.pts[g.pts.length - 1].enh }));
    const last = [...picks.slice(0, 12), ...big];
    for (let i = 0; i < last.length; i++) {
      const { g, enh } = last[i];
      const at = 0.75 + 0.25 * i / last.length;
      const p = yield* gain(g.it, enh, each(300), 4, at);
      g.pts = [...g.pts.filter((x) => x.enh !== enh), p].sort((a, b) => a.enh - b.enh);
    }
    const r1 = (x) => Math.round(x * 10) / 10;
    yield {
      p: (j + 1) / jobs.length,
      row: {
        id, rooms: monsters.map((monster, m) => ({ monster, level: refs[m].level, floor: refs[m].floor })),
        items: good.map(({ it, pts }) => ({ hrid: it.hrid, type: it.type, own: it.own || false, pts: pts.map((p) => ({ enh: p.enh, avg: r1(p.avg), err: r1(p.err), by: p.by.map(r1) })) })),
      },
    };
  }
}
/* Added for the Companion: when to cast each ability, for the highest clearable room level.
   ideas = per ability slot null or { own, std, base, adds }: lists of trigger conditions. adds are single conditions to put after base. */
function* hone({ jobs, buffs, crates, target, from, to }) {
  for (let j = 0; j < jobs.length; j++) {
    const { id, player, monsters, ideas } = jobs[j];
    const M = monsters.length;
    let done = 0;
    const tick = (x) => { done = Math.max(done, Math.min(0.99, x)); return { p: (j + done) / jobs.length }; };
    const each = (n) => Math.max(8, Math.ceil(n * (0.65 + 0.35 * M) / M));
    const who = (set) => player.abilities.map((a, i) => a && ideas[i] ? { ...a, triggers: set[i] } : a);
    const fresh = () => monsters.map(() => ({ n: 0, won: 0, sum: 0, sq: 0 }));
    const own = ideas.map((x) => x && x.own);
    const levels = [];
    // Tops the fights of one set up to n per monster, at the current levels.
    function* test(e, n, at) {
      for (let m = 0; m < M; m++) {
        if (e.by[m].n >= n) continue;
        const g = fight({ player, buffs, crates }, monsters[m], levels[m], who(e.set), n - e.by[m].n, e.by[m]);
        let s = g.next();
        while (!s.done) { yield tick(at); s = g.next(); }
      }
      e.score = e.by.reduce((t, b) => t + b.sum / b.n, 0) / M;
      e.won = e.by.reduce((t, b) => t + b.won / b.n, 0) / M;
      e.err = Math.sqrt(e.by.reduce((t, b) => t + Math.max(b.sq / b.n - (b.sum / b.n) ** 2, 1e-4) / b.n, 0)) / M;
      return e;
    }
    const entry = (set) => ({ set, by: fresh() });
    function* settle(set, m, lo, hi, at) {
      while (hi - lo > 1) {
        const mid = Math.round((lo + hi) / 2);
        const g = room({ monster: monsters[m], level: mid, player: { ...player, abilities: who(set) }, buffs, crates, fights: 300, target });
        let s = g.next();
        while (!s.done) { yield tick(at); s = g.next(); }
        if (s.value.chance >= target) lo = mid; else hi = mid;
      }
      return lo;
    }
    for (let m = 0; m < M; m++) levels.push(yield* settle(own, m, from, to, 0.1 * (m + 1) / M));
    const start = [...levels];

    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const kind = (c) => c.dependencyHrid + c.conditionHrid + c.comparatorHrid;
    const swap = (set, i, list) => set.map((x, k) => (k === i ? list : x));
    let best = entry(own);
    // Each round tries every single change, keeps the best one that holds up, and goes on from there.
    const ROUNDS = 5;
    for (let r = 0; r < ROUNDS; r++) {
      const a = 0.1 + 0.6 * r / ROUNDS;
      const b = a + 0.6 / ROUNDS;
      if (r && best.won > target + 0.15) {
        for (let m = 0; m < M; m++) levels[m] = yield* settle(best.set, m, levels[m], Math.min(to, levels[m] + 60), a);
        best = entry(best.set);
      }
      const next = [];
      ideas.forEach((x, i) => {
        if (!x) return;
        const lists = [x.own, x.std, ...x.adds.map((c) => [...x.base, c])];
        const cur = best.set[i];
        if (cur.length < 4) for (const c of x.adds) if (!cur.some((y) => kind(y) === kind(c))) lists.push([...cur, c]);
        const seen = [JSON.stringify(cur)];
        for (const l of lists) {
          const k = JSON.stringify(l);
          if (l.length > 4 || seen.includes(k)) continue;
          seen.push(k);
          next.push(entry(swap(best.set, i, l)));
        }
      });
      let left = next;
      const steps = [[40, 24], [160, 8], [600, 3], [2000, 1]];
      for (let s = 0; s < steps.length; s++) {
        for (let i = 0; i < left.length; i++) yield* test(left[i], each(steps[s][0]), a + (b - a) * (s + i / left.length) / steps.length);
        left.sort((x, y) => y.score - x.score);
        left = left.slice(0, steps[s][1]);
      }
      yield* test(best, each(2000), b);
      const top = left[0];
      if (!top || top.score - best.score < 1.5 * Math.hypot(top.err, best.err)) break;
      best = top;
    }
    // Go back to something simpler wherever that is not clearly worse, so there is less to fill in.
    for (let i = 0; i < ideas.length; i++) {
      if (!ideas[i] || same(best.set[i], own[i])) continue;
      const list = best.set[i];
      const simpler = [own[i], ideas[i].std, ...list.map((_, k) => list.filter((x, n) => n !== k)).filter((l) => l.length && ideas[i].std.every((c) => !list.some((x) => same(x, c)) || l.some((x) => same(x, c))))];
      for (const l of simpler) {
        if (same(l, best.set[i])) continue;
        const back = entry(swap(best.set, i, l));
        yield* test(back, each(2000), 0.72);
        yield* test(best, each(2000), 0.72);
        if (best.score - back.score < 1.5 * Math.hypot(best.err, back.err)) { best = back; break; }
      }
    }
    /* The answer comes from new fights, because the winner of a search also had luck on its side.
       It counts clears only: a better set is moved up until it clears as often as the old one did. */
    const changed = !same(best.set, own);
    const rows = [];
    let e2 = 0;
    for (let m = 0; m < M; m++) {
      const at = 0.75 + 0.24 * m / M;
      const row = { monster: monsters[m], before: start[m], after: start[m], floor: start[m] === from };
      rows.push(row);
      if (!changed) continue;
      const n = each(3000);
      const won = function* (set, level, fights) {
        const into = { n: 0, won: 0, sum: 0, sq: 0 };
        const g = fight({ player, buffs, crates }, monsters[m], Math.max(1, Math.round(level)), who(set), fights, into);
        let s = g.next();
        while (!s.done) { yield tick(at); s = g.next(); }
        return into.won / into.n;
      };
      const d = Math.max(3, Math.round(start[m] * 0.04));
      const low = Math.max(1, start[m] - d);
      const ref = yield* won(own, start[m], n);
      const slope = Math.max(0.005, ((yield* won(own, low, n)) - (yield* won(own, start[m] + d, n))) / (start[m] + d - low));
      let g = 0;
      for (let i = 0; i < 4; i++) {
        const step = Math.max(-25, Math.min(25, ((yield* won(best.set, start[m] + g, n)) - ref) / slope));
        g = Math.max(1 - start[m], Math.round(g) + step);
        if (Math.abs(step) < 3) break;
      }
      row.after = start[m] + g;
      e2 += 2 * ref * (1 - ref) / n / slope ** 2 + 1e-4;
    }
    yield { p: (j + 1) / jobs.length, row: { id, now: own, best: best.set, rows, err: Math.sqrt(e2) / M } };
  }
}
return __toCommonJS(entry_exports);})();
return ENGINE;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { computeProfit, computeAlchemy, bestAlchemy, rankMoney, skillContext, loadoutFor, loadoutGear, gearBuffs, teaBuffs, gearStats, findUpgrades, rankUpgrades, sellPrice, buyPrice, labSkill, labRate, labChance, labMaxLevel, stepsChance, combatLevel, shrinePlan, creditPlan, creditSources, withBuffs, queueHours, buffTotal, advise, mergeRows, toRow, hoursToSell, fmt, fmtTime, parseCount, combatSetup, combatData, soloZones, combatBuffs, createCombatEngine, marketShare, processingMap, gearBuyPrice, gearSellPrice, scrollList, withoutScrolls, profitWith, lootValue, costOf, creditOffers, abilityPool, triggerIdeas, talismansFor, talismanBuffs, gearLadder, labSkillGear, combatGear, combatOptions, tokenShop, pieceGain, abilityBooks, bookCost, gainPerLevel };
    return;
  }

  /* =====================================================================
     2. Reading game data. Listens only; nothing is ever sent to the game.
     ===================================================================== */

  const LOG = '[MWI Companion]';
  const KEY = 'mwiCompanion.';
  const HOUR_MS = 3600e3;
  const store = {
    get(key, fallback) { try { const v = JSON.parse(localStorage.getItem(KEY + key)); return v == null ? fallback : v; } catch (e) { return fallback; } },
    set(key, value) { try { localStorage.setItem(KEY + key, JSON.stringify(value)); } catch (e) { /* storage full or blocked */ } },
  };

  const prefs = Object.assign({
    buy: 'instant', sell: 'instant', tab: 'now', keep: 1, thin: false, moneySkill: 'all', details: false,
    tiles: true, cards: true, market: true, labBadges: true, ranks: true, names: true,
    goal: 'main', oldGear: 'sell', limit: 'any', gearSkill: 'woodcutting', loadout: '', xpSkill: 'all', labTarget: 0.5,
    pages: {}, abilLoadout: '', abilZone: 'auto', abilStep: 5, abilGoal: 'xp', tuneFor: 'all', scrollFor: 'now', guild: true, partnerFloat: false, guildGoal: 'auto', guildAll: false, labPick: 'value',
  }, store.get('prefs', {}));
  const savePrefs = () => store.set('prefs', prefs);

  const blank = () => ({
    id: null, name: '', mode: '', levels: {}, xp: {}, buffs: {}, drinkSlots: null, worn: {}, stacks: {}, coins: 0,
    loadouts: {}, abilities: {}, triggers: {}, food: null, actions: {}, quests: {}, listings: {}, info: {}, setting: {},
    lab: null, guild: null, member: null, shrineBuffs: {}, buildings: {}, talismans: {}, ready: false,
  });
  let player = blank();
  let gameData = null;
  let market = null;       // { hrid: { level: { a, b, p, v } } }
  let marketTime = 0;      // unix seconds
  let marketError = false;
  const books = {};        // live order books, seen when an item is opened
  let version = 1;         // goes up whenever an input to a calculation changes
  let labBase = store.get('labBase', LAB_BASE);

  const entries = (m) => (m instanceof Map ? Object.fromEntries(m) : m);
  const values = (m) => (m instanceof Map ? [...m.values()] : Object.values(m || {}));

  function setItems(list, reset) {
    if (!Array.isArray(list)) return;
    if (reset) { player.worn = {}; player.stacks = {}; player.coins = 0; version++; }
    for (const it of list) {
      if (!it || !it.itemLocationHrid) continue;
      if (it.itemLocationHrid === INVENTORY) {
        if (it.itemHrid === COIN) { player.coins = it.count; continue; }
        const key = it.itemHrid + '::' + enhOf(it);
        const had = !!player.stacks[key];
        if (it.count > 0) player.stacks[key] = it; else delete player.stacks[key];
        const info = gameData && gameData.itemDetailMap[it.itemHrid];
        // Amounts change all the time; only gear coming or going changes the calculations.
        if (had !== it.count > 0 && (!info || info.equipmentDetail)) version++;
        continue;
      }
      const before = player.worn[it.itemLocationHrid];
      if (it.count > 0) player.worn[it.itemLocationHrid] = it; else delete player.worn[it.itemLocationHrid];
      const after = player.worn[it.itemLocationHrid];
      if ((before && before.itemHrid) !== (after && after.itemHrid) || enhOf(before) !== enhOf(after)) version++;
    }
  }

  function setSkills(list) {
    if (!Array.isArray(list)) return;
    for (const s of list) {
      if (!s || !s.skillHrid || typeof s.level !== 'number') continue;
      if (typeof s.experience === 'number') player.xp[s.skillHrid] = s.experience;
      if (player.levels[s.skillHrid] !== s.level) { player.levels[s.skillHrid] = s.level; version++; }
    }
  }

  // Everything else, from a login message, an update, or the page's own state.
  function setRest(src) {
    for (const key of Object.keys(src)) {
      if (key.endsWith('ActionTypeBuffsMap') && src[key]) { player.buffs[key] = entries(src[key]); version++; }
    }
    if (src.actionTypeDrinkSlotsMap) { player.drinkSlots = entries(src.actionTypeDrinkSlotsMap); version++; }
    if (src.actionTypeFoodSlotsMap) player.food = entries(src.actionTypeFoodSlotsMap)[COMBAT] || null;
    if (src.characterLoadoutMap) { player.loadouts = entries(src.characterLoadoutMap); version++; }
    for (const list of [src.characterAbilities, src.endCharacterAbilities, src.characterAbilityMap]) {
      for (const a of values(list)) if (a && a.abilityHrid && a.level) player.abilities[a.abilityHrid] = a;
    }
    for (const key of ['abilityCombatTriggersMap', 'consumableCombatTriggersMap']) if (src[key]) Object.assign(player.triggers, entries(src[key]));
    const byId = (into, list, gone) => {
      for (const x of values(list)) {
        if (!x || x.id == null) continue;
        if (gone(x)) delete into[x.id]; else into[x.id] = x;
      }
    };
    if (src.characterActions) player.actions = {};
    byId(player.actions, src.characterActions, (a) => a.isDone);
    byId(player.actions, src.endCharacterActions, (a) => a.isDone);
    byId(player.actions, src.endCharacterAction ? [src.endCharacterAction] : [], (a) => a.isDone);
    if (src.characterQuests) player.quests = {};
    const closed = (q) => !/in_progress|completed/.test(String(q.status));
    byId(player.quests, src.characterQuests, closed);
    byId(player.quests, src.endCharacterQuests, closed);
    if (src.myMarketListings) player.listings = {};
    const over = (l) => /cancelled|expired/.test(String(l.status)) || (/filled/.test(String(l.status)) && !l.unclaimedItemCount && !l.unclaimedCoinCount);
    byId(player.listings, src.myMarketListings, over);
    byId(player.listings, src.endMarketListings, over);
    if (src.characterInfo) { Object.assign(player.info, src.characterInfo); version++; }
    if (src.characterSetting) Object.assign(player.setting, src.characterSetting);
    if (src.characterLabyrinth || src.labyrinth) player.lab = src.characterLabyrinth || src.labyrinth;
    if ('guild' in src) player.guild = src.guild;
    if (src.guildCharacterMap) {
      const all = entries(src.guildCharacterMap);
      // An update may list only the members that changed.
      if (all[player.id] || !Object.keys(all).length) player.member = all[player.id] || null;
    }
    if (src.characterGuildBuffMap) player.shrineBuffs = Object.fromEntries(Object.entries(entries(src.characterGuildBuffMap)).map(([k, v]) => [k, typeof v === 'object' && v ? v.level || 0 : Number(v) || 0]));
    if (src.characterTalismans) player.talismans = {};
    if (src.characterTalismans || src.endCharacterTalismans || src.deletedTalismanIds) {
      for (const list of [src.characterTalismans, src.endCharacterTalismans]) for (const t of values(list)) if (t && t.id != null) player.talismans[t.id] = t;
      for (const id of values(src.deletedTalismanIds)) delete player.talismans[id];
      version++;
    }
    if (src.guildBuildingLevelMap) player.buildings = entries(src.guildBuildingLevelMap);
  }

  function onMessage(msg) {
    if (!msg || !msg.type) return;
    if (msg.type === 'init_client_data') {
      if (msg.actionDetailMap) { gameData = msg; version++; }
      return;
    }
    if (msg.type === 'init_character_data') {
      rememberCharacter(true);
      player = blank();
      const c = msg.character || {};
      player.id = c.id;
      player.name = c.name || '';
      player.mode = c.gameMode || '';
      setSkills(msg.characterSkills);
      setItems(msg.characterItems, true);
      setRest(msg);
      player.ready = true;
      version++;
      rememberCharacter(true);
      loadCombat();
      schedule();
      return;
    }
    if (msg.type === 'market_item_order_books_updated') {
      const p = msg.marketItemOrderBooks || msg;
      if (p.itemHrid && p.orderBooks) {
        const levels = {};
        for (const [enh, b] of Object.entries(p.orderBooks)) { // one order book per enhancement level
          if (!b) continue;
          const clean = (rows) => (rows || []).map((x) => ({ price: Number(x.price), quantity: Number(x.quantity) || 0 })).filter((x) => x.price > 0);
          const asks = clean(b.asks);
          const bids = clean(b.bids);
          levels[enh] = {
            a: asks.length ? Math.min(...asks.map((x) => x.price)) : -1, b: bids.length ? Math.max(...bids.map((x) => x.price)) : -1,
            asks, min: pos((p.priceBandMins || {})[enh]), max: pos((p.priceBandMaxs || {})[enh]),
          };
        }
        books[p.itemHrid] = { levels, at: Date.now() / 1000 };
        version++;
        schedule();
      }
      return;
    }
    if (msg.type === 'labyrinth_room_progress') { checkLabRate(msg); return; }
    setItems(msg.endCharacterItems, false);
    setSkills(msg.endCharacterSkills);
    setRest(msg);
    if (msg.type === 'action_completed') measureCombat(msg.endCharacterAction);
    rememberCharacter(false);
    schedule();
  }

  // Messages worth reading. Chat and the many small combat updates are skipped.
  const WANTED = /^\{\s*"type"\s*:\s*"(init_c|market_(item_order|listings)|action|items_upd|skills_upd|quests_upd|guild_(upd|characters|buil|buff|shrine)|labyrinth|character|[a-z_]*(?:buffs?|slots|rooms?|loadouts?|talismans?|setting|info|abilit|trigger)[a-z_]*_updated)/;

  // The game reads event.data for each message; we look at the same text when it does.
  function installListener() {
    const desc = Object.getOwnPropertyDescriptor(MessageEvent.prototype, 'data');
    if (!desc || !desc.get || !desc.configurable) return;
    const read = desc.get;
    const seen = new WeakSet();
    desc.get = function () {
      const text = read.call(this);
      try {
        const ws = this.currentTarget;
        // Other scripts replace the WebSocket class, so go by what it can do and not by its type.
        if (ws && typeof ws.send === 'function' && typeof ws.url === 'string' && !seen.has(this)) {
          seen.add(this);
          if (typeof text === 'string' && /milkywayidle\.com/.test(ws.url)
            && (WANTED.test(text.slice(0, 160)) || !/^\{\s*"type"/.test(text))) {
            // Parse later so the game is never slowed down or broken by this script.
            setTimeout(() => {
              try { onMessage(JSON.parse(text)); } catch (e) { console.debug(LOG, e); }
            }, 0);
          }
        }
      } catch (e) { /* never disturb the game */ }
      return text;
    };
    Object.defineProperty(MessageEvent.prototype, 'data', desc);
  }

  function loadGameData() {
    if (gameData) return true;
    let d = null;
    try {
      const util = window.localStorageUtil;
      if (util && typeof util.getInitClientData === 'function') d = util.getInitClientData();
    } catch (e) { /* try the raw copy */ }
    if (!d) {
      try {
        const raw = localStorage.getItem('initClientData');
        if (raw) d = JSON.parse(raw[0] === '{' ? raw : LZString.decompressFromUTF16(raw));
      } catch (e) { /* retried on the next pass */ }
    }
    if (d && d.actionDetailMap && d.itemDetailMap) { gameData = d; version++; }
    return !!gameData;
  }

  function pageState() {
    const el = document.querySelector('[class^="GamePage"]');
    const key = el && Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    let f = key && el[key];
    for (let i = 0; f && i < 5; i++, f = f.return) {
      const st = f.stateNode && f.stateNode.state;
      if (st && st.characterSkillMap) return st;
    }
    return null;
  }

  // The game's own component that can switch to the market page.
  function gameCore() {
    const el = document.querySelector('[class^="GamePage"]');
    const key = el && Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    for (let f = key && el[key], i = 0; f && i < 40; i++, f = f.return) {
      if (f.stateNode && typeof f.stateNode.handleGoToMarketplace === 'function') return f.stateNode;
    }
    return null;
  }

  // Backup when the script started too late to see the login message.
  function loadPlayerFromPage() {
    const st = pageState();
    if (!st) return;
    if (st.character) { player.id = st.character.id; player.name = st.character.name || ''; player.mode = st.character.gameMode || ''; }
    setSkills(values(st.characterSkillMap));
    setItems([...values(st.characterItemMap), ...values(st.characterItemByLocationMap)], true);
    setRest(st);
    if (Object.keys(player.levels).length) { player.ready = true; version++; loadCombat(); }
  }

  /* ---------- prices: the game's own public price file ---------- */

  let marketBusy = false;
  let marketNextTry = 0;

  function useMarket(json) {
    market = json.marketData;
    marketTime = Number(json.timestamp) || 0;
    marketError = false;
    version++;
    schedule();
  }

  function loadMarket() {
    const age = Date.now() / 1000 - marketTime;
    // A new file appears every hour, a few minutes after the hour.
    if (marketBusy || Date.now() < marketNextTry || (market && age < 65 * 60)) return;
    if (!market) {
      const c = store.get('market', null);
      if (c && c.marketData) {
        useMarket(c);
        if (Date.now() / 1000 - marketTime < 65 * 60) return;
      }
    }
    marketBusy = true;
    marketNextTry = Date.now() + 5 * 60e3;
    fetch(location.origin + '/game_data/marketplace.json', { cache: 'no-cache' })
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((json) => {
        if (!json || !json.marketData) throw new Error('unexpected price file');
        // Order books seen before the file was made are older than the file.
        for (const k of Object.keys(books)) if (books[k].at < json.timestamp) delete books[k];
        useMarket(json);
        store.set('market', json);
      })
      .catch((e) => { console.warn(LOG, 'prices not loaded', e); marketError = true; schedule(); })
      .finally(() => { marketBusy = false; });
  }

  /* ---------- price history, for the sell advice ---------- */

  const HISTORY = 'https://raw.githubusercontent.com/azhu949/mwi-market-history/main/data/items/';
  const history = {};                       // hrid -> { rows, tried, busy, failed }
  const samples = store.get('samples', {}); // hrid -> [[t, a, b, p, v], ...]

  function loadHistory(hrid) {
    const now = Date.now() / 1000;
    const h = history[hrid] || (history[hrid] = { rows: [], tried: 0, busy: false, failed: false });
    if (h.busy || now - h.tried < (h.failed ? 300 : 1800)) return h;
    h.busy = true;
    h.tried = now;
    fetch(HISTORY + 'items_' + encodeURIComponent(slugOf(hrid)) + '__0.json')
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((json) => { h.rows = (json.rows || []).map((r) => toRow(r.time, r)); h.failed = false; })
      .catch((e) => { h.failed = true; console.warn(LOG, 'history', hrid, e); })
      .finally(() => { h.busy = false; schedule(); });
    return h;
  }

  // Keeps the hourly prices you were online for, so there is some history even if the archive goes away.
  function remember(hrid, row) {
    const list = samples[hrid] || (samples[hrid] = []);
    if (list.length && list[list.length - 1][0] >= row.t) return;
    list.push([row.t, row.a, row.b, row.p, row.v]);
    if (list.length > 100) list.splice(0, list.length - 100);
    const all = Object.keys(samples);
    if (all.length > 30) {
      const last = (k) => samples[k][samples[k].length - 1][0];
      delete samples[all.sort((x, y) => last(x) - last(y))[0]];
    }
    store.set('samples', samples);
  }

  function adviceFor(hrid) {
    const h = loadHistory(hrid);
    const rec = market && market[hrid] && market[hrid][0];
    const file = rec ? toRow(marketTime, rec) : null;
    if (file) remember(hrid, file);
    const mine = (samples[hrid] || []).map((x) => ({ t: x[0], a: x[1], b: x[2], p: x[3], v: x[4] }));
    const rows = mergeRows(mine, h.rows, file ? [file] : []);
    if (!rows.length) return null;
    const last = rows[rows.length - 1];
    const book = books[hrid];
    const top = book && book.levels[0];
    const live = Boolean(top && book.at > last.t && Date.now() / 1000 - book.at < 3600);
    const now = live ? { ask: top.a, bid: top.b, asks: top.asks } : { ask: last.a, bid: last.b, asks: null };
    if (top) { now.min = top.min; now.max = top.max; }
    const r = advise(rows, now, taxOf(hrid));
    if (r) Object.assign(r, { at: live ? book.at : last.t, live, noHistory: h.failed && rows.length < 4, loading: h.busy });
    return r;
  }

  /* ---------- cached calculations ---------- */

  let cache = { version: 0, map: new Map() };
  function cached(key, make) {
    if (cache.version !== version) cache = { version, map: new Map() };
    if (!cache.map.has(key)) cache.map.set(key, make());
    return cache.map.get(key);
  }
  // Ironcow characters cannot use the market, so coins say nothing there. They get XP instead.
  const iron = () => /ironcow/i.test(player.mode);
  const baseContext = () => cached('base', () => ({
    data: gameData, market, books, levels: player.levels, buffs: player.buffs, drinkSlots: player.drinkSlots,
    worn: player.worn, bag: Object.values(player.stacks), talismans: Object.values(player.talismans), loadouts: player.loadouts, buy: prefs.buy, sell: prefs.sell, drinks: [], drinkExtra: 0, iron: iron(),
  }));
  const contextFor = (type) => (type ? cached('ctx|' + type, () => skillContext(baseContext(), type)) : baseContext());
  const profitOf = (hrid) => cached('p|' + hrid, () => {
    const a = gameData.actionDetailMap[hrid];
    return a ? computeProfit(contextFor(a.type), hrid) : null;
  });
  const moneyList = () => cached('money', () => rankMoney(contextFor, gameData));
  // The most profitable thing in one skill that also sells.
  const bestAction = (type) => cached('best|' + type, () => {
    const list = moneyList().filter((r) => r.type === type && !r.kind);
    const best = list.find((r) => r.share < THIN) || list[0];
    return best ? best.hrid : null;
  });
  const upgradesOf = (target, goal) => cached('gear|' + target.type + '|' + target.hrid + '|' + goal, () => findUpgrades(baseContext(), target, goal));

  // What counts for guild credits: guild tokens and credits you already have. Ironcow cannot buy, so there everything counts.
  function guildStock() {
    const all = stock();
    return iron() ? all : Object.fromEntries(Object.entries(all).filter(([h]) => h === GUILD_TOKEN || /_guild_credit$/.test(h)));
  }

  function stock() {
    const out = {};
    for (const it of Object.values(player.stacks)) if (!enhOf(it)) out[it.itemHrid] = (out[it.itemHrid] || 0) + it.count;
    return out;
  }

  /* ---------- your characters: when each one stops ---------- */

  const characters = store.get('characters', {});
  let characterSaved = 0;

  const queue = () => Object.values(player.actions).filter((a) => a && !a.isDone).sort((a, b) => (a.ordinal || 0) - (b.ordinal || 0));

  function rememberCharacter(force) {
    if (!player.ready || !player.id || !player.name || !loadGameData()) return;
    if (!force && Date.now() - characterSaved < 20e3) return;
    characterSaved = Date.now();
    let q = { hours: 0, exact: true };
    const list = queue();
    try { if (market) q = queueHours(list, contextFor, stock()); else q.exact = false; } catch (e) { console.debug(LOG, e); q.exact = false; }
    const first = list[0];
    characters[player.id] = {
      name: player.name, mode: player.mode, at: Date.now(), queued: list.length,
      hours: q.hours === Infinity ? -1 : q.hours, exact: q.exact, cap: Number(player.info.offlineHourCap) || null,
      doing: first ? (gameData.actionDetailMap[first.actionHrid] || {}).name || '' : '',
    };
    store.set('characters', characters);
  }

  // When a character that is not open stops: its queue ends or it reaches the offline limit.
  function stopTime(c) {
    if (!c.queued) return { at: c.at, why: 'nothing queued' };
    const cap = c.cap ? c.at + c.cap * HOUR_MS : null;
    const end = c.hours < 0 ? null : c.at + c.hours * HOUR_MS;
    if (end != null && c.exact && (cap == null || end < cap)) return { at: end, why: 'queue ends' };
    if (cap != null) return { at: cap, why: c.exact || c.hours < 0 ? 'offline limit' : 'offline limit, maybe sooner' };
    return { at: null, why: '' };
  }

  /* ---------- labyrinth state ---------- */

  function labSetup() {
    const i = player.info;
    const n = (k) => Math.max(0, Number(i['labyrinth' + k + 'Level']) || 0);
    const run = player.lab || {};
    const crates = ['teaCrateItemHrid', 'coffeeCrateItemHrid', 'foodCrateItemHrid'].map((k) => run[k]).filter(Boolean);
    // Between runs, assume the best crates you have.
    const best = (kind) => ['expert', 'advanced', 'basic'].map((t) => '/items/' + t + '_' + kind + '_crate').find((h) => player.stacks[h + '::0']);
    const used = crates.length ? crates : ['tea', 'coffee', 'food'].map(best).filter(Boolean);
    return {
      crates: used, fromRun: crates.length > 0, base: labBase,
      upgrades: { speed: n('SkillActionSpeed'), efficiency: n('SkillingEfficiency'), success: n('SkillingSuccess'), double: n('SkillingDoubleProgress') },
      combat: { damage: n('CombatDamage'), attack: n('AttackSpeed'), cast: n('CastSpeed'), crit: n('CriticalRate') },
    };
  }

  const pascal = (s) => s.split('_').map(cap).join('');

  // The loadout chosen for a room in the Automation tab.
  function roomLoadout(slug) {
    const id = Number(player.setting['labyrinthLoadout' + pascal(slug)]) || 0;
    return id && player.loadouts[id] ? player.loadouts[id] : null;
  }

  function labSkillOf(slug) {
    return cached('lab|' + slug + '|' + labBase, () => {
      const type = '/action_types/' + slug;
      const l = roomLoadout(slug);
      const base = baseContext();
      const own = l && Object.assign({}, base, { slotted: talismansFor(l, base.talismans) });
      const ctx = l ? skillContext(own, type, loadoutGear(l, base.worn, base.bag), []) : contextFor(type);
      return labSkill(ctx, labSetup(), slug);
    });
  }

  const currentRoom = () => {
    const el = document.querySelector('[class*="Header_actionName"]');
    const m = el && /Labyrinth\s*-\s*(\w+)\s+Lv\.?\s*(\d+)/i.exec(el.textContent);
    return m ? { slug: m[1].toLowerCase(), level: Number(m[2]) } : null;
  };

  /* The game sends the real success rate of the room you are in. If ours is off because
     the rule changed, take the base rate from the game. */
  const labSeen = store.get('labSeen', {});
  function checkLabRate(msg) {
    const rate = Number(msg.successRate);
    const room = currentRoom();
    if (!(rate > 0) || !room || !SKILLS.includes(room.slug) || !player.ready || !loadGameData()) return;
    const s = labSkillOf(room.slug);
    const mine = labRate(s, room.level);
    labSeen[room.slug] = { level: room.level, game: rate, mine, double: Number(msg.doubleProgressChance) || 0, mineDouble: s.double, at: Date.now() };
    store.set('labSeen', labSeen);
    if (rate < 0.99 && rate > 0.06 && mine < 0.99 && mine > 0.06) {
      const base = s.base * rate / mine;
      // Only a round number is a changed rule. Anything else is a buff we do not know about.
      const round = Math.round(base * 100) / 100;
      if (Math.abs(base - round) < 0.002 && Math.abs(round - s.base) > 0.004 && round > 0.4 && round < 1) { labBase = round; store.set('labBase', round); version++; }
    }
  }

  /* =====================================================================
     3. Combat: running simulations in the background
     ===================================================================== */

  /* Runs one engine generator ('search' or 'rooms') in a worker, or in small slices on the
     page if workers are blocked. take() gets every message, finish(error) comes once. */
  function runEngine(kind, job, take, finish) {
    const data = combatData(gameData);
    let over = false;
    let worker = null;
    const end = (error) => {
      if (over) return;
      over = true;
      if (worker) worker.terminate();
      finish(error || '');
    };
    const onPage = () => {
      let it;
      const slice = () => {
        if (over) return;
        try {
          if (!it) it = createCombatEngine(structuredClone(data))[kind](job);
          const until = performance.now() + 12;
          while (performance.now() < until) {
            const s = it.next();
            if (s.done) { end(); return; }
            take(s.value);
          }
        } catch (e) { console.error(LOG, e); end('The simulation failed: ' + e.message); return; }
        setTimeout(slice, 0);
      };
      slice();
    };
    let ready = false;
    const fallBack = () => {
      if (ready || over) return;
      ready = true;
      if (worker) worker.terminate();
      worker = null;
      onPage();
    };
    try {
      const code = 'const make=' + createCombatEngine.toString() + ';let E;onmessage=(e)=>{try{'
        + 'if(e.data.data){E=make(e.data.data);postMessage({ready:1});return}'
        + 'let t=0;for(const m of E[e.data.kind](e.data.job)){if(m.row||Date.now()-t>300){t=Date.now();postMessage(m)}}postMessage({done:1})'
        + '}catch(x){postMessage({error:String(x&&x.message||x)})}}';
      const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      worker = new Worker(url);
      worker.onerror = fallBack;
      worker.onmessage = (e) => {
        const m = e.data;
        if (over) return;
        if (m.ready) { if (!ready) { ready = true; worker.postMessage({ kind, job }); } return; }
        if (m.error) end('The simulation failed: ' + m.error);
        else if (m.done) end();
        else take(m);
      };
      worker.postMessage({ data });
      setTimeout(fallBack, 10000);
      setTimeout(() => URL.revokeObjectURL(url), 60e3);
    } catch (e) { fallBack(); }
    return () => end('');
  }

  const combat = { rows: {}, names: {}, at: 0, sig: '', running: false, p: 0, error: '', stop: null };
  const lab = { rows: {}, at: 0, sig: '', running: false, p: 0, error: '', stop: null }; // rows: monster slug -> { level, floor, seen }
  const tune = { rows: {}, at: 0, sig: '', running: false, p: 0, error: '', stop: null }; // rows: loadout id -> { now, best, rows }
  const outfit = { rows: {}, at: 0, sig: '', running: false, p: 0, error: '', stop: null }; // rows: loadout id -> { rooms, items }
  const hone = { rows: {}, at: 0, sig: '', running: false, p: 0, error: '', stop: null }; // rows: loadout id -> { now, best, rows, err }
  const fights = { rows: {}, at: 0, sig: '', running: false, p: 0, error: '', stop: null }; // rows: scroll buff or 'base' -> engine row
  const lift = { rows: {}, meta: null, at: 0, sig: '', running: false, p: 0, error: '', stop: null }; // rows: 'ability#run' -> engine row
  let measured = {};    // 'zone|tier' -> { xp, hours, at }
  let session = null;   // the fight being measured now
  let combatFor = null; // character the saved results belong to

  function loadCombat() {
    if (combatFor === player.id) return;
    combatFor = player.id;
    for (const x of [combat, lab, tune, outfit, hone, fights, lift, mapRooms]) if (x.stop) x.stop();
    mapRooms.rows = {};
    const c = store.get('combat.' + player.id, {});
    Object.assign(combat, { rows: {}, names: {}, at: 0, sig: '', error: '' }, c.combat);
    Object.assign(lab, { rows: {}, at: 0, sig: '', error: '' }, c.lab);
    Object.assign(tune, { rows: {}, at: 0, sig: '', error: '' }, c.tune);
    Object.assign(outfit, { rows: {}, at: 0, sig: '', error: '' }, c.outfit);
    Object.assign(hone, { rows: {}, at: 0, sig: '', error: '' }, c.hone);
    Object.assign(fights, { rows: {}, at: 0, sig: '', error: '' }, c.fights);
    Object.assign(lift, { rows: {}, meta: null, at: 0, sig: '', error: '' }, c.lift);
    measured = c.measured || {};
    session = null;
  }

  function saveCombat() {
    store.set('combat.' + player.id, {
      combat: { rows: combat.rows, names: combat.names, at: combat.at, sig: combat.sig },
      lab: { rows: lab.rows, at: lab.at, sig: lab.sig }, tune: { rows: tune.rows, at: tune.at, sig: tune.sig },
      outfit: { rows: outfit.rows, at: outfit.at, sig: outfit.sig }, hone: { rows: hone.rows, at: hone.at, sig: hone.sig },
      fights: { rows: fights.rows, at: fights.at, sig: fights.sig },
      lift: { rows: lift.rows, meta: lift.meta, at: lift.at, sig: lift.sig }, measured,
    });
  }

  // Real XP per hour: how much combat XP came in between finished fights in the same place.
  function measureCombat(action) {
    if (!action || !String(action.actionHrid).startsWith('/actions/combat/')) { session = null; return; }
    loadCombat();
    const key = action.actionHrid + '|' + (action.difficultyTier || 0);
    const xp = COMBAT_SKILLS.reduce((s, k) => s + (player.xp['/skills/' + k] || 0), 0);
    const now = Date.now();
    if (!session || session.key !== key || session.party !== action.partyID || now - session.last > 10 * 60e3) {
      session = { key, party: action.partyID, start: now, last: now, xp0: xp, xp: 0 };
      return;
    }
    session.last = now;
    session.hours = (now - session.start) / HOUR_MS;
    session.xp = (xp - session.xp0) / session.hours;
    if (session.hours > 0.25 && !action.partyID) {
      measured[key] = { xp: session.xp, hours: session.hours, at: now };
      if (!session.saved || now - session.saved > 60e3) { session.saved = now; saveCombat(); }
    }
  }

  function combatLoadouts() {
    const list = Object.values(player.loadouts || {}).filter((l) => l && l.actionTypeHrid === COMBAT);
    return list.sort((a, b) => (b.isDefault ? 1 : 0) - (a.isDefault ? 1 : 0) || String(a.name).localeCompare(String(b.name)));
  }

  function chosenLoadout() {
    const ids = combatLoadouts().map((l) => String(l.id));
    if (prefs.loadout === 'now' || (prefs.loadout === 'all' && ids.length > 1) || ids.includes(prefs.loadout)) return prefs.loadout;
    return ids.length > 1 ? 'all' : ids[0] || 'now';
  }

  const fighter = () => ({
    levels: player.levels, worn: player.worn, bag: Object.values(player.stacks), talismans: Object.values(player.talismans), loadouts: player.loadouts,
    abilities: player.abilities, triggers: player.triggers, food: player.food, drinks: (player.drinkSlots || {})[COMBAT],
  });
  const combatInput = (id) => combatSetup(gameData, fighter(), id);

  // Changes when levels, gear, abilities or drinks do, to tell when results are out of date.
  const signature = (x) => {
    const text = JSON.stringify(x);
    let h = 0;
    for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0;
    return String(h);
  };
  const chosenIds = (sel) => (sel === 'all' ? combatLoadouts().map((l) => String(l.id)) : [sel]);
  const combatSignature = () => signature(chosenIds(chosenLoadout()).map(combatInput).filter((x) => !x.error));

  /* Spreads a list of jobs over up to three workers. listName is what the engine calls that list. */
  function launch(state, kind, common, listName, jobs, onRow) {
    const n = Math.max(1, Math.min(3, jobs.length, Math.floor((navigator.hardwareConcurrency || 2) / 2)));
    const groups = Array.from({ length: n }, () => []);
    jobs.forEach((job, i) => groups[i % n].push(job));
    const part = groups.map(() => 0);
    let open = n;
    let shown = 0;
    Object.assign(state, { rows: {}, at: Date.now(), running: true, p: 0, error: '' });
    const stops = groups.map((list, i) => runEngine(kind, Object.assign({}, common, { [listName]: list }), (m) => {
      if (m.row) onRow(m.row);
      if (m.p != null) { part[i] = m.p; state.p = part.reduce((t, p, k) => t + p * groups[k].length, 0) / jobs.length; }
      // Not on every message, so buttons do not change under your finger.
      if (Date.now() - shown > 1000) { shown = Date.now(); schedule(); }
    }, (error) => {
      if (error) state.error = error;
      if (--open) return;
      Object.assign(state, { running: false, stop: null });
      saveCombat();
      schedule();
    }));
    if (state.running) state.stop = () => stops.forEach((stop) => stop());
  }

  function refreshFromPage() {
    const st = pageState();
    if (st) setRest(st);
  }

  function startCombat() {
    refreshFromPage();
    const setups = chosenIds(chosenLoadout()).map(combatInput);
    const good = setups.filter((x) => !x.error);
    if (!good.length) { combat.error = setups[0] ? setups[0].error : 'No combat loadout found.'; return; }
    combat.names = { now: 'Wearing now' };
    for (const l of combatLoadouts()) combat.names[l.id] = l.name;
    combat.sig = signature(good);
    launch(combat, 'search', { zones: soloZones(gameData), buffs: combatBuffs(player.buffs) }, 'loadouts', good,
      (row) => { combat.rows[row.loadout + '|' + row.zone + '|' + row.tier] = row; });
  }

  /* ---------- labyrinth monsters ---------- */

  const labMonsters = () => cached('labMonsters', () => Object.values(gameData.combatMonsterDetailMap || {}).filter((m) => m.isLabyrinthMonster).map((m) => m.hrid));

  function labJobs() {
    const jobs = [];
    const errors = [];
    for (const monster of labMonsters()) {
      const l = roomLoadout(slugOf(monster));
      const setup = l ? combatInput(String(l.id)) : { error: 'none' };
      if (setup.error) errors.push(slugOf(monster)); else jobs.push({ monster, id: String(l.id), player: setup.player });
    }
    return { jobs, errors };
  }

  function labBuffs() {
    const up = labSetup().combat;
    const extra = [
      ['damage', up.damage * 0.01, 0], ['attack_speed', up.attack * 0.01, 0], ['cast_speed', 0, up.cast * 0.01], ['critical_rate', 0, up.crit * 0.01],
    ].filter((x) => x[1] || x[2]).map(([k, ratioBoost, flatBoost]) => ({ uniqueHrid: '/buff_uniques/labyrinth_upgrade_' + k, typeHrid: '/buff_types/' + k, ratioBoost, flatBoost, duration: 0 }));
    return [...combatBuffs(player.buffs), ...extra];
  }

  const labSignature = () => signature([labJobs().jobs, labSetup().crates, labSetup().combat, prefs.labTarget]);

  const labCommon = () => ({ buffs: labBuffs(), crates: labSetup().crates.filter((c) => !/tea/.test(c)), target: prefs.labTarget, from: 20, to: Math.floor(combatLevel(player.levels)) + 260 });

  // One job per loadout that is used for at least one monster, with every ability it could use.
  function tuneJobs() {
    const by = {};
    for (const j of labJobs().jobs) (by[j.id] = by[j.id] || { id: j.id, player: j.player, monsters: [] }).monsters.push(j.monster);
    const p = fighter();
    return Object.values(by).map((j) => Object.assign(j, abilityPool(gameData, p, j.player))).filter((j) => j.pool.length);
  }
  const tuneIds = () => { const ids = tuneJobs().map((j) => j.id); return ids.includes(prefs.tuneFor) ? [prefs.tuneFor] : ids; };
  // Per loadout, so doing one does not make the others look outdated.
  const tuneSignature = (job) => signature([job, labSetup().crates, labSetup().combat, prefs.labTarget]);

  function startTune() {
    refreshFromPage();
    const ids = tuneIds();
    const jobs = tuneJobs().filter((j) => ids.includes(j.id));
    if (!jobs.length) { tune.error = 'Choose a loadout for each monster in the Automation tab first.'; return; }
    const before = tune.rows;
    const sigs = Object.fromEntries(jobs.map((j) => [j.id, tuneSignature(j)]));
    launch(tune, 'tune', labCommon(), 'jobs', jobs, (row) => { tune.rows[row.id] = Object.assign({ sig: sigs[row.id], at: Date.now() }, row); });
    tune.rows = Object.assign({}, before);
    for (const id of ids) delete tune.rows[id];
  }

  /* ---------- best next piece of gear for the labyrinth ---------- */

  const loadoutName = (id) => (player.loadouts[id] || {}).name || (id === 'worn' ? 'What you wear' : 'Loadout ' + id);

  // One job per loadout that is used for at least one monster.
  const outfitJobs = () => cached('outfitJobs', () => {
    const by = {};
    for (const j of labJobs().jobs) (by[j.id] = by[j.id] || { id: j.id, player: j.player, monsters: [] }).monsters.push(j.monster);
    return Object.values(by);
  });
  // Not the prices: those are looked up again whenever the result is shown.
  const outfitSignature = (job) => signature([job, labSetup().crates, labSetup().combat, prefs.labTarget]);

  function startOutfit() {
    refreshFromPage();
    const all = outfitJobs();
    if (!all.length) { outfit.error = 'Choose a loadout for each monster in the Automation tab first.'; return; }
    const sigs = Object.fromEntries(all.map((j) => [j.id, outfitSignature(j)]));
    const old = all.filter((j) => (outfit.rows[j.id] || {}).sig !== sigs[j.id]);
    const todo = old.length ? old : all; // only what changed, or everything again
    const jobs = todo.map((j) => Object.assign({}, j, { items: combatGear(iron() ? Object.assign({}, baseContext(), { market: null, books: null }) : baseContext(), j.player, j.id, prefs.oldGear === 'sell') }));
    const before = outfit.rows;
    launch(outfit, 'gear', Object.assign(labCommon(), { table: gameData.enhancementLevelTotalBonusMultiplierTable }), 'jobs', jobs,
      (row) => { outfit.rows[row.id] = Object.assign({ sig: sigs[row.id], at: Date.now() }, row); });
    outfit.rows = Object.fromEntries(all.filter((j) => before[j.id] && !todo.includes(j)).map((j) => [j.id, before[j.id]]));
  }

  /* ---------- when to cast each ability in the labyrinth ---------- */

  const honeIds = () => { const ids = outfitJobs().map((j) => j.id); return ids.includes(prefs.tuneFor) ? [prefs.tuneFor] : ids; };

  function startHone() {
    refreshFromPage();
    const ids = honeIds();
    const jobs = outfitJobs().filter((j) => ids.includes(j.id) && j.player.abilities.some(Boolean));
    if (!jobs.length) { hone.error = outfitJobs().length ? 'This loadout has no abilities.' : 'Choose a loadout for each monster in the Automation tab first.'; return; }
    const before = hone.rows;
    const sigs = Object.fromEntries(jobs.map((j) => [j.id, outfitSignature(j)]));
    launch(hone, 'hone', labCommon(), 'jobs', jobs.map((j) => Object.assign({}, j, { ideas: triggerIdeas(gameData, j.player) })),
      (row) => { hone.rows[row.id] = Object.assign({ sig: sigs[row.id], at: Date.now(), abilities: jobs.find((j) => j.id === row.id).player.abilities.map((a) => a && a.hrid) }, row); });
    hone.rows = Object.assign({}, before);
    for (const j of jobs) delete hone.rows[j.id];
  }

  /* 'old' when the setup changed since the search, 'done' when only the triggers changed, to the ones it found. */
  function honeState(job, row) {
    if (row.sig === outfitSignature(job)) return 'new';
    const ideas = triggerIdeas(gameData, job.player);
    if (JSON.stringify(ideas.map((x) => x && x.own)) !== JSON.stringify(row.best)) return 'old';
    // The same setup with the old triggers, either written out or left at the standard.
    const was = (bare) => outfitSignature(Object.assign({}, job, { player: Object.assign({}, job.player, { abilities: job.player.abilities.map((a, i) => a && Object.assign({}, a, { triggers: bare(i) ? null : row.now[i] })) }) }));
    const std = (i) => JSON.stringify(row.now[i]) === JSON.stringify(ideas[i].std);
    return [() => false, std].some((f) => was(f) === row.sig) ? 'done' : 'old';
  }

  // Skilling rooms per loadout. A room without its own choice uses the loadout for that skill.
  const skillGroups = () => cached('skillGroups', () => {
    const by = {};
    const base = baseContext();
    for (const slug of SKILLS) {
      const l = roomLoadout(slug) || loadoutFor(player.loadouts, '/action_types/' + slug);
      const id = l ? String(l.id) : 'worn';
      (by[id] = by[id] || { id, rooms: [] }).rooms.push({ slug, gear: l ? loadoutGear(l, base.worn, base.bag) : base.worn, slotted: talismansFor(l, base.talismans) });
    }
    return Object.values(by);
  });
  const skillGear = { rows: {}, timer: 0 }; // loadout id -> { key, res }

  // Calculated one loadout at a time between redraws, so the page does not freeze. Shows the previous answer meanwhile.
  function skillGearOf(group) {
    const key = [player.id, version, prefs.labTarget, prefs.buy].join('|');
    const row = skillGear.rows[group.id];
    if ((!row || row.key !== key) && !skillGear.timer) {
      skillGear.timer = setTimeout(() => {
        const base = iron() ? Object.assign({}, baseContext(), { market: null, books: null }) : baseContext();
        const fresh = skillGroups().find((g) => g.id === group.id);
        try {
          if (fresh) skillGear.rows[group.id] = { key: [player.id, version, prefs.labTarget, prefs.buy].join('|'), res: labSkillGear(base, labSetup(), prefs.labTarget, fresh.rooms, group.id) };
        } catch (e) { note(e, 'labyrinth gear'); skillGear.rows[group.id] = { key, res: null }; }
        skillGear.timer = 0;
        schedule();
      }, 30);
    }
    return row && row.key.startsWith(player.id + '|') && row.res && row.res.now.length === group.rooms.length ? row.res : null;
  }

  /* ---------- scrolls in combat ---------- */

  // The fight that scrolls are compared in: what you are fighting, else the best zone found under Combat.
  function scrollFight() {
    const a = queue().find((x) => x.actionHrid && (gameData.actionDetailMap[x.actionHrid] || {}).type === COMBAT);
    const info = a && gameData.actionDetailMap[a.actionHrid].combatZoneInfo;
    if (a && info && !info.isDungeon) return { zone: a.actionHrid, tier: a.difficultyTier || 0, loadout: a.characterLoadoutID && player.loadouts[a.characterLoadoutID] ? String(a.characterLoadoutID) : 'now', party: Boolean(a.partyID) };
    const best = Object.values(combat.rows).sort((x, y) => y.total - x.total)[0];
    return best ? { zone: best.zone, tier: best.tier, loadout: best.loadout, party: false } : null;
  }
  const FIGHT_SCROLLS = ['attack_speed', 'cast_speed', 'damage', 'critical_rate'];
  const fightSignature = (f) => { const x = combatInput(f.loadout); return x.error ? '' : signature([f, x.player]); };

  function startScrolls() {
    refreshFromPage();
    const f = scrollFight();
    const setup = f && combatInput(f.loadout);
    if (!setup || setup.error) { fights.error = setup ? setup.error : 'Start a fight, or find your best zone under Combat first.'; return; }
    const buffs = combatBuffs(player.buffs);
    const one = { zone: f.zone, tier: f.tier, player: setup.player };
    const jobs = [Object.assign({ id: 'base', buffs }, one)];
    for (const s of scrollList(gameData)) if (FIGHT_SCROLLS.includes(s.slug)) jobs.push(Object.assign({ id: s.slug, buffs: [...buffs, Object.assign({}, s.buff, { duration: 0 })] }, one));
    fights.sig = fightSignature(f);
    launch(fights, 'compare', { hours: 120 }, 'jobs', jobs, (row) => { fights.rows[row.id] = row; });
  }

  /* ---------- which ability to level ---------- */

  const LIFT = { step: 40, runs: 8, hours: 50 }; // one level changes less than luck does, so a big step is tried and divided

  // The loadout and zone abilities are compared in: what you chose, else where you fight, else the best zone found.
  function liftPlace() {
    const loadouts = combatLoadouts().map((l) => String(l.id));
    const f = scrollFight();
    const loadout = prefs.abilLoadout === 'now' || loadouts.includes(prefs.abilLoadout) ? prefs.abilLoadout : f && (f.loadout === 'now' || loadouts.includes(f.loadout)) ? f.loadout : loadouts[0] || 'now';
    const best = {};
    for (const r of Object.values(combat.rows)) if (r.loadout === loadout && r.total > 0 && (!best[r.zone] || r.total > best[r.zone].total)) best[r.zone] = r;
    const zones = Object.values(best).sort((a, b) => b.total - a.total).slice(0, 10).map((r) => ({ zone: r.zone, tier: r.tier }));
    const a = queue().find((x) => (gameData.actionDetailMap[x.actionHrid] || {}).type === COMBAT);
    if (f && a && a.actionHrid === f.zone && !zones.some((z) => z.zone === f.zone && z.tier === f.tier)) zones.unshift({ zone: f.zone, tier: f.tier });
    const auto = a && f && a.actionHrid === f.zone ? zones.find((z) => z.zone === f.zone && z.tier === f.tier) : zones[0];
    const at = zones.find((z) => z.zone + '|' + z.tier === prefs.abilZone) || auto || null;
    return { loadout, zones, at };
  }

  // Everything that matters except levels: those creep up while you fight, and the gain per level hardly changes with them.
  const liftSignature = (place, setup) => signature([place.loadout, place.at, Object.assign({}, setup.player, { abilities: setup.player.abilities.map((a) => a && [a.hrid, a.triggers]) }, Object.fromEntries(COMBAT_SKILLS.map((k) => [k + 'Level', 0])))]);
  const liftLevels = (pl) => Object.fromEntries([...COMBAT_SKILLS.map((k) => [k, pl[k + 'Level']]), ...pl.abilities.filter(Boolean).map((a) => [a.hrid, a.level])]);

  function startLift() {
    refreshFromPage();
    const place = liftPlace();
    const setup = combatInput(place.loadout);
    if (setup.error || !place.at) { lift.error = setup.error || 'Find your best zone first.'; return; }
    const top = (gameData.levelExperienceTable || []).length - 1;
    const buffs = combatBuffs(player.buffs);
    const mine = setup.player.abilities.filter((a) => a && top > a.level);
    const steps = Object.fromEntries(mine.map((a) => [a.hrid, Math.min(LIFT.step, top - a.level)]));
    const jobs = [];
    const job = (id, pl) => jobs.push({ id, zone: place.at.zone, tier: place.at.tier, player: pl, buffs });
    for (let run = 0; run < LIFT.runs; run++) {
      job('base#' + run, setup.player);
      job('base#' + (run + LIFT.runs), setup.player);
      for (const a of mine) job(a.hrid + '#' + run, Object.assign({}, setup.player, { abilities: setup.player.abilities.map((x) => (x === a ? Object.assign({}, a, { level: a.level + steps[a.hrid] }) : x)) }));
    }
    lift.sig = liftSignature(place, setup);
    lift.meta = { steps, levels: liftLevels(setup.player) };
    launch(lift, 'compare', { hours: LIFT.hours }, 'jobs', jobs, (row) => { const { id, tier, total, used, kills, loot } = row; lift.rows[id] = { tier, total, used, kills, loot }; });
  }

  function startLab() {
    refreshFromPage();
    const { jobs } = labJobs();
    if (!jobs.length) { lab.error = 'Choose a loadout for each monster in the Automation tab first.'; return; }
    lab.sig = labSignature();
    launch(lab, 'rooms', labCommon(), 'jobs', jobs,
      (row) => { lab.rows[slugOf(row.monster)] = row; });
  }

  // The level the skip setting compares monsters with: combat level plus what the coffee crate adds.
  function combatGate() {
    const levels = Object.assign({}, player.levels);
    let flat = 0;
    for (const c of labSetup().crates) {
      for (const b of (gameData.labyrinthCrateDetailMap || {})[c] || []) {
        const k = slugOf(b.typeHrid);
        const m = /^(\w+)_level$/.exec(k);
        if (k === 'combat_level' || k === 'action_level') flat += buffAmount(b);
        else if (m && COMBAT_SKILLS.includes(m[1])) levels['/skills/' + m[1]] = (levels['/skills/' + m[1]] || 1) + buffAmount(b);
      }
    }
    return Math.floor(combatLevel(levels) + flat);
  }

  /* Clear chance of the monster rooms on the map. These are simulated by themselves, at their exact level. */
  const mapRooms = { rows: {}, want: {}, running: false, stop: null }; // rows: 'slug|level' -> { chance, sig }
  const roomSetup = (slug) => cached('room|' + slug, () => {
    const l = roomLoadout(slug);
    const setup = l ? combatInput(String(l.id)) : { error: 'none' };
    return setup.error ? null : { player: setup.player, sig: signature([setup.player, labBuffs(), labSetup().crates]) };
  });

  function roomChance(slug, level) {
    const setup = roomSetup(slug);
    if (!setup) return '?'; // no loadout chosen for this monster
    const key = slug + '|' + level;
    const row = mapRooms.rows[key];
    if (!row || row.sig !== setup.sig) mapRooms.want[key] = { key, monster: '/monsters/' + slug, level, player: setup.player, sig: setup.sig };
    return row ? row.chance : '\u2026';
  }

  function startRooms() {
    const jobs = Object.values(mapRooms.want);
    mapRooms.want = {};
    if (mapRooms.running || !jobs.length) return;
    const sigs = Object.fromEntries(jobs.map((j) => [j.key, j.sig]));
    if (Object.keys(mapRooms.rows).length > 400) mapRooms.rows = {};
    mapRooms.running = true;
    const { buffs, crates } = labCommon();
    const who = player.id;
    mapRooms.stop = runEngine('chances', { jobs: jobs.map(({ key, monster, level, player: p }) => ({ key, monster, level, player: p })), buffs, crates, fights: 300 }, (m) => {
      if (!m.row || who !== player.id) return;
      mapRooms.rows[m.row.key] = { chance: m.row.chance, sig: sigs[m.row.key] };
      schedule();
    }, (error) => {
      mapRooms.running = false;
      mapRooms.stop = null;
      // Do not keep trying what failed.
      if (error) for (const j of jobs) if (!mapRooms.rows[j.key] || mapRooms.rows[j.key].sig !== j.sig) mapRooms.rows[j.key] = { chance: '?', sig: j.sig };
      schedule();
    });
  }

  /* What to fill in for each room: skip when the room is this many levels above yours. */
  function labAdvice() {
    const target = prefs.labTarget;
    const rows = [];
    for (const slug of SKILLS) {
      const s = labSkillOf(slug);
      const max = labMaxLevel(s, target);
      rows.push({ slug, name: cap(slug), combat: false, success: s.success, double: s.double, max, gate: s.gate, want: max - Math.floor(s.gate) + 1, now: Number(player.setting['labyrinthSkip' + pascal(slug)]) });
    }
    const gate = combatGate();
    for (const m of labMonsters()) {
      const slug = slugOf(m);
      const r = lab.rows[slug];
      rows.push({
        slug, name: (gameData.combatMonsterDetailMap[m] || {}).name || slug, combat: true, max: r ? r.level : null, floor: r && r.floor, gate,
        want: r ? r.level - gate + 1 : null, now: Number(player.setting['labyrinthSkip' + pascal(slug)]), loadout: (roomLoadout(slug) || {}).name || '',
      });
    }
    for (const r of rows) if (!Number.isFinite(r.now)) r.now = null;
    return rows;
  }

  /* =====================================================================
     4. Showing it in the game
     ===================================================================== */

  const VERSION = '2.1.0';
  const SKILL_TYPES = SKILLS.map((s) => '/action_types/' + s);
  const view = { open: false, row: null, item: null, slot: null, opts: false, about: false, note: '', linkNote: '' };

  const CSS = `
  .mwc,.mwc *{box-sizing:border-box}
  .mwc{--bg:#15161f;--card:#2a2c42;--card2:#34375200;--line:#3f4365;--blue:#4357af;--lav:#aab6f0;--text:#ececf2;--mute:#b3b8d3;--mint:#4fd6b2;--gold:#ffb347;--red:#ff8f87;color:var(--text);font-family:inherit;font-size:14px;line-height:1.4;text-align:left}
  .mwc button,.mwc select{font:inherit;color:inherit;touch-action:manipulation}
  .mwc button{cursor:pointer}
  .mwc button:focus-visible,.mwc select:focus-visible{outline:2px solid var(--gold);outline-offset:1px}
  .mwc b{font-weight:600}
  .mwc .num{font-variant-numeric:tabular-nums;white-space:nowrap}
  .mwc .up{color:var(--mint)}.mwc .down{color:var(--red)}.mwc .gold{color:var(--gold)}.mwc .mute{color:var(--mute)}.mwc .lav{color:var(--lav)}
  .mwc small{font-size:12px;color:var(--mute)}
  .mwc p{margin:0 0 8px}

  .mwc-panel{position:fixed;left:0;right:0;bottom:0;top:0;z-index:9000;display:flex;flex-direction:column;background:var(--bg)}
  @media(min-width:720px){.mwc-panel{left:auto;width:460px;border-left:1px solid var(--line)}}
  .mwc-top{display:flex;align-items:center;gap:8px;padding:6px 6px 0 14px;flex:none}
  .mwc-top h2{margin:0;font-size:18px;font-weight:600;line-height:1.2}
  .mwc-top div{flex:1;min-width:0}
  .mwc-top small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .mwc-x{width:48px;height:48px;border:0;background:none;font-size:22px;line-height:1}
  .mwc-x svg{width:22px;height:22px;vertical-align:middle}
  .mwc-x[aria-pressed=true]{color:var(--mint)}
  .mwc-tabs{display:flex;gap:4px;padding:6px 12px 8px;border-bottom:1px solid var(--line);flex:none}
  .mwc-tabs:empty{padding:0 0 6px}
  .mwc-tabs button{flex:1 1 auto;min-width:0;min-height:44px;padding:0 6px;border:0;border-radius:6px;background:var(--card);font-weight:600}
  .mwc-tabs button[aria-selected=true]{background:var(--blue)}
  .mwc-main{display:flex;flex:none;border-top:1px solid var(--line);background:#1d1f2e;padding-bottom:env(safe-area-inset-bottom)}
  .mwc-main button{flex:1 1 0;min-width:0;min-height:56px;padding:6px 0 4px;border:0;border-top:3px solid transparent;background:none;color:var(--mute);font-size:12px;font-weight:600}
  .mwc-main svg{display:block;width:24px;height:24px;margin:0 auto 2px}
  .mwc-main button[aria-current=true]{color:var(--text);border-top-color:var(--mint)}
  .mwc .mwc-fold{display:flex;align-items:center;gap:10px;width:100%;min-height:44px;margin:0 0 10px;padding:4px 12px;border:1px solid var(--line);border-radius:6px;background:none;text-align:left}
  .mwc-fold>span{flex:1;min-width:0;font-size:13px;color:var(--mute)}
  .mwc-fold>b{flex:none;color:var(--lav)}
  .mwc-fold::after,.mwc-drop::after{content:"";flex:none;width:8px;height:8px;margin:-4px 4px 0;border:solid var(--lav);border-width:0 2px 2px 0;transform:rotate(45deg)}
  .mwc-fold[aria-expanded=true]::after{margin-top:4px;transform:rotate(225deg)}
  .mwc-fold[aria-expanded=true]{margin-bottom:6px}
  .mwc-about{margin-top:16px}
  .mwc-about .mwc-foot{margin:0 0 10px;font-size:13px}
  .mwc-asks{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-bottom:12px}
  .mwc-asks button{min-height:52px;padding:8px 12px;border:1px solid var(--line);border-radius:6px;background:var(--card);text-align:left;font-weight:600}
  .mwc .mwc-switch{display:flex;align-items:center;justify-content:space-between;gap:12px}
  .mwc-switch i{flex:none;position:relative;width:40px;height:24px;border-radius:12px;background:#4b4f6e}
  .mwc-switch i::after{content:"";position:absolute;left:3px;top:3px;width:18px;height:18px;border-radius:50%;background:#fff}
  .mwc-switch[aria-pressed=true] i{background:#1f9d7f}
  .mwc-switch[aria-pressed=true] i::after{left:19px}
  .mwc-flip{position:relative;padding-right:30px!important}
  .mwc-flip::after{content:"\\21C4";position:absolute;right:10px;top:50%;transform:translateY(-50%);color:var(--lav)}
  .mwc-body>.mwc-card{max-width:none;margin:0}
  .mwc-body{flex:1;overflow-y:auto;overscroll-behavior:contain;padding:12px 12px 32px}
  .mwc-body h3{margin:20px 0 8px;font-size:16px;font-weight:600;color:var(--lav)}
  .mwc-body h3:first-child{margin-top:0}

  .mwc-row{display:block;width:100%;margin:0 0 6px;padding:10px 12px;border:0;border-radius:6px;background:var(--card);text-align:left}
  div.mwc-row{cursor:default}
  .mwc-line{display:flex;justify-content:space-between;align-items:baseline;gap:10px}
  .mwc-line>:first-child{min-width:0}
  .mwc-row small{display:block}
  .mwc-row[aria-expanded=true]{border-radius:6px 6px 0 0;margin-bottom:0}
  .mwc-more{margin:0 0 6px;padding:4px 12px 12px;border-radius:0 0 6px 6px;background:var(--card)}
  .mwc-dot::before{content:"";display:inline-block;width:8px;height:8px;margin-right:8px;border-radius:50%;background:var(--mute);vertical-align:1px}
  .mwc-dot.act::before{background:var(--gold)}.mwc-dot.good::before{background:var(--mint)}
  .mwc-row small.in{padding-left:16px}

  .mwc-tidy #mwi-ga-errors:not([open]),.mwc-front #mwi-ga-errors{display:none!important}
  .mwc-ico{flex:none;width:32px;height:32px}
  .mwc-ico.small{width:22px;height:22px;vertical-align:-5px}
  .mwc-item{display:flex;margin:0 0 6px;border-radius:6px;background:var(--card);overflow:hidden}
  .mwc-item.open{margin-bottom:0;border-radius:6px 6px 0 0}
  .mwc-item>.mwc-row{flex:1;min-width:0;display:flex;align-items:center;gap:10px;margin:0;background:none}
  .mwc-item>.mwc-row>span{flex:1;min-width:0}
  .mwc button.mwc-go{flex:none;min-width:56px;min-height:44px;padding:0 8px;border:0;border-left:1px solid var(--line);background:none;color:var(--lav);font-size:12px;font-weight:600}
  .mwc td .mwc-go{margin:-5px 0;border:0;min-width:0;padding:0 0 0 10px}
  .mwc-item+.mwc-more td{vertical-align:middle}
  .mwc-chips{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0}
  .mwc-chips span{display:flex;align-items:center;gap:6px;padding:4px 8px 4px 6px;border:1px solid var(--line);border-radius:6px;font-size:13px}
  .mwc-chips span.new{border-color:var(--gold)}
  .mwc-when{margin:8px 0;padding-left:10px;border-left:2px solid var(--line)}
  .mwc-when b{display:flex;align-items:center;gap:6px}
  .mwc-when small{display:block}
  .mwc-two{display:grid;grid-template-columns:1fr 1fr;margin:0 0 12px;border:1px solid var(--line);border-radius:6px;overflow:hidden}
  .mwc-two button{min-height:44px;border:0;background:var(--card);font-weight:600}
  .mwc-two button[aria-pressed=true]{background:var(--blue)}

  .mwc-two.three{grid-template-columns:1fr 1fr 1fr}
  .mwc-item>.mwc-row>span>small.lav{color:var(--lav);font-weight:600}

  .mwc-set{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin:0 0 10px}
  .mwc-set>.wide{grid-column:1/-1}
  .mwc-set button,.mwc-set select,.mwc-btn{width:100%;min-height:44px;padding:4px 10px;border:1px solid var(--line);border-radius:6px;background:var(--card);text-align:left}
  .mwc-set select{font-size:16px;color-scheme:dark}
  .mwc-set button small{display:block}
  .mwc-btn{display:block;margin:0 0 10px;text-align:center;font-weight:600}
  .mwc-btn.main{border-color:var(--blue);background:var(--blue)}
  .mwc table{width:100%;border-collapse:collapse;font-size:13px}
  .mwc td,.mwc th{padding:5px 0;border-top:1px solid var(--line);vertical-align:top;text-align:left;font-weight:400}
  .mwc th{border-top:0;color:var(--mute);font-size:12px}
  .mwc tr>*+*{padding-left:10px;text-align:right}
  .mwc-price{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:4px 0 8px}
  .mwc-price b,.mwc-price span{display:block;font-size:17px}
  .mwc-foot{margin:10px 0 0;font-size:12px;color:var(--mute)}
  .mwc-warn{margin:0 0 8px;color:var(--gold);font-size:13px}
  .mwc-bar{height:6px;margin:0 0 10px;border-radius:3px;background:var(--card);overflow:hidden}
  .mwc-bar i{display:block;height:100%;background:var(--mint)}

  .mwc-nav{position:relative;display:flex;align-items:center;gap:8px;width:100%;min-height:44px;padding:4px 10px;border:0;background:none;font-size:15px;white-space:nowrap;overflow:hidden}
  .mwc-nav svg{flex:none;width:26px;height:26px}
  .mwc-nav.slim{justify-content:center;padding:4px 0}
  .mwc-nav.slim span{display:none}
  .mwc-nav i{position:absolute;right:0;top:2px;min-width:16px;height:16px;padding:0 4px;border-radius:8px;background:var(--gold);color:#1b1300;font:700 11px/16px system-ui,sans-serif;text-align:center}
  .mwc-nav:not(.slim) i{position:static;margin-left:auto}
  .mwc-float i{right:-2px;top:-4px}
  .mwc-float{position:fixed;right:8px;bottom:96px;z-index:8999;width:48px;min-height:48px;border-radius:24px;background:#4357af;justify-content:center;padding:0;overflow:visible}

  .mwc-tile{position:absolute;left:2px;right:2px;top:2px;z-index:2;pointer-events:none;display:flex;justify-content:center;background:none}
  .mwc-tile span{max-width:100%;padding:1px 5px;border-radius:4px;background:rgba(13,14,24,.88);font-size:11px;font-weight:700;line-height:1.35;white-space:nowrap;font-variant-numeric:tabular-nums}
  .mwc-tile.best span{outline:1px solid var(--gold)}
  .mwc-card{width:100%;max-width:440px;margin:8px auto;padding:8px 12px;border:1px solid var(--line);border-radius:6px;background:#20223a;font-size:13px}
  .mwc-big{font-size:20px;font-weight:700}
  .mwc-card .mwc-set{margin:8px 0}
  .mwc-link{min-height:44px;margin:0 -12px -8px 0;padding:0 12px;border:0;background:none;color:var(--lav)!important;font-weight:600!important}
  .mwc-market{flex:0 0 auto;max-width:none;max-height:45vh;overflow:auto;margin:4px 0}
  .mwc-guild,.mwc-swap{max-width:none}
  .mwc-guild{margin:4px 0 12px}
  .mwc-card select{width:100%;min-height:44px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--card);font-size:16px;color-scheme:dark}
  .mwc-card td{vertical-align:middle}
  .mwc-note{margin:4px 0 8px;font-size:13px;text-align:center}
  .mwc button.mwc-keep,button.mwc-keep{display:block;min-height:36px;margin:8px auto 0;padding:4px 16px;border:0;border-radius:4px;background:#4357af;color:#ececf2;font-family:inherit;font-weight:600;font-size:14px;cursor:pointer;touch-action:manipulation}
  .mwc-want{margin-right:6px;font-size:12px;font-weight:600;white-space:nowrap}
  .mwc-cell{position:absolute;left:0;right:0;bottom:1px;text-align:center;font-size:10px;font-weight:700;line-height:1.2;pointer-events:none;text-shadow:0 0 3px #000,0 0 3px #000}`;

  function addStyle() {
    if (document.getElementById('mwc-style') || !document.head) return;
    const s = document.createElement('style');
    s.id = 'mwc-style';
    s.textContent = CSS;
    document.head.appendChild(s);
  }

  /* ---------- small helpers ---------- */

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const itemName = (hrid) => (gameData && (gameData.itemDetailMap[hrid] || {}).name) || slugOf(hrid).split('_').map(cap).join(' ');
  const gearName = (hrid, enh) => itemName(hrid) + (enh ? ' +' + enh : '');
  const full = (n) => Math.round(n).toLocaleString('en-US');
  const tone = (v) => (v == null ? 'mute' : v < 0 ? 'down' : 'up');
  const signed = (v) => (v > 0 ? '+' : '') + fmt(v);
  const pct = (x) => (x > 0 ? '+' : x < 0 ? '\u2212' : '') + Math.abs(x * 100).toFixed(Math.abs(x) < 0.1 ? 1 : 0) + '%';
  const share = (x) => Math.round(x * 100) + '%';
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');
  const listNames = (list) => {
    const names = [...new Set(list.map((x) => itemName(x.hrid)))];
    return names.slice(0, 4).join(', ') + (names.length > 4 ? ' and ' + (names.length - 4) + ' more' : '');
  };
  // "14:05", "Mon 14:05" or "3 Jan 14:05"
  function clock(ms) {
    const d = new Date(ms);
    const days = Math.abs(ms - Date.now()) / 864e5;
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
    if (d.toDateString() === new Date().toDateString()) return time;
    return (days < 6.5 ? d.toLocaleDateString('en-GB', { weekday: 'short' }) : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })) + ' ' + time;
  }
  function longTime(hours) {
    if (hours > 24 * 730) return Math.round(hours / 8766) + ' years';
    if (hours > 24 * 60) return Math.round(hours / 730) + ' months';
    return fmtTime(hours);
  }

  const button = (act, html, cls, extra) => `<button type="button" class="${cls || ''}" data-mwc="${act}"${extra || ''}>${html}</button>`;
  const toggle = (act, title, value, cls) => button(act, `<small>${esc(title)}</small><b>${esc(value)}</b>`, 'mwc-flip ' + (cls || ''));
  const onOff = (key, title) => button(key, `<b>${esc(title)}</b><i></i>`, 'mwc-switch wide', ` aria-pressed="${Boolean(prefs[key])}"`);
  // Settings of a page on one line; they open with a tap. say = the current choices in words.
  const options = (say, controls) => button('opts', `<span>${esc(cap(say.filter(Boolean).join(', ')))}</span><b>Change</b>`, 'mwc-fold', ` aria-expanded="${view.opts}"`) + (view.opts ? `<div class="mwc-set">${controls}</div>` : '');
  const sayBuy = () => (prefs.buy === 'order' ? 'buy with orders' : 'buy instantly');
  const saySell = () => (prefs.sell === 'order' ? 'sell with listings' : 'sell instantly');
  const tradeOptions = () => (iron() ? '' : options([sayBuy(), saySell()], tradeToggles()));
  // The explanation under a page, folded so the answers stay in view.
  const about = (...lines) => `<div class="mwc-about">${button('about', '<span>How this is worked out</span>', 'mwc-fold', ` aria-expanded="${view.about}"`)}${view.about ? lines.filter(Boolean).map((t) => `<p class="mwc-foot">${t}</p>`).join('') : ''}</div>`;
  const option = (v, t, now) => `<option value="${esc(v)}"${String(v) === String(now) ? ' selected' : ''}>${esc(t)}</option>`;
  const select = (key, label, options, cls) => `<select data-mwc-pick="${key}" aria-label="${esc(label)}" class="${cls || ''}">${options}</select>`;
  const tradeToggles = () => toggle('buy', 'Buying', prefs.buy === 'order' ? 'With buy orders' : 'Instantly') + toggle('sell', 'Selling', prefs.sell === 'order' ? 'With listings' : 'Instantly');

  /* Pictures come from the game's own icon files, found through any icon on the page. */
  const sprites = store.get('sprites', {});
  function spriteOf(kind) {
    const use = document.querySelector(`use[href*="${kind}_sprite"]`);
    let url = use && use.getAttribute('href').split('#')[0];
    if (!url && !sprites[kind + 'Seen']) url = (performance.getEntriesByType('resource').find((r) => r.name.includes(kind + '_sprite')) || {}).name;
    if (url && sprites[kind] !== url) { sprites[kind] = url; store.set('sprites', { items: sprites.items, abilities: sprites.abilities }); }
    if (url) sprites[kind + 'Seen'] = true;
    return sprites[kind] || '';
  }
  function icon(hrid, cls) {
    const url = spriteOf(hrid.startsWith('/abilities/') ? 'abilities' : 'items');
    return url ? `<svg class="mwc-ico ${cls || ''}" aria-hidden="true"><use href="${esc(url)}#${esc(slugOf(hrid))}"></use></svg>` : '';
  }
  // A button that opens the item's listings in the game, as its own View Marketplace does.
  const goButton = (hrid, enh, text) => (iron() || !gameCore() ? '' : button('goMarket', text || 'Market', 'mwc-go', ` data-id="${esc(hrid + '::' + (enh || 0))}" aria-label="Open ${esc(gearName(hrid, enh))} on the market"`));

  const drawn = new WeakMap(); // element -> html last written, so the page is only touched on real changes
  let alive = new Set(); // what was drawn in this pass; everything else of ours is removed afterwards
  function write(el, html) {
    alive.add(el);
    if (drawn.get(el) === html) return;
    const active = document.activeElement;
    const inside = active && el.contains(active);
    if (inside && active.tagName === 'SELECT') return; // redrawing would close an open dropdown
    const again = inside && active.dataset.mwc ? [active.dataset.mwc, active.dataset.id] : null;
    el.innerHTML = html;
    drawn.set(el, html);
    if (!again) return;
    const b = [...el.querySelectorAll('[data-mwc]')].find((x) => x.dataset.mwc === again[0] && x.dataset.id === again[1]);
    if (b) b.focus({ preventScroll: true });
  }

  /* ---------- pieces used in more than one place ---------- */

  function breakdown(r) {
    let h = '<table><tbody>';
    for (const l of r.lines) {
      h += `<tr><td>${esc(itemName(l.hrid))}${l.kind === 'drink' ? ' (drink)' : ''}</td><td class="num">${fmt(l.count)}/h</td><td class="num ${tone(l.value)}">${l.value == null ? '?' : signed(l.value)}</td></tr>`;
    }
    h += '</tbody></table>';
    const zero = r.notes.filter((m) => m.why === 'nosell');
    return h + `<p class="mwc-foot">${r.seconds.toFixed(2)}s per action, ${(r.efficiency * 100).toFixed(1)}% efficiency${r.success != null ? `, ${share(r.success)} success` : ''}, ${fmt(r.perHour)} actions/h. `
      + `Sales are after ${MARKET_TAX * 100}% tax.${zero.length ? ` Counted as 0, no buyers: ${esc(listNames(zero))}.` : ''}</p>`;
  }

  function priceWarnings(r) {
    const by = (list, why) => list.filter((m) => m.why === why);
    let h = '';
    if (by(r.missing, 'nobuy').length) h += `<p class="mwc-warn">No market price to buy: ${esc(listNames(by(r.missing, 'nobuy')))}</p>`;
    if (by(r.missing, 'nosell').length) h += `<p class="mwc-warn">Nobody is buying: ${esc(listNames(by(r.missing, 'nosell')))}</p>`;
    if (by(r.notes, 'approx').length) h += `<p class="mwc-warn">Few listings, so the price is a guess: ${esc(listNames(by(r.notes, 'approx')))}</p>`;
    return h;
  }

  // Where the gear and drinks in a calculation come from.
  function setupText(type) {
    const l = contextFor(type).loadout;
    return l ? `your ${esc(l.name || cap(slugOf(type)))} loadout` : 'what you are wearing now';
  }

  function thinText(r) {
    if (!(r.share >= THIN)) return '';
    const much = r.share > 10 ? 'far more than' : r.share > 1 ? Number(r.share.toFixed(1)) + ' times' : share(r.share) + ' of';
    return r.tight === 'buy' ? `Needs ${much} what is on offer per hour.` : `Makes ${much} what is traded per hour.`;
  }

  // The best XP per hour, for characters without a market.
  const xpList = () => cached('xpList', () => Object.values(gameData.actionDetailMap).map((a) => profitOf(a.hrid)).filter((r) => r && r.canDo && r.xpPerHour > 0).sort((a, b) => b.xpPerHour - a.xpPerHour));

  function levelText(type, xpPerHour) {
    const hrid = '/skills/' + slugOf(type);
    const table = gameData.levelExperienceTable;
    const next = table && table[(player.levels[hrid] || 0) + 1];
    const xp = player.xp[hrid];
    if (!next || xp == null || !(xpPerHour > 0) || next <= xp) return '';
    return `Level ${player.levels[hrid] + 1} in ${longTime((next - xp) / xpPerHour)}`;
  }

  const MOODS = { high: ['up', 'high price, good for selling'], normal: ['mute', 'normal price'], low: ['gold', 'low price, good for buying'], falling: ['down', 'low, and may fall further'], unknown: ['mute', 'little price history'] };

  function moodText(r) {
    if (r.mood === 'unknown') return r.loading ? 'Loading past prices.' : 'There are not enough past prices yet to judge the moment.';
    const versus = `The price is ${pct(r.diff)} against the average of the last ${r.span === 24 ? '24 hours' : '3 days'}. `;
    if (r.mood === 'high') return versus + 'In the past, prices this far above average fell more often than they rose. Good for selling; when buying, waiting often pays.';
    if (r.isNew) return versus + 'This item is new and most new items are still losing value. Sell soon, and only buy what you need now.';
    if (r.mood === 'low') return versus + 'In the past, prices this low went up a little more often than down. Fine for buying; when selling, waiting is fine too.';
    return versus + 'No strong reason to rush or to wait.';
  }

  const spare = (hrid) => Math.max(0, ((player.stacks[hrid + '::0'] || {}).count || 0) - prefs.keep);

  // Other things to do with one of an item, best first. value is per item, compared with selling it.
  function otherUses(hrid) {
    return cached('uses|' + hrid, () => {
      const out = [];
      const ctx = contextFor(ALCHEMY);
      for (const kind in ALCHEMY_KINDS) {
        const r = bestAlchemy(ctx, kind, hrid);
        if (r && r.perItem != null) out.push({ what: cap(kind), value: r.perItem, perHour: r.itemsPerHour, r });
      }
      const to = processingMap(gameData)[hrid];
      const act = to && Object.values(gameData.actionDetailMap).find((a) => a.function === '/action_functions/production' && (a.outputItems || []).some((o) => o.itemHrid === to.itemHrid) && !a.upgradeItemHrid);
      const r = act && profitOf(act.hrid);
      if (r && r.canDo && r.profitPerHour != null) {
        const input = r.lines.find((l) => l.kind === 'input' && l.hrid === hrid);
        if (input) out.push({ what: 'Make ' + itemName(to.itemHrid), value: r.profitPerHour / input.count + (buyPrice(baseContext(), hrid).value || 0), perHour: input.count, r });
      }
      return out.filter((x) => x.value > 0).sort((a, b) => b.value - a.value);
    });
  }

  // The cheapest way to make an item yourself, per piece, with what you would save per hour of work.
  function makeCost(hrid, price) {
    return cached('make|' + hrid + '|' + price, () => {
      let best = null;
      for (const a of Object.values(gameData.actionDetailMap)) {
        if (a.function !== '/action_functions/production' || !(a.outputItems || []).some((o) => o.itemHrid === hrid)) continue;
        const r = profitOf(a.hrid);
        const out = r && r.canDo && r.lines.find((l) => l.kind === 'output' && l.hrid === hrid);
        if (!out || r.lines.some((l) => l.value == null && l.kind !== 'bonus')) continue;
        const sum = (test) => r.lines.filter(test).reduce((s, l) => s + (l.value || 0), 0);
        const costs = -sum((l) => l.value < 0);
        // Saved per hour: what buying them would cost, plus the extras this drops, minus the materials.
        const saved = price * out.count + sum((l) => l !== out && l.value > 0) - costs;
        if (!best || saved > best.saved) best = { cost: costs / out.count, saved, hrid: a.hrid };
      }
      return best;
    });
  }

  function buyHtml(hrid, r) {
    const less = r.ask ? 1 - r.buy / r.ask : 0;
    let h = `<p><b>Buy at:</b> ${esc(r.buyWhy)}${less > 0.0005 ? ` That is ${share(less) === '0%' ? 'under 1%' : share(less)} cheaper than buying instantly.` : ''}`
      + (r.perHour >= 2 ? ` At the current trade, about ${fmt(r.perHour / 2)} an hour go to the highest buyer.` : ' This item is barely traded, so it can take long to fill.') + '</p>';
    if (r.wait) h += '<p><b>Wait for:</b> in past data, about 1 in 4 prices this far down were reached within 12 hours.</p>';
    const make = makeCost(hrid, r.buy);
    if (!make) return h;
    const each = `<p><b>Making it yourself</b> costs about ${full(Math.round(make.cost))} each in materials`;
    if (make.saved <= 0) return h + each + ', so buying is cheaper.</p>';
    const best = moneyList().find((x) => x.share < THIN);
    const slow = best && best.hrid !== make.hrid && best.profitPerHour > make.saved * 1.05;
    return h + each + `. Counting the extras it drops, that saves ${fmt(make.saved)} per hour of work`
      + (slow ? `. ${esc(best.name)} earns more (${fmt(best.profitPerHour)}/h), so buying is the better use of your time.</p>` : '.</p>');
  }

  function adviceHtml(hrid, r, open) {
    const count = spare(hrid);
    let h = `<div class="mwc-price num"><div><small>Sell at</small><b class="up">${full(r.sell)}</b></div>`
      + `<div><small>Sell instantly</small><span>${r.bid ? full(r.bid) : 'no buyers'}</span></div>`
      + `<div><small>Gamble on</small><span>${r.hold ? full(r.hold) : '\u2013'}</span></div>`
      + `<div><small>Buy at</small><b class="lav">${r.buy ? full(r.buy) : '\u2013'}</b></div>`
      + `<div><small>Buy instantly</small><span>${r.ask ? full(r.ask) : 'none for sale'}</span></div>`
      + `<div><small>Wait for</small><span>${r.wait ? full(r.wait) : '\u2013'}</span></div></div>`;
    if (!open) return h;
    const eta = hoursToSell(r, count);
    h += `<p>${esc(moodText(r))}</p><p><b>Sell at:</b> ${esc(r.why)} You get ${full(r.net)} each after tax`
      + (count ? `, or ${fmt(r.net * count)} for your ${full(count)}` : '') + '.'
      + (eta != null && count ? ` At the current trade that takes about ${longTime(Math.max(eta, 1 / 6))}.` : '') + '</p>';
    if (r.hold) h += '<p><b>Gamble on:</b> in past data, about 3 in 10 prices this far up were reached within 12 hours.</p>';
    if (r.buy) h += buyHtml(hrid, r);
    const uses = otherUses(hrid).filter((u) => u.value > r.net * 1.05).slice(0, 2);
    const best = uses.length && moneyList().find((x) => x.share < THIN);
    for (const u of uses) {
      // More per item is only better if it is also a good use of your time.
      const slow = best && best.profitPerHour > u.r.profitPerHour * 1.05 && best.hrid !== u.r.hrid;
      h += `<p><b>${esc(u.what)}</b> makes about ${full(u.value)} each instead`
        + (count ? `, and all of them would take ${longTime(count / u.perHour)}` : '') + `. That earns ${fmt(u.r.profitPerHour)}/h on top of selling`
        + (slow ? `, less than ${esc(best.name)} (${fmt(best.profitPerHour)}/h), so selling is the better use of your time.</p>` : '.</p>');
    }
    return h + `<p class="mwc-foot">Last 24 hours: ${fmt(r.low)} to ${fmt(r.high)}. ${fmt(r.perHour)} traded per hour.`
      + (r.sinceStart != null ? ` Since release: ${pct(r.sinceStart)}.` : '')
      + ` Prices: ${r.live ? 'live' : esc(clock(r.at * 1000))}.${r.noHistory ? ' Price history could not be loaded.' : ''}</p>`;
  }

  /* ---------- the guild's own trial script ----------
     Some guilds have a script that hands out the weekly trials. It stays a separate install that updates itself,
     and none of its code is in here. This only reads the assignment, version and upload times it keeps in this
     browser. Its login tokens are never read and nothing is sent to its server. */

  const PARTNER_CHECKED = '1.21.2'; // the newest version this was checked with
  const PARTNER_STORE = 'mwiGuildAssistantCompat:mwiGuildAssistant';
  const WEEK_MS = 7 * 864e5;

  function partnerRead(name, own) {
    const mine = own ? `:${(player.guild || {}).id}:${player.id}` : '';
    try { return JSON.parse(localStorage.getItem(PARTNER_STORE + name + mine)); } catch (e) { return null; }
  }

  // Which of the first two parts changed says how much to expect: 1.21 to 1.22 can add things, 1.21.2 to 1.21.3 fixes them.
  function versionStep(now, checked) {
    const a = String(now).split('.').map(Number);
    const b = String(checked).split('.').map(Number);
    for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0) ? (i < 2 ? 'big' : 'small') : '';
    return '';
  }

  /* What the saved assignment says about you.
     state: 'ok', 'none' (nothing for this week yet) or 'unreadable' (the format is not what this expects). */
  function readPlan(saved, me, now) {
    let c = saved;
    try { if (typeof c === 'string') c = JSON.parse(c); } catch (e) { return { state: 'unreadable' }; }
    if (c == null) return { state: 'none' };
    const a = c.assignment;
    const week = a && Date.parse(a.weeklyCycleKey + 'T00:00:00+08:00');
    if (!(week > 0) || !Array.isArray(a.skillingTrials) || !Array.isArray(a.combatTrials)) return { state: 'unreadable' };
    if (a.strategyStarted !== true || now < week || now >= week + WEEK_MS) return { state: 'none' };

    const same = (m) => {
      const id = m && (m.characterId != null ? m.characterId : m.id);
      return id != null ? String(id) === String(me.id) : Boolean(m) && String(m.name || m.characterName).toLowerCase() === String(me.name).toLowerCase();
    };
    const life = a.skillingTrials.find((t) => (t.assignments || []).some(same));
    const fight = a.combatTrials.find((t) => (t.members || []).some(same));
    const spare = fight ? null : [...(a.combatReserves || []), ...(a.combatReservePool || [])].find(same) || null;
    const who = fight ? fight.members.find(same) : spare;
    const spareFor = spare && (spare.recommendedTrialHrid || spare.trialHrid);
    const abilities = ((who && who.simulatedAbilities) || []).filter((x) => x && x.abilityHrid).slice()
      .sort((x, y) => x.slot - y.slot).map((x) => x.abilityHrid);
    return { state: 'ok', skilling: life ? slugOf(life.trialHrid) : '', combat: fight ? slugOf(fight.trialHrid) : spareFor ? slugOf(spareFor) : '', spare: Boolean(spare), abilities, known: [...a.skillingTrials.flatMap((t) => t.assignments || []), ...a.combatTrials.flatMap((t) => t.members || [])].length };
  }

  // Everything about the guild script, read at most every few seconds.
  const partnerSeen = { at: 0, id: null, value: null };
  function partner() {
    if (Date.now() - partnerSeen.at < 4000 && partnerSeen.id === player.id) return partnerSeen.value;
    const box = document.getElementById('mwi-ga-errors');
    const version = partnerRead('LastRunningVersion');
    let value = null;
    if (box || version) {
      const news = box && box.querySelector('[data-check-update][data-update-available="true"]');
      const plan = readPlan(partnerRead('AssignmentCache', true), player, Date.now());
      value = {
        running: Boolean(box || document.getElementById('mwi-guild-assistant-style')), box,
        version: String(version || ''), step: version ? versionStep(version, PARTNER_CHECKED) : '',
        news: news ? { button: news, version: (/\d+(\.\d+)+/.exec(news.title || news.getAttribute('aria-label') || '') || [''])[0] } : null,
        plan, uploads: { gear: Date.parse(partnerRead('LifeUploadTime', true)), build: Date.parse(partnerRead('CombatUploadTime', true)) },
      };
    }
    Object.assign(partnerSeen, { at: Date.now(), id: player.id, value });
    return value;
  }

  const trialName = (slug) => cap(slug.replace(/_/g, ' '));
  const abilityName = (a) => ((gameData.abilityDetailMap || {})[a] || {}).name || cap(slugOf(a).replace(/_/g, ' '));
  const loadoutAbilities = (l) => Object.values((l && l.abilityMap) || {}).filter(Boolean);
  const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

  /* Compares the assignment with what you signed up for in the game. */
  function planCheck() {
    const g = partner();
    const t = trialInfo();
    if (!g || g.plan.state !== 'ok' || !t) return null;
    const p = g.plan;
    const l = t.combat ? player.loadouts[(player.member || {}).signedUpCombatLoadoutID] : null;
    const have = loadoutAbilities(l);
    const want = p.abilities;
    const wrong = [];
    if (p.skilling && t.skilling !== p.skilling) wrong.push('skilling');
    if (p.combat && !p.spare && t.combat !== p.combat) wrong.push('combat');
    return {
      p, t, wrong, loadout: l,
      missing: l && want.length ? want.filter((a) => !have.includes(a)) : [],
      extra: l && want.length ? have.filter((a) => !want.includes(a)) : [],
      fits: want.length ? Object.values(player.loadouts).filter((x) => sameSet(loadoutAbilities(x), want)).map((x) => x.name) : [],
    };
  }

  const list2 = (names) => names.join(', ').replace(/, ([^,]*)$/, ' and $1');

  // Lines for the Now page.
  function partnerTodo(add) {
    const g = partner();
    if (!g) return false;
    if (g.news) add('good', `Guild script ${g.news.version || 'update'} is out`.replace('update is out', 'has an update'), 'Update it under Guild, Trials.', 'trials');
    if (g.running && g.plan.state === 'unreadable') add('act', 'The guild script changed', 'The Companion can no longer read your assignment. Guild, Trials has a message to send to Claude.', 'trials');
    else if (g.running && g.step === 'big') add('info', `Guild script ${g.version} is new`, 'Your assignment still reads fine. Guild, Trials has a message for Claude, to add anything new.', 'trials');
    const c = planCheck();
    if (!c || c.t.over) return false;
    const when = c.t.at ? ` Trials start ${clock(c.t.at)}.` : '';
    if (c.wrong.length) add('act', `Sign up for ${list2(c.wrong.map((k) => trialName(c.p[k])))}`, `Your guild assigned you there.${when}`, 'trials');
    if (!c.wrong.includes('combat') && (c.missing.length || c.extra.length)) add('act', `Wrong abilities in ${c.loadout.name}`, `That is the loadout you signed up with.${when}`, 'trials');
    return true;
  }

  // Text for a chat with Claude: versions and field names, no names or numbers of anyone.
  function partnerReport() {
    const g = partner();
    let a = partnerRead('AssignmentCache', true);
    try { if (typeof a === 'string') a = JSON.parse(a); } catch (e) { a = null; }
    a = (a && a.assignment) || {};
    const keys = (x) => (x && typeof x === 'object' ? Object.keys(x).filter((k) => /^[a-z]\w*$/i.test(k)).sort() : typeof x);
    const first = (x) => (Array.isArray(x) ? x[0] : null);
    const life = first(a.skillingTrials), fight = first(a.combatTrials);
    return `The guild trial script is now at ${g.version || 'an unknown version'}; the Companion was last checked with ${PARTNER_CHECKED}. Please compare them and update the Companion where needed. I will attach the new script.\n\n`
      + JSON.stringify({ companion: VERSION, reading: g.plan.state, assignment: keys(a), skillingTrial: keys(life), skillingMember: keys(first(life && life.assignments)), combatTrial: keys(fight), combatMember: keys(first(fight && fight.members)), ability: keys(first((first(fight && fight.members) || {}).simulatedAbilities)) }, null, 1);
  }

  function trialsTab() {
    const g = partner();
    if (!g) return '<p>No guild script found on this page.</p>';
    if (!g.running) return '<p class="mwc-warn">The guild script is not running on this page. Check that it is switched on in Tampermonkey, then reload the game.</p>';
    const t = trialInfo();
    const c = planCheck();
    let h = '';
    if (g.news) h += `<div class="mwc-row"><b class="gold">Version ${esc(g.news.version || '')} of the guild script is out</b><small>The button opens Tampermonkey's install page. The game reloads when you come back.</small></div>` + button('partnerUpdate', 'Update the guild script', 'mwc-btn main');

    h += '<h3>Your trials this week</h3>';
    if (t && t.at) h += `<p>${t.over ? 'This week\'s trials are over.' : `Trials start ${esc(clock(t.at))}.`}</p>`;
    if (g.plan.state === 'none') h += '<p>Your guild has not published an assignment for this week yet.</p>';
    else if (g.plan.state === 'unreadable') h += '<p class="mwc-warn">The guild script now saves the assignment in a way the Companion does not know. Its own panel still works. Send the message below to Claude to fix this.</p>';
    else if (c) {
      const row = (kind, title) => {
        const want = c.p[kind], got = c.t[kind];
        const bad = c.wrong.includes(kind) && !c.t.over;
        const sub = !want ? (got ? `You signed up for ${trialName(got)}.` : '') : got === want ? 'You are signed up.' : got ? `You signed up for ${trialName(got)} instead.` : 'You are not signed up.';
        const label = want ? trialName(want) + (kind === 'combat' && c.p.spare ? ' (reserve)' : '') : kind === 'combat' && c.p.spare ? 'Reserve' : 'Not assigned';
        return `<div class="mwc-row"><span class="mwc-line"><span class="mute">${title}</span><b class="${!want ? 'mute' : got === want ? 'up' : bad ? 'gold' : ''}">${esc(label)}</b></span>${sub ? `<small>${esc(sub)}</small>` : ''}</div>`;
      };
      h += row('skilling', 'Skilling') + row('combat', 'Combat');
      if (c.p.abilities.length) {
        const checked = Boolean(c.loadout);
        h += `<div class="mwc-row"><b>Abilities to bring</b><div class="mwc-chips">${c.p.abilities.map((a, i) => `<span class="${c.missing.includes(a) ? 'new' : ''}">${i + 1} ${icon(a, 'small')}${esc(abilityName(a))}</span>`).join('')}</div>`;
        if (checked && !c.missing.length && !c.extra.length) h += `<small class="up">${esc(c.loadout.name)}, the loadout you signed up with, has these.</small>`;
        else if (checked) h += `<small class="gold">${esc(c.loadout.name)}, the loadout you signed up with, ${esc([c.missing.length && 'misses ' + list2(c.missing.map(abilityName)), c.extra.length && 'has ' + list2(c.extra.map(abilityName)) + ' instead'].filter(Boolean).join(' and '))}.</small>`;
        if (c.fits.length && !(checked && !c.missing.length && !c.extra.length)) h += `<small>You already have these in ${esc(list2(c.fits))}.</small>`;
        else if (!c.fits.length && !checked) h += '<small>None of your loadouts has exactly these.</small>';
        h += '</div>';
      }
    } else h += '<p>Your guild sign-up has not loaded yet. Open the Guild page once.</p>';

    if (g.box && !g.box.hidden) h += button('partnerOpen', 'Open the guild panel', 'mwc-btn');
    h += '<div class="mwc-set">' + onOff('partnerFloat', 'Floating guild button') + '</div>';

    h += '<h3>Guild script</h3>';
    const sent = (x) => (x > 0 ? clock(x) : 'not yet');
    h += `<p>Version ${esc(g.version || 'unknown')}. ${g.step ? `The Companion was last checked with ${PARTNER_CHECKED}${g.plan.state === 'unreadable' ? '.' : ', and still reads it fine.'}` : 'The Companion was checked with this version.'}</p>`
      + `<p class="mute">Last sent to your guild: skilling gear ${esc(sent(g.uploads.gear))}, trial build ${esc(sent(g.uploads.build))}.</p>`;
    if (g.step || g.plan.state === 'unreadable') h += button('partnerReport', 'Copy a message for Claude', 'mwc-btn') + (view.note ? `<p class="up">${esc(view.note)}</p>` : '');
    return h + '<p class="mwc-foot">The guild script is a separate install that updates itself. It sends your gear and builds to your guild\'s server; the Companion sends nothing and only shows the assignment that script saved here.</p>';
  }

  // With the floating button off, the guild panel only shows while it is open. It also makes way for the Companion.
  function drawPartner() {
    const off = !prefs.partnerFloat && Boolean(document.getElementById('mwi-ga-errors')) && Boolean(document.querySelector('.mwc-nav'));
    document.documentElement.classList.toggle('mwc-tidy', off);
    document.documentElement.classList.toggle('mwc-front', view.open);
  }

  function openPartner() {
    const g = partner();
    if (!g || !g.box) return;
    closePanel();
    g.box.open = true;
  }
  /* ---------- tab: Now ---------- */

  function trialInfo() {
    const g = player.guild;
    const m = player.member;
    const start = g && Date.parse(g.currentWeekStartAt);
    if (!m || !(start > 0)) return null;
    // Signups of an earlier week do not count.
    const current = Date.parse(m.signupWeekStartAt) >= start;
    const hour = Number(g.trialScheduleHourOffset);
    const at = hour >= 0 && g.trialScheduleHourOffset != null ? start + (72 + hour) * HOUR_MS : null; // trials run on the fourth day of the guild week
    return {
      skilling: current ? slugOf(m.signedUpSkillingTrialHrid) : '', combat: current ? slugOf(m.signedUpCombatTrialHrid) : '',
      at, over: at != null && Date.now() > at + 2 * HOUR_MS,
    };
  }

  function labEntries() {
    const i = player.info;
    const have = Number(i.labyrinthEntries);
    const cool = Number(i.labyrinthCooldownHours);
    if (!Number.isFinite(have)) return null;
    const last = Date.parse(i.lastLabyrinthTimestamp);
    let next = last > 0 && cool > 0 ? last + cool * HOUR_MS : null;
    let n = have;
    // The game only tells the count at login, so add what has come in since.
    while (next && next <= Date.now() && n < 5) { n++; next += cool * HOUR_MS; }
    return { have: n, next: n < 5 ? next : null, running: Boolean(player.lab && player.lab.isActive) };
  }

  function listingState() {
    const out = { collect: 0, under: [] };
    for (const l of Object.values(player.listings)) {
      if (l.unclaimedItemCount > 0 || l.unclaimedCoinCount > 0) out.collect++;
      if (!/active/.test(String(l.status)) || !(l.orderQuantity > l.filledQuantity)) continue;
      const best = rawPrice(baseContext(), l.itemHrid, l.isSell ? 'ask' : 'bid', l.enhancementLevel || 0);
      if (best && (l.isSell ? best < l.price : best > l.price)) out.under.push({ l, best });
    }
    return out;
  }

  const finishedTasks = () => Object.values(player.quests).filter((q) => /completed/.test(String(q.status)) || (q.goalCount > 0 && q.currentCount >= q.goalCount)).length;

  /* Everything worth knowing at this moment. level: 'act' (do something), 'good' (a chance), 'info'. */
  function todo() {
    const out = [];
    const add = (level, title, sub, go) => out.push({ level, title, sub, go });
    if (document.getElementById('mip-style') || document.getElementById('msp-style')) {
      add('act', 'Turn off the two older scripts', 'MWI Inline Profit and MWI Sell Price Advisor are built into this one, so their numbers now show twice.');
    }

    if (newVersion()) add('info', `Companion ${newVersion()} is out`, 'Tap to update.', 'settings');

    const list = queue();
    const cap20 = Number(player.info.offlineHourCap) || 0;
    if (!list.length) add('act', 'Nothing is queued', player.name + ' is idle.', 'money');
    else if (market) {
      const q = queueHours(list, contextFor, stock());
      const first = (gameData.actionDetailMap[list[0].actionHrid] || {}).name || 'Your queue';
      if (q.hours === Infinity) add('info', `${first} keeps running`, cap20 ? `Offline it stops after ${plural(cap20, 'hour')}.` : '');
      else if (q.exact) add(q.hours < 2 ? 'act' : 'info', `Queue ends at ${clock(Date.now() + q.hours * HOUR_MS)}`, `In ${fmtTime(q.hours)}${cap20 && q.hours > cap20 ? `, but offline progress stops after ${plural(cap20, 'hour')}` : ''}.`);
      else if (list.length === 1) add('info', `Nothing queued after ${first}`, 'You go idle when it ends.', 'money');
      else {
        const rest = queueHours(list.slice(1), contextFor, stock());
        const tail = rest.hours === Infinity ? 'then keeps running' : rest.exact ? `then ${fmtTime(rest.hours)} of queued work` : `then ${plural(list.length - 1, 'more action')}`;
        add('info', `${first} now`, `${cap(tail)}.`);
      }
    }

    for (const [id, c] of Object.entries(characters)) {
      if (String(id) === String(player.id) || Date.now() - c.at > 21 * 864e5) continue;
      const s = stopTime(c);
      if (s.at == null) { add('info', c.name, `Last open ${clock(c.at)}, doing ${c.doing || 'something'}.`); continue; }
      const left = (s.at - Date.now()) / HOUR_MS;
      if (left <= 0) add('act', `${c.name} has stopped`, s.why === 'nothing queued' ? `Nothing was queued when you left at ${clock(c.at)}.` : `Since ${clock(s.at)} (${s.why === 'queue ends' ? 'queue ended' : s.why}).`);
      else add(left < 3 ? 'act' : 'info', `${c.name} stops at ${clock(s.at)}`, `In ${fmtTime(left)} (${s.why}). ${c.doing ? 'Doing ' + c.doing + '.' : ''}`);
    }

    const done = finishedTasks();
    if (done) add('act', `${plural(done, 'finished task')} to claim`, 'On the Tasks page.', 'tasks');

    const l = iron() ? { collect: 0, under: [] } : listingState();
    if (l.collect) add('act', `${plural(l.collect, 'market listing')} to collect`, 'On the Marketplace, under My Listings.');
    for (const u of l.under.slice(0, 3)) {
      add('good', `${u.l.isSell ? 'Undercut' : 'Outbid'}: ${gearName(u.l.itemHrid, u.l.enhancementLevel)}`, `Yours is at ${full(u.l.price)}, the best is ${full(u.best)}.`);
    }

    const planned = partnerTodo(add);
    const t = trialInfo();
    if (!planned && t && !t.over && (!t.skilling || !t.combat)) {
      const both = !t.skilling && !t.combat;
      add(both ? 'act' : 'good', both ? 'No guild trial chosen yet' : `No ${t.skilling ? 'combat' : 'skilling'} trial chosen yet`,
        (t.at ? `Trials start ${clock(t.at)}. ` : '') + (both ? 'Joining one gives you 50% more guild tokens.' : `You are signed up for ${cap((t.skilling || t.combat).replace(/_/g, ' '))}.`));
    }

    const e = labEntries();
    if (e && !e.running) {
      if (e.have) add(e.have >= 5 ? 'act' : 'good', `${plural(e.have, 'labyrinth entry', 'labyrinth entries')} ready`, e.have >= 5 ? 'You are full, so no new ones come in.' : e.next ? `Next one ${clock(e.next)}.` : '', 'lab');
      else if (e.next) add('info', `Next labyrinth entry ${clock(e.next)}`, `In ${fmtTime((e.next - Date.now()) / HOUR_MS)}.`, 'lab');
    }

    const moo = Date.parse(player.info.mooPassExpireTime);
    if (moo > Date.now() && moo - Date.now() < 5 * 864e5) add('info', `Moo Pass ends ${clock(moo)}`, 'Its bonuses are part of every number here.');

    if (market) {
      const shrine = shrineRows().filter((r) => r.ready || (!r.maxed && !r.capped && !r.tokensShort && !r.short && !r.coins));
      if (shrine.length) {
        const r = shrine.find((x) => !x.combat) || shrine[0];
        add('good', `${shrineName(r)} ${r.level + 1} is within reach`, r.ready ? 'You have the tokens and credits. Buy it on the Guild page, under Shop.' : `You can turn ${iron() ? 'things you own' : 'guild tokens'} into the missing credits, on the Guild page under Shop.`);
      }

      const best = iron() ? null : moneyList().find((r) => r.share < THIN);
      const doing = list.map((a) => profitOf(a.actionHrid)).find((r) => r && r.profitPerHour != null);
      if (best && (!doing || best.profitPerHour > doing.profitPerHour * 1.3)) {
        add('good', `${best.name}: ${signed(best.profitPerHour)}/h`, doing ? `Your queued ${doing.name} earns ${signed(doing.profitPerHour)}/h.` : 'The most profitable thing you can do and sell right now.', 'money');
      }
    }
    const order = { act: 0, good: 1, info: 2 };
    return out.sort((a, b) => order[a.level] - order[b.level]);
  }

  function nowTab() {
    const list = todo();
    let h = '';
    let level = '';
    for (const x of list) {
      if (x.level !== level) { level = x.level; h += `<h3>${{ act: 'To do', good: 'Worth a look', info: 'Good to know' }[level]}</h3>`; }
      const inner = `<span class="mwc-dot ${x.level}"><b>${esc(x.title)}</b></span>${x.sub ? `<small class="in">${esc(x.sub)}</small>` : ''}`;
      h += x.go ? button('tab', inner, 'mwc-row', ` data-id="${x.go}"`) : `<div class="mwc-row">${inner}</div>`;
    }
    const others = Object.keys(characters).filter((id) => String(id) !== String(player.id)).length;
    const asks = [['money', iron() ? 'What gives most XP?' : 'What earns most?'], ['gear', iron() ? 'Am I wearing my best?' : 'Which gear next?'], ['abilities', 'Which ability to level?'], ['combat', 'Where to fight?'], ['scrolls', 'Which scroll to use?'], ['tokens', 'What to buy with lab tokens?']];
    h += `<h3>Quick answers</h3><div class="mwc-asks">${asks.map(([id, text]) => button('tab', text, '', ` data-id="${id}"`)).join('')}</div>`;
    if (!others) h += '<p class="mwc-foot">Open each of your other characters once, and this list also shows when they stop.</p>';
    return h;
  }

  /* ---------- tab: Tasks ---------- */

  // Task badges: how much faster an action goes while it counts for a task.
  function taskSpeed(type) {
    const mults = gameData.enhancementLevelTotalBonusMultiplierTable || [];
    return Object.values(contextFor(type).worn || {}).reduce((sum, it) => {
      const eq = (gameData.itemDetailMap[it.itemHrid] || {}).equipmentDetail || {};
      return sum + (Number((eq.noncombatStats || {}).taskSpeed) || 0) + (Number((eq.noncombatEnhancementBonuses || {}).taskSpeed) || 0) * (mults[enhOf(it)] || 0);
    }, 0);
  }

  // Hours for this many actions of a task. The badge multiplies with other speed; r.seconds may already sit at the game's minimum.
  function taskHours(r, count) {
    const plain = gameData.actionDetailMap[r.hrid].baseTimeCost / 1e9 / (1 + r.speed);
    const seconds = Math.max(MIN_ACTION_SECONDS, plain / (1 + taskSpeed(r.type)));
    return count * seconds / 3600 / (1 + r.efficiency);
  }

  const openTasks = () => Object.values(player.quests).filter((q) => (!q.category || /random_task/.test(q.category)) && !/completed/.test(String(q.status)) && q.goalCount > (q.currentCount || 0));

  /* Open tasks added up per action or monster: { hrid, monster, parts: [left per task], left }. */
  function taskTotals() {
    const sums = {};
    for (const q of openTasks()) {
      const hrid = q.actionHrid || q.monsterHrid;
      if (!hrid) continue;
      const t = sums[hrid] || (sums[hrid] = { hrid, monster: !q.actionHrid, parts: [], left: 0 });
      const left = q.goalCount - (q.currentCount || 0);
      t.parts.push(left);
      t.left += left;
    }
    for (const t of Object.values(sums)) t.parts.sort((a, b) => b - a);
    return Object.values(sums);
  }

  // What the queue already holds of one action, or Infinity.
  const queuedOf = (hrid) => queue().filter((a) => a.actionHrid === hrid).reduce((n, a) => n + (a.hasMaxCount ? Math.max(0, (a.maxCount || 0) - (a.currentCount || 0)) : Infinity), 0);

  // Coins per hour of each open task, its reward included.
  function taskMoney() {
    if (iron() || !market) return '';
    let h = '';
    const quests = openTasks().filter((q) => q.actionHrid);
    const tasks = quests.map((q) => {
      const r = profitOf(q.actionHrid);
      if (!r || !r.canDo) return null;
      const hours = taskHours(r, q.goalCount - q.currentCount);
      let gifts = [];
      try { gifts = JSON.parse(q.itemRewardsJSON || '[]'); } catch (e) { /* no rewards shown */ }
      const coins = gifts.filter((g) => g.itemHrid === COIN).reduce((s, g) => s + g.count, 0);
      const rest = gifts.filter((g) => g.itemHrid !== COIN).map((g) => g.count + ' ' + itemName(g.itemHrid).toLowerCase()).join(', ');
      return { r, hours, rate: r.profitPerHour == null ? null : (r.profitPerAction * (q.goalCount - q.currentCount) + coins) / hours, left: q.goalCount - q.currentCount, rest };
    }).filter(Boolean).sort((a, b) => (b.rate || -1e99) - (a.rate || -1e99));
    if (tasks.length) {
      h += '<h3>What each task earns</h3>';
      for (const t of tasks) {
        h += `<div class="mwc-row"><span class="mwc-line"><b>${esc(t.r.name)}</b><b class="num ${tone(t.rate)}">${t.rate == null ? '?' : signed(t.rate)}/h</b></span>`
          + `<small>${full(t.left)} left, ${fmtTime(t.hours)}.${t.rest ? ' Also ' + esc(t.rest) + '.' : ''}</small></div>`;
      }
    }
    return h;
  }

  function tasksTab() {
    const done = finishedTasks();
    const all = taskTotals();
    let h = done ? `<p class="gold">${plural(done, 'finished task')} to claim on the game's Tasks page.</p>` : '';
    if (!all.length) return h + '<p>You have no open tasks.</p>';
    const groups = {};
    for (const t of all) {
      const act = gameData.actionDetailMap[t.hrid];
      const key = t.monster ? 'monsters' : act ? slugOf(act.type) : 'other';
      const r = act && market ? profitOf(t.hrid) : null;
      const req = (act && act.levelRequirement) || {};
      const g = groups[key] || (groups[key] = { key, rows: [], tasks: 0, hours: 0 });
      const level = player.levels[req.skillHrid];
      const row = { t, act, level: req.level || 0, low: level != null && level < req.level, hours: r && r.perHour ? taskHours(r, t.left) : null };
      g.rows.push(row);
      g.tasks += t.parts.length;
      g.hours = row.hours == null || g.hours == null ? null : g.hours + row.hours;
    }
    const sorted = Object.values(groups).sort((a, b) => (a.key === 'monsters') - (b.key === 'monsters') || b.tasks - a.tasks);
    for (const g of sorted) {
      h += `<h3>${esc(cap(g.key))}</h3><p class="mute">${plural(g.tasks, 'task')}${g.hours ? `, ${longTime(g.hours)} in total` : ''}</p>`;
      for (const { t, act, level, low, hours } of g.rows.sort((a, b) => a.level - b.level || b.t.left - a.t.left)) {
        const monster = t.monster && (gameData.combatMonsterDetailMap || {})[t.hrid];
        const name = (act || monster || {}).name || slugOf(t.hrid).split('_').map(cap).join(' ');
        const sums = t.parts.length > 1 ? `${t.parts.length} tasks: ${t.parts.map(full).join(' + ')}` : '1 task';
        const queued = t.monster ? 0 : queuedOf(t.hrid);
        const note = low ? `You need level ${level} for this.` : queued >= t.left ? 'Your queue covers this.' : queued ? `${full(queued)} queued, ${full(t.left - queued)} still to add.` : '';
        h += `<div class="mwc-row"><span class="mwc-line"><b>${esc(name)}</b><b class="num mwc-big">${full(t.left)}</b></span><small>${esc(sums)}${hours ? `. ${longTime(hours)}` : ''}</small>`
          + (note ? `<small class="${low || queued < t.left ? 'gold' : 'up'}">${esc(note)}</small>` : '') + '</div>';
      }
    }
    return h + taskMoney() + about(`The big number is how many actions${groups.monsters ? ' (or kills)' : ''} are left for all those tasks together.${prefs.cards ? ' Open the action in the game to fill it in with one tap.' : ''}`,
      iron() || !market ? '' : 'What a task earns includes its coin reward. Monster tasks are left out there.');
  }

  /* ---------- tab: Money ---------- */

  function xpTab() {
    const skill = prefs.moneySkill === 'alchemy' ? 'all' : prefs.moneySkill;
    const have = stock();
    // Production only counts if the materials for it are in your inventory.
    const hoursOf = (r) => (gameData.actionDetailMap[r.hrid].function === '/action_functions/production' ? queueHours([{ actionHrid: r.hrid }], contextFor, have).hours : Infinity);
    const list = xpList().filter((r) => skill === 'all' || r.type === '/action_types/' + skill).map((r) => ({ r, hours: hoursOf(r) })).filter((x) => x.hours >= 0.5);
    let h = '<div class="mwc-set">' + select('moneySkill', 'Skill', option('all', 'Best of every skill', skill) + SKILLS.slice(0, 8).map((s) => option(s, cap(s), skill)).join(''), 'wide') + '</div>';
    const seen = new Set();
    for (const { r, hours } of list) {
      if (skill === 'all') { if (seen.has(r.type)) continue; seen.add(r.type); }
      h += `<div class="mwc-row"><span class="mwc-line"><b>${esc(r.name)}</b><b class="num up">${fmt(r.xpPerHour)} XP/h</b></span><small>${esc([skill === 'all' ? cap(slugOf(r.type)) : '', levelText(r.type, r.xpPerHour), hours === Infinity ? '' : 'materials for ' + longTime(hours)].filter(Boolean).join(', '))}</small></div>`;
    }
    return h + about('Ironcow characters cannot use the market, so this ranks by XP. Recipes you have under half an hour of materials for are left out.');
  }

  function moneyTab() {
    if (iron()) return xpTab();
    const all = moneyList();
    const type = prefs.moneySkill === 'all' ? null : '/action_types/' + prefs.moneySkill;
    const list = all.filter((r) => (!type || r.type === type) && (prefs.thin || r.share < THIN));
    let h = '<div class="mwc-set">' + select('moneySkill', 'Skill', option('all', 'All skills', prefs.moneySkill) + SKILLS.filter((s) => s !== 'enhancing').map((s) => option(s, cap(s), prefs.moneySkill)).join(''), 'wide')
      + '</div>' + options([sayBuy(), saySell(), prefs.thin ? 'hard to sell shown' : ''], tradeToggles() + onOff('thin', 'Show things you can barely trade'));

    if (!list.length) h += '<p>Nothing with known prices here. Switch buying or selling, or show things you can barely trade.</p>';
    list.slice(0, 25).forEach((r) => {
      const id = (r.kind || '') + r.hrid;
      const open = view.row === id;
      const sub = [r.xpPerHour ? fmt(r.xpPerHour) + ' XP/h' : '', r.catalyst ? 'with ' + itemName(r.catalyst) : '', type ? '' : cap(slugOf(r.type))].filter(Boolean).join(', ');
      h += button('row', `<span class="mwc-line"><b>${esc(r.name)}</b><b class="num ${tone(r.profitPerHour)}">${signed(r.profitPerHour)}/h</b></span><small>${esc(sub)}</small>`
        + (r.share >= THIN ? `<small class="gold">${esc(thinText(r))}</small>` : ''), 'mwc-row', ` data-id="${esc(id)}" aria-expanded="${open}"`);
      if (open) h += `<div class="mwc-more">${priceWarnings(r)}${breakdown(r)}<p class="mwc-foot">Based on ${esc(setupText(r.type))}.</p></div>`;
    });
    return h + about('Profit per hour after tax, with your gear, drinks and buffs. Tap a row for the details.', 'Your own materials count at market price, because you could sell them instead. Enhancing is left out.');
  }

  /* ---------- tab: Gear ---------- */

  // Wording for the thing being improved.
  function goalInfo(target, base) {
    const p = (g) => '+' + Number((g / base * 100).toFixed(g / base < 0.01 ? 2 : 1)) + '%';
    if (prefs.goal === 'main' && !iron() && target.hrid) {
      return {
        label: 'Profit', gain: (o) => '+' + fmt(o.gain) + '/h',
        rate: (o) => (o.score < 1 / 60 ? 'pays for itself at once' : 'pays back in ' + longTime(o.score)),
      };
    }
    const label = prefs.goal === 'xp' || (iron() && target.hrid) ? 'XP' : slugOf(target.type) === 'enhancing' ? 'Success rate' : 'Actions per hour';
    return { label, gain: (o) => p(o.gain), rate: (o) => (o.score ? fmt(o.score * base / 100) + ' coins per +1%' : 'no net cost') };
  }

  function gearHtml(target) {
    const res = upgradesOf(target, iron() && target.hrid ? 'xp' : prefs.goal);
    const list = iron() ? [] : rankUpgrades(res, { sellOld: prefs.oldGear === 'sell', coins: prefs.limit === 'coins' ? player.coins : null });
    const info = goalInfo(target, res.base);
    let h = iron() ? '' : options(['improve ' + info.label.toLowerCase().replace('xp', 'XP'), prefs.limit === 'coins' ? 'up to your ' + fmt(player.coins) : 'any price', prefs.oldGear === 'sell' ? 'sell old gear' : 'keep old gear', sayBuy()], toggle('goal', 'Improve', info.label)
      + toggle('limit', 'Price limit', prefs.limit === 'coins' ? 'Your ' + fmt(player.coins) : 'None')
      + toggle('oldGear', 'Old gear', prefs.oldGear === 'sell' ? 'Sell it' : 'Keep it')
      + toggle('buy', 'Buying', prefs.buy === 'order' ? 'With buy orders' : 'Instantly'));
    if (res.base == null) return h + '<p class="mwc-warn">Profit is unknown for this action, so gear cannot be ranked by it. Tap Change, then Improve, to rank by XP.</p>';
    for (const w of res.wear) h += `<p class="mwc-warn">You already own better: put ${esc(gearName(w.item.itemHrid, enhOf(w.item)))} in this loadout (${info.gain(w)}).</p>`;
    if (iron()) h += res.wear.length ? '' : '<p>You are using the best gear you own for this.</p>';
    else if (!list.length) h += `<p>${res.options.length ? 'Nothing within your price limit.' : 'No gear on the market that you can wear improves this.'}</p>`;
    list.slice(0, 8).forEach((o) => {
      const open = view.slot === o.loc;
      const after = o.cost !== o.price ? (o.cost < 0 ? `, you keep ${fmt(-o.cost)}` : `, ${fmt(o.cost)}`) + ' after selling the old one' + (o.backApprox ? ' (estimate)' : '') : '';
      h += `<div class="mwc-item${open ? ' open' : ''}">` + button('slot', icon(o.hrid) + `<span><span class="mwc-line"><b>${esc(gearName(o.hrid, o.enh))}</b><b class="num up">${info.gain(o)}</b></span>`
        + `<small>${o.old ? 'Replaces ' + esc(gearName(o.old.itemHrid, enhOf(o.old))) : 'Empty slot'}. Costs ${fmt(o.price)}${after}; ${info.rate(o)}.</small></span>`, 'mwc-row', ` data-id="${esc(o.loc)}" aria-expanded="${open}"`)
        + goButton(o.hrid, o.enh) + '</div>';
      if (!open) return;
      const book = books[o.hrid];
      h += `<div class="mwc-more"><p class="mute">Lowest listing ${full(o.ask)}, best buy offer ${o.bid ? full(o.bid) : 'none'}${o.trade ? `, last traded at ${full(o.trade)}` : ''}. ${book ? 'Seen live at ' + esc(clock(book.at * 1000)) : 'From the ' + esc(clock(marketTime * 1000)) + ' price list'}.`
        + `${prefs.buy === 'order' && o.price === o.ask ? ' That offer is too far off to expect a sale, so the listing counts.' : ''}</p><table><tbody>`;
      for (const x of o.others.slice(0, 8)) h += `<tr><td>${icon(x.hrid, 'small')} ${esc(gearName(x.hrid, x.enh))}<small style="display:block">${info.rate(x)}</small></td><td class="num">${fmt(x.price)}<small style="display:block" class="up">${info.gain(x)}</small></td><td>${goButton(x.hrid, x.enh)}</td></tr>`;
      h += (o.others.length ? '' : '<tr><td>No other sensible choice in this slot.</td></tr>') + '</tbody></table></div>';
    });
    const what = target.hrid ? gameData.actionDetailMap[target.hrid].name : cap(slugOf(target.type));
    return h + about(`For ${esc(what)}, starting from ${esc(setupText(target.type))}.`, iron() ? '' : 'Prices come from an hourly list. Open the market from here to check: the numbers then update to what is really on sale.');
  }

  function gearTab() {
    const skill = prefs.gearSkill;
    const type = '/action_types/' + skill;
    const plain = skill === 'alchemy' || skill === 'enhancing';
    const actions = plain ? [] : (iron() ? xpList() : moneyList()).filter((r) => r.type === type && !r.kind);
    const picked = actions.find((r) => r.hrid === view.item) ? view.item : null;
    const target = { type, hrid: plain ? '' : picked || (iron() ? (actions[0] || {}).hrid : bestAction(type)) };
    let h = '<div class="mwc-set">' + select('gearSkill', 'Skill', SKILLS.map((s) => option(s, cap(s), skill)).join(''), 'wide');
    if (!plain && actions.length > 1) h += select('gearAction', 'Action', actions.slice(0, 30).map((r) => option(r.hrid, r.name, target.hrid)).join(''), 'wide');
    h += '</div>';
    if (!plain && !target.hrid) return h + '<p class="mwc-warn">No action with known prices in this skill yet.</p>';
    return h + gearHtml(target);
  }

  /* ---------- tab: Combat ---------- */

  const zoneName = (hrid, tier) => ((gameData.actionDetailMap[hrid] || {}).name || slugOf(hrid)) + ' T' + tier;
  const xpOf = (row) => (prefs.xpSkill === 'all' ? row.total : row.xp[prefs.xpSkill] || 0);

  // Best tier of each zone and loadout, best first.
  function rankCombat() {
    const best = {};
    for (const r of Object.values(combat.rows)) {
      const key = r.loadout + '|' + r.zone;
      if (!best[key] || xpOf(r) > xpOf(best[key])) best[key] = r;
    }
    return Object.values(best).filter((r) => xpOf(r) > 0).sort((a, b) => xpOf(b) - xpOf(a));
  }

  function supplyCost(row) {
    let sum = 0;
    for (const hrid in row.used) {
      const p = buyPrice(baseContext(), hrid).value;
      if (p == null) return null;
      sum += p * row.used[hrid];
    }
    return sum;
  }

  // The same per item: how many an hour and what they cost, dearest first. Items without a price are listed, not counted.
  function supplies(row) {
    const lines = Object.entries(row.used || {}).map(([hrid, count]) => {
      const p = buyPrice(baseContext(), hrid).value;
      return { hrid, count, cost: p == null ? null : p * count };
    }).sort((a, b) => (b.cost || 0) - (a.cost || 0));
    return { lines, sum: lines.reduce((t, l) => t + (l.cost || 0), 0), missing: lines.filter((l) => l.cost == null).length };
  }

  const progressBar = (p) => `<div class="mwc-bar"><i style="width:${Math.round(p * 100)}%"></i></div>`;

  function combatTab() {
    const list = rankCombat();
    const several = new Set(Object.values(combat.rows).map((r) => r.loadout)).size > 1;
    const chosen = chosenLoadout();
    const loadouts = combatLoadouts();
    let h = '<div class="mwc-set">' + select('loadout', 'Gear and abilities',
      (loadouts.length > 1 ? option('all', 'Compare all combat loadouts', chosen) : '') + loadouts.map((l) => option(String(l.id), l.name, chosen)).join('') + option('now', 'What I am using now', chosen), 'wide')
      + select('xpSkill', 'XP to compare', option('all', 'Rank by total XP', prefs.xpSkill) + COMBAT_SKILLS.map((k) => option(k, 'Rank by ' + cap(k) + ' XP', prefs.xpSkill)).join(''), 'wide') + '</div>' + tradeOptions();
    h += combat.running ? progressBar(combat.p) + button('combatStop', `Stop (${Math.round(combat.p * 100)}%)`, 'mwc-btn')
      : button('combatRun', list.length ? 'Simulate again' : 'Find my best zone', 'mwc-btn main');
    if (combat.error) h += `<p class="mwc-warn">${esc(combat.error)}</p>`;
    if (session && session.hours >= 1 / 12) {
      const [zone, tier] = session.key.split('|');
      h += `<p>Your last fights, ${esc(zoneName(zone, tier))}${session.party ? ' in a party' : ''}: <b>${fmt(session.xp)} XP/h</b> measured over ${fmtTime(session.hours)}.</p>`;
    }
    if (!combat.running && list.length && combatSignature() !== combat.sig) {
      h += '<p class="mwc-warn">These results are for another setup, or your levels or gear changed since. Simulate again to update.</p>';
    }
    list.slice(0, 10).forEach((r) => {
      const key = r.loadout + '|' + r.zone;
      const open = view.row === key;
      const cost = supplies(r);
      const loot = iron() || !r.loot ? null : lootValue(baseContext(), r); // results from before 1.1 have no loot
      const left = loot == null ? null : loot - cost.sum;
      const real = measured[r.zone + '|' + r.tier];
      h += button('row', `<span class="mwc-line"><b>${esc(zoneName(r.zone, r.tier))}</b><b class="num up">${fmt(xpOf(r))} XP/h</b></span>`
        + (left == null ? '' : `<span class="mwc-line"><small>${left < 0 ? 'Loss' : 'Profit'} after food and drinks${cost.missing ? ', some prices unknown' : ''}</small><b class="num ${tone(left)}">${signed(left)}/h</b></span>`)
        + `<small>${several ? esc(combat.names[r.loadout] || '') + '. ' : ''}${r.deaths < 0.05 ? 'No deaths' : Number(r.deaths.toFixed(1)) + ' deaths/h'}`
        + (r.oom > 0.02 ? `, out of mana ${share(r.oom)} of the time` : '') + `.${real ? ` You measured ${fmt(real.xp)}.` : ''}</small>`, 'mwc-row', ` data-id="${esc(key)}" aria-expanded="${open}"`);
      if (!open) return;
      h += '<div class="mwc-more">';
      if (cost.lines.length) {
        h += `<table><thead><tr><th>Used per hour</th><th></th><th>${iron() ? '' : 'Cost'}</th></tr></thead><tbody>`;
        for (const l of cost.lines) h += `<tr><td>${icon(l.hrid, 'small')} ${esc(itemName(l.hrid))}</td><td class="num">${Number(l.count.toFixed(1))}</td><td class="num">${iron() ? '' : l.cost == null ? 'no price' : fmt(l.cost)}</td></tr>`;
        if (left != null) {
          h += `<tr><td><b>Total cost</b></td><td></td><td class="num gold"><b>${fmt(cost.sum)}</b></td></tr>`
            + `<tr><td>Loot, if you sell it all</td><td></td><td class="num">${fmt(loot)}</td></tr>`
            + `<tr><td><b>${left < 0 ? 'Loss' : 'Profit'}</b></td><td></td><td class="num ${tone(left)}"><b>${signed(left)}</b></td></tr>`;
        }
        h += '</tbody></table>';
      }
      h += '<table><tbody>';
      for (const k of COMBAT_SKILLS) if (r.xp[k]) h += `<tr><td>${cap(k)} XP</td><td class="num">${fmt(r.xp[k])}/h</td></tr>`;
      for (const x of Object.values(combat.rows).filter((x) => x.loadout === r.loadout && x.zone === r.zone && x.tier !== r.tier).sort((a, b) => a.tier - b.tier)) {
        h += `<tr><td>At T${x.tier}: ${x.deaths < 0.05 ? 'no deaths' : Number(x.deaths.toFixed(1)) + ' deaths/h'}</td><td class="num">${fmt(x.total)} XP/h</td></tr>`;
      }
      h += '</tbody></table>' + button('abilFor', 'Which ability to level for this zone', 'mwc-btn', ` data-id="${esc(key + '|' + r.tier)}" style="margin:10px 0 0"`) + '</div>';
    });
    return h + (list.length
      ? about(`Simulated ${esc(clock(combat.at))}. Small differences between zones are luck. Active scrolls are left out.${iron() ? '' : ' Profit is the loot if you sell it all, minus the food and drinks used, at market price even if you make them yourself. Tap a zone for the details.'}`)
      : combat.running ? '' : '<p class="mwc-foot">Simulates every zone and tier outside dungeons with your levels, gear, abilities, food and buffs. Keep the game open while it runs. All loadouts together take a few minutes.</p>');
  }

  /* ---------- tab: ability upgrades ---------- */

  // Per ability what a level adds, from the saved simulations. money: coins per hour instead of XP.
  function liftGains(money) {
    const ctx = baseContext();
    const runs = (id) => Object.keys(lift.rows).filter((k) => k.startsWith(id + '#')).map((k) => lift.rows[k])
      .map((r) => (money ? lootValue(ctx, r) - supplies(r).sum : r.total));
    const base = runs('base');
    if (base.length < 4) return null;
    const out = {};
    for (const [hrid, step] of Object.entries(lift.meta.steps)) {
      const more = runs(hrid);
      if (more.length >= 4) out[hrid] = gainPerLevel(base, more, step);
    }
    return out;
  }

  function abilitiesTab() {
    const place = liftPlace();
    const setup = combatInput(place.loadout);
    const noCoins = iron();
    const money = prefs.abilGoal === 'money' && !noCoins;
    const loadouts = combatLoadouts();
    let h = '<div class="mwc-set">' + select('abilLoadout', 'Loadout', loadouts.map((l) => option(String(l.id), l.name, place.loadout)).join('') + option('now', 'What I am using now', place.loadout), 'wide')
      + (place.zones.length ? select('abilZone', 'Zone', place.zones.map((z) => option(z.zone + '|' + z.tier, 'In ' + zoneName(z.zone, z.tier), place.at.zone + '|' + place.at.tier)).join(''), 'wide') : '')
      + select('abilStep', 'Levels to add', [1, 5, 10, 20].map((n) => option(n, `Raise by ${plural(n, 'level')}`, prefs.abilStep)).join(''), 'wide') + '</div>';
    if (!noCoins) h += options([money ? 'rank by profit' : 'rank by XP', sayBuy(), money ? saySell() : ''], toggle('abilGoal', 'Rank by', money ? 'Profit per hour' : 'XP per hour', 'wide') + tradeToggles());
    if (setup.error) return h + `<p class="mwc-warn">${esc(setup.error)}</p>`;
    if (!place.at) return h + '<p>First find out where this loadout fights best. Then the abilities can be compared there.</p>' + button('tab', 'Go to Zones', 'mwc-btn main', ' data-id="combat"');

    const fits = Boolean(lift.meta) && lift.sig === liftSignature(place, setup);
    const gains = fits ? liftGains(money) : null;
    h += lift.running ? progressBar(lift.p) + button('liftStop', `Stop (${Math.round(lift.p * 100)}%)`, 'mwc-btn') : button('liftRun', gains ? 'Simulate again' : 'Compare my abilities', 'mwc-btn main');
    if (lift.error) h += `<p class="mwc-warn">${esc(lift.error)}</p>`;
    const why = about('Each ability is simulated 40 levels higher in this zone, and the difference is divided by 40. One level alone changes less than luck does, so treat small differences between abilities as equal.',
      'Books count at market price, also the ones you already have, because you could sell those. Abilities also level up by fighting, which is not counted.', 'Only the abilities in this loadout are compared. Results have not been checked against real fights.');
    if (!gains) return h + (lift.running ? '' : '<p>Shows which ability book gives the most extra ' + (money ? 'profit' : 'XP') + (noCoins ? ' per book' : ' for your coins') + '. Keep the game open while it runs, usually a minute or two.</p>') + why;

    const now = liftLevels(setup.player);
    if (!lift.running && Object.keys(now).some((k) => Math.abs(now[k] - lift.meta.levels[k]) >= 5)) h += '<p class="mwc-warn">You gained levels since. Simulate again for sharper numbers.</p>';
    if (money && supplies(lift.rows[Object.keys(lift.rows)[0]]).missing) h += '<p class="mwc-warn">Some food or drinks have no market price, so they are left out of the profit.</p>';
    const books = cached('abilityBooks', () => abilityBooks(gameData));
    const ctx = baseContext();
    const have = stock();
    const unit = (v) => `${signed(v)}${money ? '/h' : ' XP/h'}`;
    const at = (hrid, n) => {
      const g = gains[hrid];
      const c = bookCost(ctx, player.abilities[hrid] || {}, books[hrid], n, have[(books[hrid] || {}).hrid]);
      if (!c) return null;
      const gain = g.gain * c.levels;
      const price = noCoins ? c.books : c.value;
      return { c, gain, score: price == null ? null : gain / Math.max(1, price) };
    };
    const rate = (x) => (noCoins ? '' : x.score == null ? 'no price for the book' : money ? `pays back in ${longTime(x.c.value / x.gain)}` : `${signed(x.score * 1e6)} XP/h per 1M coins`);
    const rows = Object.keys(gains).map((hrid) => ({ hrid, g: gains[hrid], x: at(hrid, prefs.abilStep) })).filter((y) => y.x);
    const good = rows.filter((y) => y.g.clear).sort((a, b) => (b.x.score == null ? -1 : b.x.score) - (a.x.score == null ? -1 : a.x.score));
    const level = (hrid) => (player.abilities[hrid] || {}).level;
    if (good.length) h += `<h3>${noCoins ? 'Most XP per book first' : money ? 'Fastest payback first' : 'Most XP for your coins first'}</h3>`;
    for (const { hrid, g, x } of good) {
      const book = books[hrid];
      const open = view.row === hrid;
      const c = x.c;
      const buy = !c.buy ? `You have the ${plural(c.books, 'book')} for this` : `${noCoins ? 'Needs' : 'Buy'} ${full(c.buy)} ${c.have ? 'more ' : ''}${c.buy === 1 ? 'book' : 'books'}${noCoins || c.coins == null ? '' : ` for ${fmt(c.coins)}${c.approx ? ', a guess' : ''}`}`;
      h += `<div class="mwc-item${open ? ' open' : ''}">` + button('row', icon(hrid) + `<span><span class="mwc-line"><b>${esc(abilityName(hrid))} ${level(hrid)} \u2192 ${c.to}</b><b class="num up">${unit(x.gain)}</b></span><small>${buy}.</small>${rate(x) ? `<small class="lav">${cap(rate(x))}</small>` : ''}</span>`, 'mwc-row', ` data-id="${esc(hrid)}" aria-expanded="${open}"`) + goButton(book.hrid, 0) + '</div>';
      if (!open) continue;
      h += `<div class="mwc-more"><table><thead><tr><th>To level</th><th>Books</th>${noCoins ? '' : '<th>Worth</th>'}<th>Adds</th></tr></thead><tbody>`;
      for (const n of [1, 5, 10, 20, 40]) {
        const y = at(hrid, n);
        if (y && y.c.levels === n) h += `<tr><td>${y.c.to}${rate(y) ? `<small style="display:block">${rate(y)}</small>` : ''}</td><td class="num">${full(y.c.books)}</td>${noCoins ? '' : `<td class="num">${y.c.value == null ? '?' : fmt(y.c.value)}</td>`}<td class="num up">${unit(y.gain)}</td></tr>`;
      }
      h += `</tbody></table><p class="mwc-foot">${unit(g.gain)} per level, give or take ${fmt(2 * g.err)}. One book gives ${full(book.xp)} ability XP. You have ${full(c.have)}.${c.known ? '' : ' Your progress within this level is unknown, so it may take fewer.'}${c.enough ? '' : ' More books than are listed now.'}</p>`;
      const trade = volumeOf(ctx, book.hrid) * 24;
      if (!noCoins && c.buy > trade) h += '<p class="mwc-warn">That is more than about a day of trade, so the price may rise while you buy.</p>';
      h += '</div>';
    }
    const flat = rows.filter((y) => !y.g.clear);
    if (flat.length) h += `<div class="mwc-row"><b>${good.length ? 'No clear gain here' : 'No ability gives a clear gain here'}</b><small>${esc(flat.map((y) => abilityName(y.hrid)).join(', '))}. Levels add too little in this zone to tell from luck.</small></div>`;
    return h + why;
  }

  /* ---------- tab: Labyrinth ---------- */

  const LAB_SLACK = 3; // settings this close to the calculated one are fine as they are

  /* What the ability search found, per loadout. */
  function tuneHtml() {
    const jobs = tuneJobs();
    if (!jobs.length) return '<p class="mwc-warn">Choose a loadout for each monster on the Automation tab first.</p>';
    const nameOf = (id) => (player.loadouts[id] || {}).name || 'Loadout ' + id;
    const ids = tuneIds();
    let h = '<div class="mwc-set">' + select('tuneFor', 'Loadout', (jobs.length > 1 ? option('all', `All ${jobs.length} loadouts`, ids.length > 1 ? 'all' : ids[0]) : '') + jobs.map((j) => option(j.id, nameOf(j.id), ids.length > 1 ? 'all' : ids[0])).join(''), 'wide') + '</div>';
    h += tune.running ? progressBar(tune.p) + button('tuneStop', `Stop (${Math.round(tune.p * 100)}%)`, 'mwc-btn') : button('tuneRun', 'Find the best abilities', 'mwc-btn main');
    if (tune.error) h += `<p class="mwc-warn">${esc(tune.error)}</p>`;
    for (const j of jobs) {
      const t = tune.rows[j.id];
      if (!t || !ids.includes(j.id)) continue;
      const gain = t.rows.reduce((sum, x) => sum + x.after - x.before, 0) / t.rows.length;
      const good = gain >= 2; // smaller differences are luck
      const show = good ? t.best : t.now;
      const out = good ? t.now.filter((a) => a && !t.best.includes(a)) : [];
      const rooms = t.rows.map((x) => `${(gameData.combatMonsterDetailMap[x.monster] || {}).name || slugOf(x.monster)} ${good && x.after !== x.before ? `Lv ${x.before} \u2192 ${x.after}` : 'Lv ' + x.before}`).join(', ');
      h += `<div class="mwc-row"><span class="mwc-line"><b>${esc(nameOf(j.id))}</b><b class="num ${good ? 'up' : 'mute'}">${good ? `+${Math.round(gain)} levels` : 'fine as it is'}</b></span><small>${esc(rooms)}</small>`
        + `<div class="mwc-chips">${show.map((a, i) => (a ? `<span class="${good && !t.now.includes(a) ? 'new' : ''}">${i + 1} ${icon(a, 'small')}${esc(abilityName(a))}</span>` : '')).join('')}</div>`
        + (out.length ? `<small>Take out ${esc(out.map(abilityName).join(', ').replace(/, ([^,]*)$/, ' and $1'))}.</small>` : good ? '<small>The same abilities in another order.</small>' : '')
        + (t.sig !== tuneSignature(j) && !tune.running ? '<small class="gold">Your setup changed since. Search again to update.</small>' : '') + '</div>';
    }
    const spare = combatLoadouts().filter((l) => !jobs.some((j) => j.id === String(l.id)));
    return h + about(`Tries the abilities you have learned, at the levels you have them, against the monsters each loadout is used for. New ones have a gold border. The order matters: number 1 is the special slot, and the rest are cast in this order when ready. Ability triggers are your own, or the game's standard ones; the Triggers page looks for better ones. Sets that come out close to each other are equally good.`,
      spare.length ? `Not used for any monster: ${esc(spare.map((l) => l.name).join(', '))}.` : '');
  }

  const levelGain = (g) => { const n = Number(g.toFixed(g < 10 ? 1 : 0)); return '+' + n + (n === 1 ? ' level' : ' levels'); };

  // A condition in the words of the game's own trigger menus.
  function triggerText(t) {
    const name = (map, h) => ((gameData[map] || {})[h] || {}).name || cap(slugOf(h).replace(/_/g, ' '));
    const how = (gameData.combatTriggerComparatorDetailMap || {})[t.comparatorHrid];
    const value = how ? how.allowValue : /equal$/.test(t.comparatorHrid);
    return `${name('combatTriggerDependencyDetailMap', t.dependencyHrid)} ${name('combatTriggerConditionDetailMap', t.conditionHrid)} ${name('combatTriggerComparatorDetailMap', t.comparatorHrid)}${value ? ' ' + full(t.value) : ''}`;
  }

  /* What the trigger search found, per loadout: only the abilities whose trigger should change. */
  function honeHtml() {
    const jobs = outfitJobs();
    if (!jobs.length) return '<p class="mwc-warn">Choose a loadout for each monster on the Automation tab first.</p>';
    const ids = honeIds();
    const at = ids.length > 1 ? 'all' : ids[0];
    let h = '<div class="mwc-set">' + select('tuneFor', 'Loadout', (jobs.length > 1 ? option('all', `All ${jobs.length} loadouts`, at) : '') + jobs.map((j) => option(j.id, loadoutName(j.id), at)).join(''), 'wide') + '</div>';
    h += hone.running ? progressBar(hone.p) + button('honeStop', `Stop (${Math.round(hone.p * 100)}%)`, 'mwc-btn') : button('honeRun', 'Find the best triggers', 'mwc-btn main');
    if (hone.error) h += `<p class="mwc-warn">${esc(hone.error)}</p>`;
    for (const j of jobs) {
      const t = hone.rows[j.id];
      if (!t || !ids.includes(j.id)) continue;
      const state = honeState(j, t);
      const gain = t.rows.reduce((sum, x) => sum + x.after - x.before, 0) / t.rows.length;
      const good = gain >= Math.max(1, 2 * t.err); // smaller differences are luck
      const rooms = t.rows.map((x) => { const to = Math.round(x.after); return `${esc((gameData.combatMonsterDetailMap[x.monster] || {}).name || slugOf(x.monster))} ${x.floor ? 'under 20' : good && to !== x.before ? `Lv ${x.before} \u2192 ${to}` : 'Lv ' + x.before}`; }).join(', ');
      h += `<div class="mwc-row"><span class="mwc-line"><b>${esc(loadoutName(j.id))}</b><b class="num ${good ? 'up' : 'mute'}">${good ? levelGain(gain) : 'fine as it is'}</b></span><small>${rooms}</small>`;
      if (good) {
        t.best.forEach((list, i) => {
          if (!list || JSON.stringify(list) === JSON.stringify(t.now[i])) return;
          const had = t.now[i].map((x) => JSON.stringify(x));
          const gone = t.now[i].filter((x) => !list.some((y) => JSON.stringify(y) === JSON.stringify(x)));
          h += `<div class="mwc-when"><b>${icon(t.abilities[i], 'small')}${esc(abilityName(t.abilities[i]))}</b>`
            + list.map((x) => `<small class="${had.includes(JSON.stringify(x)) ? '' : 'gold'}">${had.includes(JSON.stringify(x)) ? 'Keep' : 'Add'}: ${esc(triggerText(x))}</small>`).join('')
            + gone.map((x) => `<small>Remove: ${esc(triggerText(x))}</small>`).join('') + '</div>';
        });
      }
      if (!hone.running && state === 'done' && good) h += '<small class="up">You use these triggers now.</small>';
      if (!hone.running && state === 'old') h += '<small class="gold">Your setup changed since. Search again to update.</small>';
      h += '</div>';
    }
    return h + about('Keeps your abilities and their order, and tries when to cast each one: at your or the monster\u2019s HP, while another buff or debuff is active, or only with mana left for the others. All conditions of an ability must be true at once. The names are those in the game\u2019s trigger menus. \u201cAllies\u2019 Total Lowest HP %\u201d is your own HP when you are alone.',
      'A change is shown only if it held up in new simulated fights. The gain is the average over the rooms this loadout is used for, so a room can lose a little. Put the triggers in the loadout you use for the Labyrinth. They can be worse in normal combat.',
      'Choose your abilities first: other abilities or another order need other triggers.');
  }

  /* One loadout: the best next piece, and behind a tap the rooms it helps and the other slots.
     rooms = [{ name, level, floor }], in the order of the gains in each option. */
  function outfitRow(id, res, rooms) {
    const name = loadoutName(id);
    const list = iron() ? [] : rankUpgrades(res, { sellOld: prefs.oldGear === 'sell', coins: prefs.limit === 'coins' ? player.coins : null, by: prefs.labPick });
    const changes = (by) => rooms.map((r, i) => (Math.round(by[i]) ? `${esc(r.name)} ${r.floor ? 'still low' : `Lv ${r.level} \u2192 ${Math.round(r.level + by[i])}`}` : '')).filter(Boolean).join(', ');
    let h = '';
    for (const w of res.wear) h += `<p class="mwc-warn">${esc(name)}: you already own better. Put on ${esc(gearName(w.item.itemHrid, enhOf(w.item)))} (${levelGain(w.gain)}).</p>`;
    if (!list.length) {
      const why = iron() ? (res.wear.length ? '' : 'You are using the best gear you own.') : res.options.length ? 'Nothing within your price limit.' : 'No single piece on the market adds a full level.';
      return h + (why ? `<div class="mwc-row"><b>${esc(name)}</b><small>${why}</small></div>` : '');
    }
    const rate = (o) => (o.score ? fmt(o.score) + ' per level' : 'no net cost');
    const o = list[0];
    const key = 'lab|' + id;
    const open = view.slot === key;
    const after = o.cost !== o.price ? (o.cost < 0 ? `, you keep ${fmt(-o.cost)}` : `, ${fmt(o.cost)}`) + ' after selling the old one' + (o.backApprox ? ' (estimate)' : '') : '';
    h += `<div class="mwc-item${open ? ' open' : ''}">` + button('slot', icon(o.hrid) + `<span><small class="lav">${esc(name)}</small><span class="mwc-line"><b>${esc(gearName(o.hrid, o.enh))}</b><b class="num up">${levelGain(o.gain)}</b></span>`
      + `<small>${o.old ? 'Replaces ' + esc(gearName(o.old.itemHrid, enhOf(o.old))) : 'Empty slot'}. Costs ${fmt(o.price)}${after}; ${rate(o)}.</small></span>`, 'mwc-row', ` data-id="${esc(key)}" aria-expanded="${open}"`)
      + goButton(o.hrid, o.enh) + '</div>';
    if (!open) return h;
    h += `<div class="mwc-more"><p>${changes(o.by) || 'Small gains spread over its rooms.'}</p>`;
    if (o.needed && prefs.oldGear === 'sell') h += '<p class="mute">Another loadout also uses the old piece, so selling it is not counted.</p>';
    const line = (x) => `<tr><td>${icon(x.hrid, 'small')} ${esc(gearName(x.hrid, x.enh))}<small style="display:block">${rate(x)}</small></td><td class="num">${fmt(x.price)}<small style="display:block" class="up">${levelGain(x.gain)}</small></td><td>${goButton(x.hrid, x.enh)}</td></tr>`;
    if (o.others.length) h += `<table><thead><tr><th colspan="3">Same slot</th></tr></thead><tbody>${o.others.slice(0, 4).map(line).join('')}</tbody></table>`;
    if (list.length > 1) h += `<table><thead><tr><th colspan="3">Other slots</th></tr></thead><tbody>${list.slice(1, 9).map(line).join('')}</tbody></table>`;
    return h + '</div>';
  }

  function outfitHtml() {
    const jobs = outfitJobs();
    const found = jobs.filter((j) => outfit.rows[j.id]);
    const old = jobs.filter((j) => (outfit.rows[j.id] || {}).sig !== outfitSignature(j));
    let h = iron() ? '' : options([prefs.labPick === 'gain' ? 'most levels first' : 'cheapest per level first', prefs.limit === 'coins' ? 'up to your ' + fmt(player.coins) : 'any price', prefs.oldGear === 'sell' ? 'sell old gear' : 'keep old gear', sayBuy()], toggle('labPick', 'Put first', prefs.labPick === 'gain' ? 'Most levels' : 'Cheapest per level')
      + toggle('limit', 'Price limit', prefs.limit === 'coins' ? 'Your ' + fmt(player.coins) : 'None')
      + toggle('oldGear', 'Old gear', prefs.oldGear === 'sell' ? 'Sell it' : 'Keep it')
      + toggle('buy', 'Buying', prefs.buy === 'order' ? 'With buy orders' : 'Instantly'));
    h += '<h3>Combat loadouts</h3>';
    if (!jobs.length) h += '<p class="mwc-warn">Choose a loadout for each monster on the Automation tab first.</p>';
    else {
      h += outfit.running ? progressBar(outfit.p) + button('outfitStop', `Stop (${Math.round(outfit.p * 100)}%)`, 'mwc-btn')
        : button('outfitRun', !found.length ? 'Find the best upgrades' : !old.length ? 'Simulate again' : `Update ${plural(old.length, 'loadout')}`, 'mwc-btn main');
    }
    if (outfit.error) h += `<p class="mwc-warn">${esc(outfit.error)}</p>`;
    for (const j of found) {
      const row = outfit.rows[j.id];
      if (row.sig !== outfitSignature(j)) {
        if (!outfit.running) h += `<div class="mwc-row"><b>${esc(loadoutName(j.id))}</b><small class="gold">Your setup or the clear chance changed since. Tap Update.</small></div>`;
        continue;
      }
      h += outfitRow(j.id, combatOptions(baseContext(), row, j.player, j.id), row.rooms.map((r) => ({ name: (gameData.combatMonsterDetailMap[r.monster] || {}).name || slugOf(r.monster), level: r.level, floor: r.floor })));
    }
    h += '<h3>Skilling loadouts</h3>';
    for (const g of skillGroups()) {
      const res = skillGearOf(g);
      h += res ? outfitRow(g.id, res, g.rooms.map((r, i) => ({ name: cap(r.slug), level: res.now[i], floor: false })))
        : `<div class="mwc-row"><b>${esc(loadoutName(g.id))}</b><small>Calculating\u2026</small></div>`;
    }
    const spare = combatLoadouts().filter((l) => !jobs.some((j) => j.id === String(l.id)));
    return h + about('Levels gained is the average over the rooms each loadout is used for, for one new piece at a time. Tap a row for the rooms and the other slots. Monster rooms are simulated, so differences of a level or two are rough.',
      'Only gear on the market that you can wear, plus what you own. Weapons keep the same combat style and the same hands. Skilling rooms go up in jumps, so a small upgrade can add nothing there.',
      spare.length ? `Not used for any monster: ${esc(spare.map((l) => l.name).join(', '))}.` : '');
  }

  function labTarget() {
    const tries = Number(player.setting[Object.keys(player.setting).find((k) => /^labyrinth.*attempt/i.test(k))]) || 5;
    return '<div class="mwc-set">' + select('labTarget', 'Clear chance', [0.2, 0.3, 0.5, 0.7, 0.9].map((t) => option(t, `Clear ${share(t)} per try, ${share(Math.min(0.99, 1 - (1 - t) ** tries))} in ${tries}`, prefs.labTarget)).join(''), 'wide') + '</div>';
  }

  function labRooms() {
    const e = labEntries();
    const setup = labSetup();
    const rows = labAdvice();
    const stale = Object.keys(lab.rows).length && !lab.running && labSignature() !== lab.sig;
    let h = '';
    if (e) h += `<p>${e.running ? 'A run is going.' : e.have ? plural(e.have, 'entry', 'entries') + ' ready.' : 'No entries.'}${e.next ? ` Next entry ${esc(clock(e.next))}.` : ''}</p>`;
    h += labTarget();
    const table = (list) => {
      let t = '<table><thead><tr><th>Room</th><th>Clears up to</th><th>Yours</th><th>Better</th></tr></thead><tbody>';
      for (const r of list) {
        const same = r.want != null && r.now != null && Math.abs(r.now - r.want) <= LAB_SLACK;
        t += `<tr><td>${esc(r.name)}${r.combat && r.loadout ? `<small style="display:block">${esc(r.loadout)}</small>` : ''}${r.combat ? '' : `<small style="display:block">+${share(r.success)} success, ${share(r.double)} double</small>`}</td>`
          + `<td class="num">${r.max == null ? '\u2013' : r.floor ? 'under 20' : 'Lv ' + r.max}</td><td class="num">${r.now == null ? '?' : '\u2265 ' + r.now}</td>`
          + `<td class="num"><b class="${r.want == null ? 'mute' : same ? 'mute' : 'gold'}">${r.want == null ? '\u2013' : same ? 'fine' : '\u2265 ' + r.want}</b></td></tr>`;
      }
      return t + '</tbody></table>';
    };
    h += '<h3>Skilling rooms</h3>' + table(rows.filter((r) => !r.combat))
      + '<p class="mwc-foot">Success is what your gear, talismans, crates and shop upgrades add to the base rate. Double is your chance of double progress.</p>';
    h += '<h3>Monsters</h3>';
    h += lab.running ? progressBar(lab.p) + button('labStop', `Stop (${Math.round(lab.p * 100)}%)`, 'mwc-btn')
      : button('labRun', Object.keys(lab.rows).length ? 'Simulate again' : 'Simulate the monsters', 'mwc-btn main');
    if (lab.error) h += `<p class="mwc-warn">${esc(lab.error)}</p>`;
    if (stale) h += '<p class="mwc-warn">Your setup or the clear chance changed since. Simulate again to update.</p>';
    h += table(rows.filter((r) => r.combat));
    const crates = setup.crates.length ? setup.crates.map(itemName).join(', ') : 'no crates';
    h += `<p class="mwc-foot">Set these yourself on the Automation tab. Chances are per attempt, with ${esc(crates)}${setup.fromRun ? '' : ' (assumed)'} and the loadouts from your Automation tab.</p>`;
    const seen = Object.entries(labSeen).filter(([, x]) => Date.now() - x.at < 7 * 864e5);
    if (seen.length) {
      const differs = (a, b) => a != null && b != null && Math.abs(a - b) > 0.01;
      const off = seen.filter(([, x]) => differs(x.game, x.mine) || differs(x.double, x.mineDouble));
      const say = ([k, x]) => `${cap(k)} (${[differs(x.game, x.mine) && `success ${share(x.game)}, expected ${share(x.mine)}`, differs(x.double, x.mineDouble) && `double progress ${share(x.double)}, expected ${share(x.mineDouble)}`].filter(Boolean).join('; ')})`;
      h += `<p class="mwc-foot">${off.length ? `The game's own numbers differ in ${esc(off.map(say).join(', '))}, so treat those rows as rough.` : `Success and double progress match the game in ${plural(seen.length, 'skill')} checked so far.`}</p>`;
    }
    return h;
  }

  /* ---------- guild shrines, for the overlay on the Guild page ---------- */

  const BUFF_NAMES = { action_speed: 'action speed', efficiency: 'efficiency', essence_find: 'essence find', rare_find: 'rare find', wisdom: 'XP', damage: 'damage', attack_speed: 'attack speed', cast_speed: 'cast speed', max_hitpoints: 'HP', max_manapoints: 'MP' };
  const shrineName = (r) => `${cap(r.shrine)} (${r.combat ? 'combat' : 'skilling'})`;

  function shrineRows() {
    const now = guildStock();
    const key = 'shrines|' + JSON.stringify(player.shrineBuffs) + JSON.stringify(player.buildings) + '|' + Object.keys(now).filter((k) => /guild/.test(k)).map((k) => now[k]).join();
    return cached(key, () => {
      const rows = shrinePlan(baseContext(), { owned: player.shrineBuffs, shrines: player.buildings, stock: now, keep: iron() ? prefs.keep : 0 });
      // What one more level earns per hour at your best action, for the skilling shrines.
      const best = moneyList().find((r) => r.share < THIN && !r.kind);
      for (const r of rows) {
        if (r.combat || r.maxed || !best || iron()) continue;
        const ctx = withBuffs(contextFor(best.type), r.buffs.map((b) => ({ typeHrid: b.typeHrid, flatBoost: b.flatBoostLevelBonus || 0, ratioBoost: b.ratioBoostLevelBonus || 0 })));
        const better = computeProfit(ctx, best.hrid);
        r.gain = better && better.profitPerHour != null ? better.profitPerHour - best.profitPerHour : null;
        r.at = best.name;
      }
      const cost = (r) => r.coins + r.worth;
      const payback = (r) => (r.gain > 0 ? cost(r) / r.gain : Infinity);
      return rows.sort((a, b) => (a.maxed || a.capped) - (b.maxed || b.capped) || payback(a) - payback(b) || cost(a) - cost(b));
    });
  }

  /* ---------- tab: Scrolls ---------- */

  const SCROLL_HOURS = 0.5; // one scroll lasts 30 minutes

  // What one scroll changes for one action, in coins and XP.
  function scrollGain(scrolls, what) {
    return cached('scroll|' + scrolls.map((s) => s.slug).join() + '|' + (what.kind || '') + what.hrid, () => {
      const ctx = cached('plain|' + what.type, () => withoutScrolls(contextFor(what.type)));
      const before = cached('plain|' + (what.kind || '') + what.hrid, () => profitWith(ctx, what, []));
      const after = profitWith(ctx, what, scrolls.map((s) => s.buff));
      if (!before || !after) return null;
      const diff = (k) => (before[k] == null || after[k] == null ? null : (after[k] - before[k]) * SCROLL_HOURS);
      return { coins: diff('profitPerHour'), xp: diff('xpPerHour') || 0 };
    });
  }

  // The first thing in the queue that profit can be worked out for.
  function currentWork() {
    for (const a of queue()) {
      const act = gameData.actionDetailMap[a.actionHrid];
      if (!act) continue;
      if (act.type === COMBAT) return { combat: true };
      if (act.type === ALCHEMY) {
        const item = String(a.primaryItemHash || '').split('::').find((x) => x.startsWith('/items/'));
        const kind = slugOf(a.actionHrid);
        const r = item && ALCHEMY_KINDS[kind] && bestAlchemy(contextFor(ALCHEMY), kind, item);
        if (r) return { type: ALCHEMY, kind, hrid: item, name: r.name || cap(kind) + ' ' + itemName(item) };
      } else if (profitOf(a.actionHrid)) return { type: act.type, hrid: a.actionHrid, name: act.name };
    }
    return null;
  }

  function fightGains(f) {
    const base = fights.rows.base;
    if (!base || !f || fights.sig !== fightSignature(f)) return null;
    const ctx = baseContext();
    const money = (row, more) => lootValue(ctx, row, more) - (supplyCost(row) || 0);
    const now = money(base);
    const out = { now };
    for (const s of scrollList(gameData)) {
      const size = buffAmount(s.buff);
      if (fights.rows[s.slug]) {
        const coins = money(fights.rows[s.slug]) - now;
        const xp = fights.rows[s.slug].total - base.total;
        // Two runs of the same fights differ by up to about 1%, so less than that means nothing.
        out[s.slug] = { coins: Math.abs(coins) < 0.01 * lootValue(ctx, base) ? 0 : coins * SCROLL_HOURS, xp: Math.abs(xp) < 0.01 * base.total ? 0 : xp * SCROLL_HOURS };
      }
      else if (s.slug === 'combat_drop') out[s.slug] = { coins: (money(base, { quantity: size }) - now) * SCROLL_HOURS, xp: 0 };
      else if (s.slug === 'rare_find') out[s.slug] = { coins: (money(base, { rare: size }) - now) * SCROLL_HOURS, xp: 0 };
      else if (s.slug === 'wisdom') {
        const has = 1 + combatBuffs(player.buffs).filter((b) => slugOf(b.typeHrid) === 'wisdom').reduce((t, b) => t + buffAmount(b), 0);
        out[s.slug] = { coins: 0, xp: base.total * size / has * SCROLL_HOURS };
      }
    }
    return out;
  }

  /* The Labyrinth Shop, best first. gains = [{ s, g, on }]: what each scroll adds on the action it is compared for.
     actions = what a cape is tried on. */
  function tokenHtml(gains, actions, note) {
    const shop = tokenShop(gameData);
    if (!shop.length) return '';
    const base = baseContext();
    const have = stock();
    const tokens = have[LAB_TOKEN] || 0;
    const byXp = iron();
    const rows = [];
    const capes = [];
    const unsold = [];
    for (const x of shop) {
      const many = Math.floor(tokens / x.cost);
      if (x.kind === 'scroll') {
        const y = gains.find((v) => v.s.hrid === x.hrid);
        if (!y || !y.g) continue;
        const main = (byXp ? y.g.xp : y.g.coins) || 0;
        if (main > 0) rows.push({ x, per: main * x.count / x.cost, total: main * x.count * many, sub: [`Use on ${y.on}`, have[x.hrid] ? `you have ${full(have[x.hrid])}` : ''], many });
        else if (!byXp && y.g.xp > 0) rows.push({ x, xp: true, per: y.g.xp * x.count / x.cost, total: y.g.xp * x.count * many, sub: [`Use on ${y.on}`, have[x.hrid] ? `you have ${full(have[x.hrid])}` : ''], many });
      } else if (x.kind === 'sell') {
        if (byXp) continue;
        const p = sellPrice(base, x.hrid);
        const trade = volumeOf(base, x.hrid) * 24;
        if (p.value > 0) rows.push({ x, per: p.value * x.count / x.cost, total: p.value * x.count * many, sub: [`Sells for ${fmt(p.value)} each after tax` + (p.approx ? ', a guess' : ''), many * x.count > trade ? 'more than a day of trade' : ''], many });
        else unsold.push(itemName(x.hrid));
      } else {
        const owned = Object.values(player.worn).concat(Object.values(player.stacks)).some((i) => i.itemHrid === x.hrid || i.itemHrid === x.hrid + '_refined');
        if (owned) continue;
        const best = actions.map((a) => ({ a, g: cached('cape|' + x.hrid + '|' + (a.kind || '') + a.hrid, () => pieceGain(base, x.hrid, a)) })).filter((v) => v.g)
          .sort((a, b) => (byXp ? b.g.xp - a.g.xp : b.g.coins - a.g.coins))[0];
        if (best && (byXp ? best.g.xp : best.g.coins) > 0) capes.push({ x, best });
      }
    }
    rows.sort((a, b) => (a.xp ? 1 : 0) - (b.xp ? 1 : 0) || b.per - a.per);
    const unit = (r) => (byXp || r.xp ? ' XP' : '');
    const top = rows.find((r) => !r.xp);
    const open = view.row === 'tokens';
    let h = `<p>You have <b class="num">${full(tokens)}</b> ${tokens === 1 ? 'token' : 'tokens'}. ${byXp ? 'XP' : 'Coins'} per token:</p>`;
    if (!rows.length && !capes.length) h += '<p class="mute">Nothing in the shop helps with this.</p>';
    for (const r of open ? rows : rows.slice(0, 4)) {
      h += `<div class="mwc-item"><div class="mwc-row">${icon(r.x.hrid)}<span><span class="mwc-line"><b>${esc(itemName(r.x.hrid))}</b><b class="num ${r === top ? 'up' : r.xp ? 'lav' : ''}">${fmt(r.per)}${unit(r)}</b></span>`
        + `<small>${esc(r.sub.filter(Boolean).join(', '))}. ${full(r.x.cost)} ${r.x.cost === 1 ? 'token' : 'tokens'}${r.x.count > 1 ? ` for ${r.x.count}` : ''}${r.many ? `; you can get ${full(r.many * r.x.count)}, worth ${fmt(r.total)}${unit(r)}` : ''}.</small></span></div>${r.x.kind === 'sell' ? goButton(r.x.hrid, 0) : ''}</div>`;
    }
    if (rows.length > 4) h += button('row', open ? 'Show fewer' : `Show all ${rows.length}`, 'mwc-btn', ` data-id="tokens" aria-expanded="${open}"`);
    for (const { x, best } of capes.sort((a, b) => (byXp ? b.best.g.xp - a.best.g.xp : b.best.g.coins - a.best.g.coins))) {
      const gain = byXp ? best.g.xp : best.g.coins;
      const even = top ? x.cost * top.per / gain : null;
      h += `<div class="mwc-item"><div class="mwc-row">${icon(x.hrid)}<span><span class="mwc-line"><b>${esc(itemName(x.hrid))}</b><b class="num up">+${fmt(gain)}${byXp ? ' XP' : ''}/h</b></span>`
        + `<small>To keep, on ${esc(best.a.name)}. ${full(x.cost)} tokens${tokens < x.cost ? `, ${full(x.cost - tokens)} short` : ''}.${even == null ? '' : even > 2 * 8766 ? ' Too slow to earn back.' : ` Beats ${esc(itemName(top.x.hrid))} after ${longTime(even)} of doing that.`}</small></span></div></div>`;
    }
    if (unsold.length) h += `<p class="mwc-foot">No ${prefs.sell === 'order' ? 'market price' : 'buyers'} right now: ${esc(unsold.join(', '))}.</p>`;
    if (note) h += `<p class="mwc-foot">${note}</p>`;
    return h + `<p class="mwc-foot">A scroll is only worth this if you use it on the action shown, 30 minutes each. ${byXp ? '' : 'Items count at the current market price, after tax. '}Prices of lab upgrades are not in the game data, so those are not compared.</p>`;
  }

  const scrollTab = () => scrollBody(() => {});

  // The same choice as on the Scrolls page, with the shop instead of the scrolls under it.
  function tokensTab() {
    let gains = [];
    let actions = [];
    let note = '';
    const html = scrollBody((list, on, why) => { gains = list; actions = on; note = why || ''; });
    return html.split('<!--head-->')[0] + (tokenHtml(gains, actions, note) || '<p>The game data does not list the Labyrinth Shop yet. Reload the page once.</p>');
  }

  // report(gains, actions, note) hands what was worked out to the token page.
  function scrollBody(report) {
    const scrolls = scrollList(gameData);
    if (!scrolls.length) return '<p class="mwc-warn">The game data does not list any scrolls yet. Reload the page once.</p>';
    const have = stock();
    const byXp = iron();
    const work = currentWork();
    const all = byXp ? xpList() : moneyList().filter((r) => r.share < THIN);
    const tops = SKILLS.map((s) => all.find((r) => r.type === '/action_types/' + s)).filter(Boolean);
    const fight = scrollFight();
    const idOf = (r) => (r.kind || '') + r.hrid;
    let pick = prefs.scrollFor;
    if (pick === 'now' && !work) pick = 'best';
    if (pick === 'now' && work.combat) pick = 'combat';
    if (!['now', 'best', 'combat'].includes(pick) && !tops.some((r) => idOf(r) === pick)) pick = work && !work.combat ? 'now' : 'best';
    const fightName = fight ? zoneName(fight.zone, fight.tier) : 'no zone known yet';
    let h = '<div class="mwc-set">' + select('scrollFor', 'Compare for', (work && !work.combat ? option('now', 'Now: ' + work.name, pick) : '') + option('best', 'Best use of each scroll', pick) + option('combat', 'Combat: ' + fightName, pick)
      + tops.map((r) => option(idOf(r), `${cap(slugOf(r.type))}: ${r.name}`, pick)).join(''), 'wide') + '</div>' + tradeOptions() + '<!--head-->';

    const amount = (g) => (!g ? '<b class="mute">?</b>' : byXp || (!g.coins && g.xp) ? `<b class="num ${tone(g.xp)}">${signed(g.xp)} XP</b>` : `<b class="num ${g.coins ? tone(g.coins) : 'mute'}">${g.coins == null ? 'no price' : g.coins ? signed(g.coins) : '0'}</b>`);
    const row = (s, g, sub, more) => {
      const n = have[s.hrid] || 0;
      const open = more && view.row === s.hrid;
      const inner = icon(s.hrid) + `<span><span class="mwc-line"><b>${esc(itemName(s.hrid).replace(/^Scroll Of /i, ''))}</b>${amount(g)}</span><small>${esc([`You have ${full(n)}`, sub].filter(Boolean).join('. '))}.</small></span>`;
      return `<div class="mwc-item${open ? ' open' : ''}">${more ? button('row', inner, 'mwc-row', ` data-id="${esc(s.hrid)}" aria-expanded="${open}"`) : `<div class="mwc-row">${inner}</div>`}</div>${open ? `<div class="mwc-more">${more()}</div>` : ''}`;
    };
    const worth = (g) => (g ? (byXp ? g.xp : g.coins) || 0 : -1e99);
    const extraXp = (g) => (g && !byXp && g.coins && g.xp ? `${signed(g.xp)} XP` : '');
    const sorted = (list) => list.sort((a, b) => worth(b.g) - worth(a.g) || ((b.g && b.g.xp) || 0) - ((a.g && a.g.xp) || 0));

    const toScrolls = `Combat scrolls are only compared after you simulate them. ${button('scrollFight', 'Go to that', 'mwc-link', ' style="margin:0"')}`;
    if (pick === 'combat') {
      const known = fight && fightGains(fight);
      report(known ? scrolls.filter((s) => s.works(COMBAT)).map((s) => ({ s, g: known[s.slug], on: fightName })) : [], [], known ? '' : toScrolls);
      if (!fight) return h + '<p>Start a fight, or find your best zone under Combat. Then scrolls can be compared here.</p>';
      const g = fightGains(fight);
      h += fights.running ? progressBar(fights.p) + button('scrollStop', `Stop (${Math.round(fights.p * 100)}%)`, 'mwc-btn') : button('scrollRun', g ? 'Simulate again' : 'Simulate the scrolls', 'mwc-btn main');
      if (fights.error) h += `<p class="mwc-warn">${esc(fights.error)}</p>`;
      if (g) {
        h += `<p>Without scrolls this earns <b class="num ${tone(g.now)}">${signed(g.now)}/h</b> after food and drinks. Each scroll adds, in its 30 minutes:</p>`;
        for (const x of sorted(scrolls.filter((s) => s.works(COMBAT)).map((s) => ({ s, g: g[s.slug] })))) h += row(x.s, x.g, extraXp(x.g));
      } else if (!fights.running) h += '<p>Runs the same fights with and without each scroll, so give it a minute.</p>';
      return h + `<p class="mwc-foot">${fight.party ? 'You are in a party, but this counts you fighting alone. ' : ''}Drops count at what they sell for${prefs.sell === 'order' ? ' with your own listings' : ' instantly'}. Differences under 1% are luck and show as 0.</p>`;
    }

    if (pick === 'best') {
      h += '<p>What one scroll adds in its 30 minutes, on the action where it adds the most.</p>';
      const g = fightGains(fight);
      const list = scrolls.map((s) => {
        const uses = all.filter((r) => s.works(r.type)).slice(0, 80).map((r) => ({ name: r.name, g: scrollGain([s], r) })).filter((x) => x.g);
        if (g && g[s.slug]) uses.push({ name: fightName, g: g[s.slug] });
        const plain = (x) => (s.slug === 'wisdom' ? x.g.xp : worth(x.g));
        uses.sort((a, b) => plain(b) - plain(a));
        return { s, uses, g: uses[0] && uses[0].g };
      });
      report(list.filter((y) => y.uses.length).map((y) => ({ s: y.s, g: y.g, on: y.uses[0].name })), tops, g ? '' : toScrolls);
      for (const x of sorted(list.filter((y) => y.uses.length))) {
        h += row(x.s, x.g, 'Best on ' + x.uses[0].name, () => '<table><tbody>' + x.uses.slice(0, 6).map((u) => `<tr><td>${esc(u.name)}</td><td>${amount(u.g)}</td></tr>`).join('') + '</tbody></table>');
      }
      const none = list.filter((y) => !y.uses.length);
      if (none.length) h += `<p class="mwc-foot">Only for combat: ${esc(none.map((x) => itemName(x.s.hrid).replace(/^Scroll Of /i, '')).join(', '))}. Pick Combat above to see what they add.</p>`;
    } else {
      const what = pick === 'now' ? work : tops.find((r) => idOf(r) === pick);
      const list = sorted(scrolls.filter((s) => s.works(what.type)).map((s) => ({ s, g: scrollGain([s], what) })));
      report(list.map((x) => ({ s: x.s, g: x.g, on: what.name })), [what]);
      const base = profitWith(cached('plain|' + what.type, () => withoutScrolls(contextFor(what.type))), what, []);
      h += `<p>${esc(what.name)} ${byXp ? `gives <b class="num">${fmt(base.xpPerHour)} XP/h</b>` : `earns <b class="num ${tone(base.profitPerHour)}">${signed(base.profitPerHour)}/h</b>`} without scrolls. Each scroll adds, in its 30 minutes:</p>`;
      for (const x of list) h += row(x.s, x.g, extraXp(x.g));
      const helps = list.filter((x) => worth(x.g) > 0);
      if (helps.length > 1) { const g = scrollGain(helps.map((x) => x.s), what); h += `<div class="mwc-row"><span class="mwc-line"><b>All ${helps.length} that help, together</b>${amount(g)}</span></div>`; }
      const none = scrolls.filter((s) => !s.works(what.type));
      if (none.length) h += `<p class="mwc-foot">No effect here: ${esc(none.map((s) => itemName(s.hrid).replace(/^Scroll Of /i, '')).join(', '))}.</p>`;
    }
    return h + about('Scrolls do nothing in the Labyrinth or in guild trials. Extra items count at market price, with your saved loadout and drinks.');
  }

  /* ---------- new versions of this script ---------- */

  const SOURCE = 'https://raw.githubusercontent.com/vetplantje/mwi-companion/main/mwi-companion.';
  const update = Object.assign({ found: '', at: 0 }, store.get('update', {}), { busy: false, error: false });
  const newVersion = () => (update.found && versionStep(update.found, VERSION) ? update.found : '');

  // Opens Tampermonkey's install page. Nothing is installed without your own tap there.
  function openInstall() {
    const a = document.createElement('a');
    a.href = SOURCE + 'user.js';
    a.target = '_blank';
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  // go: open the install page right away if there is something new.
  function checkUpdate(go) {
    if (update.busy) return;
    Object.assign(update, { busy: true, error: false });
    const stop = new AbortController();
    const late = setTimeout(() => stop.abort(), 15000);
    fetch(SOURCE + 'meta.js', { cache: 'no-cache', signal: stop.signal })
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
      .then((text) => {
        const m = /@version\s+(\d+(?:\.\d+)*)/.exec(text);
        if (!m) throw new Error('no version in the update file');
        update.found = m[1];
        if (go && newVersion()) openInstall();
      })
      .catch((e) => { update.error = true; console.warn(LOG, 'update check', e); })
      .finally(() => {
        clearTimeout(late);
        Object.assign(update, { busy: false, at: Date.now() });
        store.set('update', { found: update.found, at: update.at });
        schedule();
      });
  }

  function updateHtml() {
    const v = newVersion();
    if (v) {
      return `<div class="mwc-row"><b class="gold">Version ${esc(v)} is out</b><small>You have ${VERSION}. Confirm the install in Tampermonkey, then reload the game.</small></div>` + button('updateOpen', 'Open the install page', 'mwc-btn main')
        + `<p class="mwc-foot" style="margin:0 0 10px">Only seeing a page of code? ${button('updateCopy', 'Copy the link', 'mwc-link', ' style="margin:0"')} and paste it in Tampermonkey under Dashboard, Utilities, install from URL.</p>`;
    }
    const last = update.error ? 'The check failed. Try again in a minute.' : update.at ? `You have the newest version, ${VERSION}. Checked ${clock(update.at)}.` : `You have version ${VERSION}.`;
    return button('updateCheck', update.busy ? 'Checking\u2026' : 'Check for updates', 'mwc-btn main') + `<p class="${update.error ? 'mwc-warn' : 'mute'}">${esc(last)}</p>`;
  }

  /* ---------- tab: Settings ---------- */

  function settingsTab() {
    return '<h3>Updates</h3>' + updateHtml() + (view.linkNote ? `<p class="up">${esc(view.linkNote)}</p>` : '') + '<h3>Prices</h3><div class="mwc-set">' + tradeToggles() + toggle('keep', 'Keep back in sell advice', prefs.keep ? '1 of each item' : 'Nothing', 'wide') + '</div>'
      + '<h3>Show in the game</h3><div class="mwc-set">' + onOff('tiles', 'Profit on skill tiles') + onOff('cards', 'Profit card on actions')
      + onOff('market', 'Price advice on the market') + onOff('labBadges', 'Labyrinth advice') + onOff('guild', 'Guild shopping list') + onOff('ranks', 'Next rank on leaderboards') + onOff('names', 'Stop times at character select') + '</div>'
      + '<h3>Help</h3>' + button('report', 'Copy a problem report', 'mwc-btn') + button('save', 'Save game data', 'mwc-btn')
      + (view.note ? `<p class="up">${esc(view.note)}</p>` : '')
      + `<p class="mwc-foot">Version ${VERSION}. Prices from ${marketTime ? esc(clock(marketTime * 1000)) : 'nowhere yet'}${marketError ? ', and the last update failed' : ''}. The report lists what the script found on the page, not your items or messages. Game data is the item and recipe list that is the same for every player.</p>`
      + '<p class="mwc-foot">This script reads and shows. The Market buttons open the game\'s own market page; everything else stays your own tap. Combat simulation by AmVoidGuy, shykai and contributors.</p>';
  }

  // Saves the game's general data (the same for every player) as a file on this device.
  function saveGameData() {
    const out = {};
    for (const key of Object.keys(gameData)) {
      if (/^(gameVersion|versionTimestamp)$/.test(key) || (/(DetailMap|DropMap|Table)$/.test(key) && !/^character/i.test(key))) out[key] = gameData[key];
    }
    const url = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'mwi-game-data-' + new Date().toISOString().slice(0, 10) + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60e3);
  }

  const problems = [];
  function problemReport() {
    const count = (sel) => document.querySelectorAll(sel).length;
    const found = {};
    for (const c of ['NavigationBar_navigationLinks', 'SkillAction_skillAction', 'SkillActionDetail_regularComponent', 'SkillActionDetail_alchemyComponent', 'MarketplacePanel_marketListings', 'MarketplacePanel_modalContent', 'GuildPanel_shopTab', 'GuildPanel_exchangeModalContent', 'LabyrinthPanel_skipThreshold', 'LabyrinthPanel_roomCell', 'LeaderboardPanel_leaderboardTable', 'Header_actionName']) found[c] = count(`[class*="${c}"]`);
    return JSON.stringify({
      version: VERSION, game: gameData && gameData.gameVersion, browser: navigator.userAgent, screen: innerWidth + 'x' + innerHeight,
      ready: player.ready, skills: Object.keys(player.levels).length, buffs: Object.keys(player.buffs), loadouts: Object.keys(player.loadouts).length,
      queue: queue().map((a) => a.actionHrid), info: Object.keys(player.info), labSettings: Object.keys(player.setting).filter((k) => /^labyrinth/.test(k)).length,
      labFields: player.lab ? Object.keys(player.lab) : null, guild: player.guild ? Object.keys(player.guild) : null, member: Boolean(player.member), shrines: Object.keys(player.shrineBuffs).length,
      buildings: Object.keys(player.buildings).length, maps: gameData ? Object.keys(gameData).filter((k) => /guild|labyrinth|talisman/i.test(k)) : null,
      prices: { file: marketTime, failed: marketError }, canOpenMarket: Boolean(gameCore()), icons: Object.keys(sprites).filter((k) => sprites[k]), scrolls: gameData ? scrollList(gameData).length : 0, labSeen, labBase, guildScript: partner() ? [partner().version, partner().plan.state, partner().running] : null, found, problems: problems.slice(-10),
    }, null, 1);
  }

  const PAGES = {
    now: nowTab, money: moneyTab, tasks: tasksTab, gear: gearTab, scrolls: scrollTab, combat: combatTab, abilities: abilitiesTab,
    lab: () => labRooms(), labgear: () => labTarget() + outfitHtml(), labsets: () => labTarget() + tuneHtml(), labwhen: () => labTarget() + honeHtml(), tokens: tokensTab,
    shrines: shrinesTab, trials: trialsTab, settings: settingsTab,
  };
  const art = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
  // Main buttons at the bottom, each with its pages on top.
  const SECTIONS = [
    { id: 'now', name: 'Now', art: 'M4 11l8-7 8 7v9h-6v-6h-4v6H4z', pages: [['now', 'Now']] },
    { id: 'skills', name: 'Skills', art: 'M5 21L15 8M8 5c5-3 11 1 12 7-3-3-6-4-9-3z', pages: [['money', 'Profit'], ['tasks', 'Tasks'], ['gear', 'Gear'], ['scrolls', 'Scrolls']] },
    { id: 'combat', name: 'Combat', art: 'M20 4l-1 5L9 19l-4-4L15 5zM4 12l8 8M6 18l-3 3', pages: [['combat', 'Zones'], ['abilities', 'Ability upgrades']] },
    { id: 'lab', name: 'Labyrinth', art: 'M4 20V4h16v16H8V8h8v8h-4v-4', pages: [['lab', 'Rooms'], ['labgear', 'Gear'], ['labsets', 'Abilities'], ['labwhen', 'Triggers'], ['tokens', 'Tokens']] },
    { id: 'guild', name: 'Guild', art: 'M12 3l8 3v6c0 5-4 8-8 9-4-1-8-4-8-9V6z', pages: [['shrines', 'Shrines'], ['trials', 'Trials']] },
  ];
  const pagesOf = (sec) => sec.pages.filter(([id]) => id !== 'trials' || partner());
  const COG = art('M4 7h9M19 7h1M4 17h1M11 17h9M16 4.5v5M8 14.5v5');

  /* ---------- the panel and its button in the game's menu ---------- */

  const ICON = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9.5" stroke="#aab6f0" stroke-width="2"/><path d="M15.8 8.2l-2.3 5.3-5.3 2.3 2.3-5.3z" fill="#4fd6b2"/></svg>';
  let panel = null;

  function openPanel(tab) {
    if (tab) prefs.tab = tab;
    view.open = true;
    view.note = '';
    drawPanel();
    drawPartner();
    const x = panel && panel.querySelector('[data-mwc=close]');
    if (x) x.focus({ preventScroll: true });
  }

  function closePanel() {
    view.open = false;
    if (panel) { panel.remove(); panel = null; }
    drawPartner();
  }

  function drawPanel() {
    if (!view.open) return;
    if (Date.now() - update.at > 6 * HOUR_MS) checkUpdate(false);
    if (!panel || !panel.isConnected) {
      panel = document.createElement('div');
      panel.className = 'mwc mwc-panel';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-label', 'Companion');
      panel.innerHTML = '<div class="mwc-top"><div><h2>Companion</h2><small></small></div>' + button('tab', COG, 'mwc-x mwc-cog', ' data-id="settings" aria-label="Settings"') + button('close', '\u2715', 'mwc-x', ' aria-label="Close"') + '</div><div class="mwc-tabs" role="tablist"></div><div class="mwc-body"></div><div class="mwc-main"></div>';
      document.body.appendChild(panel);
    }
    const sub = player.ready ? `${player.name}${marketTime ? ', prices from ' + clock(marketTime * 1000) : ', waiting for prices'}` : 'Waiting for your character';
    const small = panel.querySelector('.mwc-top small');
    if (small.textContent !== sub) small.textContent = sub;
    if (!PAGES[prefs.tab] || (prefs.tab === 'trials' && !partner())) prefs.tab = 'now';
    const page = prefs.tab;
    const section = SECTIONS.find((x) => x.pages.some(([id]) => id === page));
    if (section) prefs.pages[section.id] = page;
    const pages = section ? pagesOf(section) : [];
    write(panel.querySelector('.mwc-tabs'), pages.length < 2 ? '' : pages.map(([id, name]) => button('tab', iron() && id === 'money' ? 'Best XP' : name, '', ` data-id="${id}" role="tab" aria-selected="${page === id}"`)).join(''));
    write(panel.querySelector('.mwc-main'), SECTIONS.map((x) => button('section', art(x.art) + x.name, '', ` data-id="${x.id}"${x === section ? ' aria-current="true"' : ''}`)).join(''));
    panel.querySelector('.mwc-cog').setAttribute('aria-pressed', page === 'settings');
    const body = panel.querySelector('.mwc-body');
    let html;
    if (!gameData || !player.ready) html = '<p>Open a character first. The numbers appear once the game has loaded.</p>';
    else if (!market && page !== 'settings' && page !== 'tasks') html = `<p>${marketError ? 'The price list could not be loaded. It is tried again every 5 minutes.' : 'Loading prices.'}</p>`;
    else {
      try { html = PAGES[page](); } catch (e) { note(e, 'page ' + page); html = '<p class="mwc-warn">This page hit an error. Copy a problem report under Settings and send it to Claude.</p>'; }
    }
    if (body.dataset.tab !== page) { body.dataset.tab = page; body.scrollTop = 0; }
    write(body, html);
  }

  let floating = 0;
  function drawNav() {
    const links = [...document.querySelectorAll('[class*="NavigationBar_navigationLinks"]')].find((x) => x.offsetParent);
    let btn = document.querySelector('.mwc-nav');
    if (!links && !document.querySelector('[class*="GamePage"]')) { if (btn) btn.remove(); floating = 0; return; }
    if (!links) { if (!floating) { floating = Date.now(); return; } if (Date.now() - floating < 6000) return; }
    const host = links || document.body;
    if (btn && btn.parentElement !== host) { btn.remove(); btn = null; }
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.dataset.mwc = 'open';
      btn.setAttribute('aria-label', 'Open Companion');
      host.insertBefore(btn, links ? host.firstChild : null);
    }
    const slim = !links || host.clientWidth < 110;
    const cls = 'mwc mwc-nav' + (slim ? ' slim' : '') + (links ? '' : ' mwc-float');
    if (btn.className !== cls) btn.className = cls;
    const n = player.ready && market && gameData ? cached('badge|' + Math.floor(Date.now() / 30e3), () => todo().filter((x) => x.level === 'act').length) : 0;
    write(btn, ICON + '<span>Companion</span>' + (n ? `<i>${n}</i>` : ''));
  }

  /* ---------- skill pages ---------- */

  let nameIndex = null;
  let nameIndexFor = null;
  function actionByName(name) {
    if (nameIndexFor !== gameData) {
      nameIndex = new Map();
      // Two actions with one name cannot be told apart by name.
      for (const a of Object.values(gameData.actionDetailMap)) nameIndex.set(a.name, nameIndex.has(a.name) ? null : a.hrid);
      nameIndexFor = gameData;
    }
    return nameIndex.get(name) || null;
  }

  // Works out which action an element shows: by its English name, else from the game's own component data.
  function actionOf(el, nameSelector) {
    const nameEl = el.querySelector(nameSelector);
    const byName = nameEl && actionByName(nameEl.textContent.trim());
    if (byName) return byName;
    const key = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    let f = key && el[key];
    for (let i = 0; f && i < 8; i++, f = f.return) {
      const p = f.memoizedProps;
      if (!p || typeof p !== 'object') continue;
      for (const v of [p.actionHrid, p.actionDetail && p.actionDetail.hrid, p.action && (p.action.hrid || p.action.actionHrid)]) {
        if (typeof v === 'string' && gameData.actionDetailMap[v]) return v;
      }
    }
    return null;
  }

  function drawTiles() {
    const rows = [];
    for (const tile of document.querySelectorAll('[class*="SkillAction_skillAction"]')) {
      const hrid = prefs.tiles ? actionOf(tile, '[class*="SkillAction_name"]') : null;
      const act = hrid && gameData.actionDetailMap[hrid];
      let text = null, value = null, rank = 0;
      if (act && act.type === COMBAT) {
        const sims = Object.values(combat.rows).filter((r) => r.zone === hrid);
        const best = sims.sort((a, b) => b.total - a.total)[0];
        if (best) { text = `${fmt(best.total)} XP/h T${best.tier}`; value = 1; rank = best.total; }
      } else if (act) {
        const r = profitOf(hrid);
        if (r) { value = r.profitPerHour; text = value == null ? 'no price' : signed(value) + '/h'; rank = r.canDo && r.share < THIN ? value || 0 : 0; }
        if (r && iron()) { value = 1; text = fmt(r.xpPerHour) + ' XP/h'; rank = r.canDo ? r.xpPerHour : 0; }
      }
      const badge = tile.querySelector(':scope > .mwc-tile');
      if (text == null) { if (badge) badge.remove(); continue; }
      rows.push({ tile, badge, text, value, rank });
    }
    const top = rows.length > 1 ? rows.reduce((a, b) => (b.rank > a.rank ? b : a)) : null;
    for (const x of rows) {
      let el = x.badge;
      if (!el) {
        el = document.createElement('div');
        el.appendChild(document.createElement('span'));
        if (getComputedStyle(x.tile).position === 'static') x.tile.style.position = 'relative';
        x.tile.appendChild(el);
      }
      alive.add(el);
      const best = x === top && x.rank > 0;
      const cls = 'mwc mwc-tile' + (best ? ' best' : '');
      const text = (best ? '\u2605 ' : '') + x.text;
      if (el.className !== cls) el.className = cls;
      if (el.firstChild.className !== tone(x.value)) el.firstChild.className = tone(x.value);
      if (el.firstChild.textContent !== text) el.firstChild.textContent = text;
    }
  }

  function cardHtml(r, count) {
    if (iron()) {
      return `<div class="mwc-big num">${fmt(r.xpPerHour)} XP/h</div><div class="mute">${esc(levelText(r.type, r.xpPerHour))}</div>`
        + (count ? `<div>${esc(fmt(count))} actions: ${longTime(count / r.perHour)}</div>` : '') + `<div class="mute">${r.seconds.toFixed(2)}s per action, ${(r.efficiency * 100).toFixed(1)}% efficiency</div>`;
    }
    const v = r.profitPerHour;
    const bits = [`${fmt(r.xpPerHour)} XP/h`, levelText(r.type, r.xpPerHour)].filter(Boolean).join('. ');
    let h = `<div class="mwc-line"><span class="mwc-big num ${tone(v)}">${v == null ? 'Unknown profit' : signed(v) + '/h'}</span>${button('details', prefs.details ? 'Less' : 'Details', 'mwc-link', ` aria-expanded="${prefs.details}"`)}</div>`
      + `<div class="mute">${esc(bits)}</div>`;
    if (count) h += `<div>${esc(fmt(count))} actions: <b class="num ${tone(v)}">${v == null ? '?' : signed(r.profitPerAction * count)}</b> in ${longTime(count / r.perHour)}</div>`;
    if (r.share >= THIN && v != null) h += `<div class="gold">${esc(thinText(r))}</div>`;
    if (!prefs.details) return h;
    return h + `<div class="mwc-set">${tradeToggles()}</div>${priceWarnings(r)}${breakdown(r)}<p class="mwc-foot">Based on ${esc(setupText(r.type))}.</p>`
      + button('gearFor', 'Find gear for this', 'mwc-btn', ` data-id="${esc(r.hrid)}" style="margin:10px 0 0"`);
  }

  function placeCard(host, cls, anchor) {
    let card = host.querySelector(':scope .' + cls);
    if (!card) {
      card = document.createElement('div');
      card.className = 'mwc mwc-card ' + cls;
      if (anchor) anchor.insertAdjacentElement('afterend', card); else host.appendChild(card);
    }
    return card;
  }

  // Puts the number for all your tasks in the game's own count box. Starting stays your own tap.
  function taskFill(hrid) {
    const t = taskTotals().find((x) => x.hrid === hrid);
    const queued = t ? queuedOf(hrid) : 0;
    const add = t ? t.left - queued : 0;
    return add > 0 ? button('taskFill', `Fill in ${full(add)} for ${t.parts.length > 1 ? `your ${t.parts.length} tasks` : 'your task'}${queued ? ` (${full(queued)} queued)` : ''}`, 'mwc-btn', ` data-id="${add}" style="margin:8px 0 0"`) : '';
  }

  function drawActionCards() {
    for (const box of document.querySelectorAll('[class*="SkillActionDetail_regularComponent"]')) {
      const old = box.querySelector('.mwc-act');
      const hrid = prefs.cards ? actionOf(box, '[class*="SkillActionDetail_name"]') : null;
      const r = hrid && profitOf(hrid);
      if (!r) { if (old) old.remove(); continue; }
      const input = box.querySelector('[class*="maxActionCountInput"] input');
      write(placeCard(box, 'mwc-act', box.querySelector('[class*="SkillActionDetail_actionContainer"]')), cardHtml(r, parseCount(input && input.value)) + (input ? taskFill(hrid) : ''));
    }
    for (const box of document.querySelectorAll('[class*="SkillActionDetail_alchemyComponent"]')) {
      const old = box.querySelector('.mwc-alch');
      const pick = box.querySelector('[class*="SkillActionDetail_primaryItemSelectorContainer"]');
      const hrid = prefs.cards && !iron() && pick && !enhanced(pick) ? itemIn(pick) : null;
      const kinds = hrid && gameData.itemDetailMap[hrid] ? Object.keys(ALCHEMY_KINDS).map((k) => bestAlchemy(contextFor(ALCHEMY), k, hrid)).filter(Boolean) : [];
      if (!kinds.length) { if (old) old.remove(); continue; }
      kinds.sort((a, b) => (b.profitPerHour == null ? -1e99 : b.profitPerHour) - (a.profitPerHour == null ? -1e99 : a.profitPerHour));
      let h = `<b>${esc(itemName(hrid))}</b><table><tbody>`;
      for (const r of kinds) {
        h += `<tr><td>${cap(r.kind)}<small style="display:block">${share(r.success)} success${r.catalyst ? ', with ' + esc(itemName(r.catalyst)) : ', no catalyst'}</small></td>`
          + `<td class="num ${tone(r.profitPerHour)}"><b>${r.profitPerHour == null ? 'no price' : signed(r.profitPerHour) + '/h'}</b>${r.perItem == null ? '' : `<small style="display:block">${full(r.perItem)} each</small>`}</td></tr>`;
      }
      const sell = sellPrice(baseContext(), hrid).value;
      write(placeCard(box, 'mwc-alch', null), h + `</tbody></table><p class="mwc-foot">${sell ? `Selling it pays ${full(sell)} each. ` : ''}Based on ${esc(setupText(ALCHEMY))}.</p>`);
    }
  }

  /* ---------- market ---------- */

  const itemIn = (root) => {
    const use = root && [...root.querySelectorAll('svg use')].find((u) => !u.closest('.mwc'));
    const id = use && (use.getAttribute('href') || use.getAttribute('xlink:href') || '').split('#')[1];
    return id && /^[\w-]+$/.test(id) ? '/items/' + id : null;
  };
  const enhanced = (root) => {
    const el = root.querySelector('[class*="Item_enhancementLevel"]');
    return Boolean(el && /[1-9]/.test(el.textContent));
  };

  function drawMarketCard(listings) {
    const old = listings.querySelector(':scope > .mwc-market');
    const info = [...listings.children].find((c) => /MarketplacePanel_infoContainer/.test(c.className));
    const current = info && info.querySelector('[class*="MarketplacePanel_currentItem"]');
    const hrid = prefs.market && current && !enhanced(current) ? itemIn(current) : null;
    const r = hrid && adviceFor(hrid);
    if (!r) { if (old) old.remove(); return; }
    let card = old;
    if (!card) {
      card = document.createElement('div');
      card.className = 'mwc mwc-card mwc-market';
    }
    if (card.nextElementSibling !== info) listings.insertBefore(card, info);
    const [t, label] = MOODS[r.mood === 'low' && r.isNew ? 'falling' : r.mood];
    write(card, `<div class="mwc-line"><span><b>${esc(itemName(hrid))}</b> <span class="${t}">${label}</span></span>${button('details', prefs.details ? 'Less' : 'Details', 'mwc-link', ` aria-expanded="${prefs.details}"`)}</div>${adviceHtml(hrid, r, prefs.details)}`);
  }

  function marketWindows() {
    const own = document.querySelectorAll('[class*="MarketplacePanel_modalContent"]');
    return own.length ? own : document.querySelectorAll('[class*="Modal_modalContent"]');
  }

  const KEEP_TEXT = 'All but 1';

  // Finds the quantity row (1, box, All) of an open sell window. Buy windows are skipped.
  function sellForm(modal) {
    const buttons = [...modal.querySelectorAll('button')].filter((b) => !b.classList.contains('mwc-keep'));
    const header = modal.querySelector('[class*="MarketplacePanel_header"]');
    const selling = buttons.some((b) => /^Post Sell/i.test(b.textContent.trim())) || (header && /^Sell /i.test(header.textContent.trim()));
    if (!selling) return null;
    const all = buttons.find((b) => /^All$/i.test(b.textContent.trim()));
    let box = all && all.parentElement;
    while (box && box !== modal && !box.querySelector('input')) box = box.parentElement;
    if (!box || box === modal) return null;
    const inputs = box.querySelectorAll('input');
    // More than one box means the price would be in here too, so do not guess.
    return inputs.length === 1 ? { box, all, input: inputs[0] } : null;
  }

  function drawMarketWindow(modal) {
    const header = modal.querySelector('[class*="MarketplacePanel_header"]');
    let line = modal.querySelector('.mwc-note');
    const side = header && (/sell listing/i.test(header.textContent) ? 'sell' : /buy listing/i.test(header.textContent) ? 'buy' : '');
    const hrid = prefs.market && side && !enhanced(modal) ? itemIn(modal) : null;
    const r = hrid && adviceFor(hrid);
    if (!r || !r[side]) { if (line) line.remove(); } else {
      if (!line) {
        line = document.createElement('div');
        line.className = 'mwc mwc-note';
        header.insertAdjacentElement('afterend', line);
      }
      const more = side === 'sell' ? r.hold && `gamble: <span class="num">${full(r.hold)}</span>` : r.wait && `if you can wait: <span class="num">${full(r.wait)}</span>`;
      write(line, `Suggested price: <b class="up num">${full(r[side])}</b>${more ? ` (${more})` : ''}`);
    }
    const form = sellForm(modal);
    const btn = modal.querySelector('.mwc-keep');
    if (!form) { if (btn) btn.remove(); return; }
    // The older script has the same button.
    if (btn || modal.querySelector('.mip-keep')) return;
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'mwc-keep';
    el.dataset.mwc = 'allButOne';
    el.textContent = KEEP_TEXT;
    form.box.insertAdjacentElement('afterend', el);
  }

  function typeInto(input, text) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Uses the game's own "All" to get the exact amount, then takes one off.
  // This only changes the number in the box. Selling stays your own tap.
  function fillAllButOne(btn) {
    const modal = btn.closest('[class*="odalContent"]');
    const form = modal && sellForm(modal);
    if (!form) return;
    const say = (text) => { btn.textContent = text; setTimeout(() => { btn.textContent = KEEP_TEXT; }, 3000); };
    const before = form.input.value;
    form.all.click();
    setTimeout(() => {
      const now = sellForm(modal);
      if (!now) return;
      const digits = now.input.value.replace(/[\s.,'\u2019]/g, '');
      if (!/^\d+$/.test(digits)) { typeInto(now.input, before); say("Couldn't read the amount"); return; }
      const n = Number(digits) - 1;
      typeInto(now.input, String(Math.max(0, n)));
      if (n < 1) say('You only have 1');
    }, 60);
  }

  /* ---------- labyrinth ---------- */

  function drawLabSettings() {
    const cells = [...document.querySelectorAll('[class*="LabyrinthPanel_skipThreshold"]')];
    if (!cells.length) return;
    const byName = Object.fromEntries(labAdvice().map((r) => [r.name.toLowerCase(), r]));
    for (const cell of cells) {
      const row = cell.closest('tr') || (cell.parentElement && cell.parentElement.closest('div'));
      const text = row ? row.textContent.toLowerCase() : '';
      const r = byName[Object.keys(byName).find((n) => text.trim().startsWith(n))];
      const old = cell.querySelector('.mwc-want');
      if (!prefs.labBadges || !r || r.want == null || (r.now != null && Math.abs(r.now - r.want) <= LAB_SLACK)) { if (old) old.remove(); continue; }
      let el = old;
      if (!el) {
        el = document.createElement('span');
        el.className = 'mwc mwc-want';
        cell.insertBefore(el, cell.firstChild);
      }
      write(el, `<span class="gold">try ${r.want}</span>`);
    }
  }

  function drawLabRooms() {
    const cells = [...document.querySelectorAll('div[class*="LabyrinthPanel_roomCell"]')];
    if (!cells.length) return;
    const rooms = player.lab && Array.isArray(player.lab.roomData) ? player.lab.roomData.flat() : [];
    const fits = prefs.labBadges && rooms.length === cells.length;
    cells.forEach((cell, i) => {
      const room = fits ? rooms[i] : null;
      let c = null; // a number, or a sign to show instead
      if (room && !room.isCleared && room.recommendedLevel) {
        if (room.skillHrid) c = labChance(labSkillOf(slugOf(room.skillHrid)), room.recommendedLevel);
        else if (room.monsterHrid) c = roomChance(slugOf(room.monsterHrid), room.recommendedLevel);
      }
      const old = cell.querySelector(':scope > .mwc-cell');
      if (c == null) { if (old) old.remove(); return; }
      let el = old;
      if (!el) {
        el = document.createElement('span');
        el.className = 'mwc mwc-cell';
        if (getComputedStyle(cell).position === 'static') cell.style.position = 'relative';
        cell.appendChild(el);
      }
      write(el, typeof c === 'string' ? `<span class="mute">${c}</span>` : `<span class="${c >= 0.7 ? 'up' : c >= 0.3 ? 'gold' : 'down'}">${share(c)}</span>`);
    });
    startRooms();
  }

  /* ---------- guild: what to buy for the next shrine level ---------- */

  function shrineGoal() {
    const open = shrineRows().filter((r) => !r.maxed && !r.capped);
    const auto = open.find((r) => !r.combat) || open[0] || null;
    return { open, auto, goal: open.find((r) => r.hrid === prefs.guildGoal) || auto };
  }

  const shrineGives = (r) => r.buffs.map((b) => `+${Number(((b.flatBoostLevelBonus || b.ratioBoostLevelBonus || 0) * 100).toFixed(2))}% ${BUFF_NAMES[slugOf(b.typeHrid)] || slugOf(b.typeHrid).replace(/_/g, ' ')}`).join(', ');
  const creditName = (hrid) => itemName(hrid).replace(/ Guild Credit$/i, '').toLowerCase();
  const slowTrade = (hours) => (hours > 24 ? `<small class="gold" style="display:block">about ${longTime(hours)} of what is traded</small>` : '');

  function guildHtml() {
    const { open, auto, goal } = shrineGoal();
    if (!goal) return '<p>All shrine buffs are as high as your guild allows for now.</p>';
    const name = (r) => `${shrineName(r)} level ${r.level + 1}`;
    let h = `<div class="mwc-line"><b>What to buy</b>${button('guildAll', prefs.guildAll ? 'Less' : 'Details', 'mwc-link', ` aria-expanded="${prefs.guildAll}"`)}</div>`
      + select('guildGoal', 'Shrine buff to buy for', option('auto', 'Best next: ' + name(auto), goal.hrid === prefs.guildGoal ? '' : 'auto') + open.map((r) => option(r.hrid, name(r), prefs.guildGoal)).join(''));
    const price = goal.coins + goal.worth;
    h += `<p style="margin-top:8px">${esc(shrineGives(goal))}${goal.gain > 0 ? `, which is ${signed(goal.gain)}/h at ${esc(goal.at)}${price ? `. Pays back in ${longTime(price / goal.gain)}` : ''}` : ''}.</p>`;
    let t = '';
    for (const c of goal.costs) {
      if (!c.miss) { if (prefs.guildAll) t += `<tr><td>${icon(c.hrid, 'small')} ${cap(creditName(c.hrid))} credits</td><td class="up">you have ${fmt(c.need)}</td><td></td></tr>`; continue; }
      const lack = !prefs.guildAll ? '' : `<small style="display:block">for ${full(c.miss)} ${esc(creditName(c.hrid))} credits${c.have ? `, on top of your ${full(c.have)}` : ''}</small>`;
      for (const s of c.plan.steps) {
        const token = s.hrid === GUILD_TOKEN;
        const cost = s.own ? null : costOf(baseContext(), s.hrid, s.items);
        t += `<tr><td>${icon(s.hrid, 'small')} ${s.own ? 'Use' : 'Buy'} <b class="num">${full(s.items)}</b> ${esc(itemName(s.hrid))}${prefs.guildAll && c.plan.steps.length > 1 ? `<small style="display:block">for ${full(s.credits)} ${esc(creditName(c.hrid))} credits</small>` : lack}${s.own ? '' : slowTrade(s.hours)}`
          + `${cost && !cost.enough ? '<small class="gold" style="display:block">more than is listed now</small>' : ''}</td><td class="num">${cost ? `<b>${fmt(cost.coins)}</b>` : token ? 'your tokens' : 'yours'}</td><td>${s.own ? '' : goButton(s.hrid)}</td></tr>`;
      }
      if (c.plan.short) t += `<tr><td class="gold">${full(c.plan.short)} ${esc(creditName(c.hrid))} credits short: nothing for them is ${iron() ? 'in your inventory' : 'listed'}</td><td></td><td></td></tr>`;
    }
    if (goal.tokensShort || prefs.guildAll) t += `<tr><td>${icon(GUILD_TOKEN, 'small')} Guild tokens for the level itself</td><td class="num ${goal.tokensShort ? 'gold' : 'up'}">${goal.tokensShort ? `${full(goal.tokensShort)} short` : full(goal.tokens.need)}</td><td></td></tr>`;
    if (goal.ready) h += '<p class="up"><b>You have everything for this level.</b></p>';
    h += `<table><tbody>${t}`
      + (goal.coins ? `<tr><td><b>Total</b></td><td class="num"><b>${fmt(goal.coins)}</b></td><td></td></tr>` : '') + '</tbody></table>';
    if (!prefs.guildAll) return h;
    h += '<p style="margin:14px 0 4px"><b>Cheapest item for each credit</b></p><table><tbody>';
    for (const hrid of Object.keys(gameData.itemDetailMap).filter((x) => /_guild_credit$/.test(x))) {
      const o = iron() ? null : creditOffers(baseContext(), hrid, 1000)[0];
      h += `<tr><td>${icon(hrid, 'small')} ${cap(creditName(hrid))}<small style="display:block">${o ? `1,000 credits: ${full(o.items)} ${esc(itemName(o.hrid))}` : 'nothing listed'}</small></td><td class="num">${o ? fmt(o.coins) : ''}</td><td>${o ? goButton(o.hrid) : ''}</td></tr>`;
    }
    h += '</tbody></table>';
    return h + `<p class="mwc-foot">${iron() ? 'Uses what you own, because Ironcow characters cannot buy.' : 'Market listings only. Your own items are not counted, except guild tokens and credits you already have. Amounts are priced at the lowest listing until you have opened that item on the market.'}</p>`;
  }

  function shrinesTab() {
    if (!shrineRows().length) return '<p>No shrine information yet. Open the Guild page in the game once. Without a guild, this stays empty.</p>';
    return `<div class="mwc-card">${guildHtml()}</div>`;
  }

  function drawGuildShop() {
    for (const shop of document.querySelectorAll('[class*="GuildPanel_shopTab"]')) {
      const old = shop.querySelector('.mwc-guild');
      if (!prefs.guild || !shop.getClientRects().length || !shrineRows().length) { if (old) old.remove(); continue; }
      let card = old;
      if (!card) {
        card = document.createElement('div');
        card.className = 'mwc mwc-card mwc-guild';
        shop.insertBefore(card, shop.firstChild);
      }
      write(card, guildHtml());
    }
  }

  // Which credit an exchange window is about: by its icon, else by the first credit it names.
  function creditOf(modal) {
    const credits = Object.keys(gameData.itemDetailMap).filter((x) => /_guild_credit$/.test(x));
    const icons = new Set([...modal.querySelectorAll('svg use')].filter((u) => !u.closest('.mwc')).map((u) => '/items/' + (u.getAttribute('href') || u.getAttribute('xlink:href') || '').split('#')[1]));
    const shown = credits.filter((c) => icons.has(c));
    if (shown.length === 1) return shown[0];
    const text = [...modal.childNodes].filter((n) => !(n.classList && n.classList.contains('mwc'))).map((n) => n.textContent).join(' ').toLowerCase();
    const at = (c) => { const i = text.indexOf(itemName(c).toLowerCase()); return i < 0 ? Infinity : i; };
    const first = credits.slice().sort((a, b) => at(a) - at(b))[0];
    return first && at(first) < Infinity ? first : null;
  }

  function drawExchange(modal) {
    const old = modal.querySelector('.mwc-swap');
    const credit = prefs.guild ? creditOf(modal) : null;
    if (!credit || iron()) { if (old) old.remove(); return; }
    const { goal } = shrineGoal();
    const cost = goal && goal.costs.find((c) => c.hrid === credit);
    const miss = cost ? cost.miss : 0;
    const need = miss || 1000;
    const list = creditOffers(baseContext(), credit, need).slice(0, 4);
    const token = miss && cost.plan && cost.plan.steps.find((s) => s.hrid === GUILD_TOKEN);
    let h = `<b>Best to buy</b> <span class="mute">for ${full(need)} ${esc(creditName(credit))} credits${miss ? `, still missing for ${esc(shrineName(goal))} ${goal.level + 1}` : ''}</span>`;
    if (!list.length) h += '<p>Nothing for this credit is listed on the market.</p>';
    else {
      h += '<table><tbody>' + list.map((o, i) => `<tr><td>${icon(o.hrid, 'small')} <b class="num ${i ? '' : 'up'}">${full(o.items)}</b> ${esc(itemName(o.hrid))}${slowTrade(o.hours)}${o.enough ? '' : '<small class="gold" style="display:block">more than is listed now</small>'}</td><td class="num"><b class="${i ? '' : 'up'}">${fmt(o.coins)}</b></td><td>${goButton(o.hrid)}</td></tr>`).join('') + '</tbody></table>';
    }
    if (token) h += `<p style="margin-top:6px">You can use ${full(token.items)} guild tokens for ${full(token.credits)} of them, and keep enough for the shrine itself.</p>`;
    write(placeCard(modal, 'mwc-swap', null), h);
  }

  // Opens an item's listings. The window it was pressed in is closed first, as it would cover the market.
  function openMarket(btn, id) {
    const [hrid, enh] = id.split('::');
    const core = gameCore();
    if (!core) return;
    const box = btn.closest('[class*="Modal_modalContainer"], [class*="Modal_modal_"]');
    const close = box && box.querySelector('[class*="Modal_closeButton"]');
    if (close) close.click();
    closePanel();
    core.handleGoToMarketplace(hrid, Number(enh) || 0);
  }

  /* ---------- leaderboard: how far the next rank is ---------- */

  const toNumber = (t) => { const d = String(t).replace(/[\s,.\u202f\u00a0]/g, ''); return /^\d+$/.test(d) ? Number(d) : null; };

  // XP per hour you could make in a skill: what you do now if it trains that skill, else the best you can do.
  function skillPace(slug) {
    const type = '/action_types/' + slug;
    if (!SKILL_TYPES.includes(type)) return null;
    const now = queue().map((a) => profitOf(a.actionHrid)).find((r) => r && r.type === type);
    if (now) return now;
    return cached('pace|' + slug, () => Object.values(gameData.actionDetailMap).filter((a) => a.type === type).map((a) => profitOf(a.hrid)).filter((r) => r && r.canDo)
      .reduce((a, b) => (!a || b.xpPerHour > a.xpPerHour ? b : a), null));
  }

  function drawLeaderboard() {
    const table = [...document.querySelectorAll('[class*="LeaderboardPanel_leaderboardTable"]')].find((t) => t.offsetParent && !t.closest('[class*="GuildPanel"]'));
    const old = document.querySelector('.mwc-rank');
    const drop = () => { if (old) old.remove(); };
    if (!table || !prefs.ranks) return drop();
    const rows = [...table.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => c.textContent.trim())).filter((c) => c.length >= 3 && toNumber(c[0]) != null)
      .map((c) => ({ rank: toNumber(c[0]), name: c[1], xp: toNumber(c[c.length - 1]) }));
    const me = rows.find((r) => r.name === player.name || r.name.endsWith(player.name));
    if (!me || me.xp == null) return drop();
    const next = rows.find((r) => r.rank === me.rank - 1);
    const behind = rows.find((r) => r.rank === me.rank + 1);
    const area = table.closest('[class*="LeaderboardPanel_leaderboardPanel"]') || document;
    const picked = [...area.querySelectorAll('.Mui-selected,[aria-selected="true"]')].map((x) => x.textContent.trim().toLowerCase()).find((x) => SKILLS.includes(x));
    const pace = picked && skillPace(picked);
    let text = me.rank === 1 ? 'You are first.' : next && next.xp != null
      ? `Rank ${next.rank} is <b class="num">${fmt(next.xp - me.xp)}</b> ahead${pace ? `: ${longTime((next.xp - me.xp) / pace.xpPerHour)} of ${esc(pace.name)} at ${fmt(pace.xpPerHour)} XP/h, if they stand still` : ''}.` : '';
    if (behind && behind.xp != null) text += ` Rank ${behind.rank} is <b class="num">${fmt(me.xp - behind.xp)}</b> behind you.`;
    if (!text) return drop();
    let el = old;
    if (!el || el.nextElementSibling !== table) {
      if (el) el.remove();
      el = document.createElement('div');
      el.className = 'mwc mwc-note mwc-rank';
      table.parentElement.insertBefore(el, table);
    }
    write(el, text);
  }

  /* ---------- character select: when each character stops ---------- */

  function drawCharacters() {
    const known = Object.values(characters).filter((c) => c.name);
    if (!known.length || document.querySelector('[class*="GamePage"]')) return;
    const page = [...document.querySelectorAll('div,h1,h2')].find((e) => e.childElementCount === 0 && /^Select Character$/i.test(e.textContent.trim()));
    if (!page) return;
    for (const c of known) {
      const label = [...document.querySelectorAll('div,span')].find((e) => e.childElementCount === 0 && e.textContent.trim() === c.name && !e.closest('.mwc'));
      if (!label) continue;
      // Climb to the block that also holds "Last Online" or "Online".
      let box = label.parentElement;
      while (box && box !== document.body && !/Online/.test(box.textContent)) box = box.parentElement;
      if (!box || box === document.body || known.filter((k) => box.textContent.includes(k.name)).length > 1) continue;
      let el = box.querySelector('.mwc-stop');
      if (!prefs.names) { if (el) el.remove(); continue; }
      const s = stopTime(c);
      const left = s.at == null ? null : (s.at - Date.now()) / HOUR_MS;
      if (!el) {
        el = document.createElement('div');
        el.className = 'mwc mwc-stop';
        box.appendChild(el);
      }
      write(el, left == null ? '' : left <= 0 ? `<b class="gold">Stopped (${esc(s.why === 'queue ends' ? 'queue ended' : s.why)})</b>` : `<span class="${left < 3 ? 'gold' : 'up'}">Stops in ${fmtTime(left)}</span> <span class="mute">(${esc(s.why)})</span>`);
    }
  }

  /* =====================================================================
     5. Keeping it up to date
     ===================================================================== */

  function note(e, where) {
    const text = where + ': ' + (e && e.stack ? String(e.stack).split('\n').slice(0, 3).join(' | ') : e);
    if (problems[problems.length - 1] !== text) problems.push(text);
    console.error(LOG, where, e);
  }

  let timer = 0;
  function schedule() { if (!timer) timer = setTimeout(pass, 150); }

  const PARTS = [['menu', drawNav], ['tiles', drawTiles], ['cards', drawActionCards],
    ['market', () => document.querySelectorAll('[class*="MarketplacePanel_marketListings"]').forEach((l) => { if (l.getClientRects().length) drawMarketCard(l); })],
    ['market window', () => marketWindows().forEach(drawMarketWindow)],
    ['labyrinth settings', drawLabSettings], ['labyrinth rooms', drawLabRooms], ['guild shop', drawGuildShop],
    ['guild exchange', () => document.querySelectorAll('[class*="GuildPanel_exchangeModalContent"]').forEach(drawExchange)], ['leaderboard', drawLeaderboard], ['guild script', drawPartner], ['panel', drawPanel]];

  function pass() {
    timer = 0;
    if (document.hidden || !document.body) return;
    addStyle();
    alive = new Set();
    try { drawCharacters(); } catch (e) { note(e, 'characters'); }
    const loaded = loadGameData();
    if (loaded && !player.ready) { try { loadPlayerFromPage(); } catch (e) { note(e, 'page state'); } }
    if (player.ready) loadMarket();
    for (const [name, draw] of PARTS) {
      // Without prices and a character the numbers would be wrong, so show only the menu button and the panel.
      if (!(loaded && player.ready && market) && name !== 'menu' && name !== 'panel' && name !== 'guild script') continue;
      try { draw(); } catch (e) { note(e, name); } // one broken part must not stop the others
    }
    // The game reuses parts of the page, so something drawn earlier can end up on the wrong screen.
    for (const el of document.querySelectorAll('.mwc-tile,.mwc-act,.mwc-alch,.mwc-market,.mwc-note,.mwc-want,.mwc-cell,.mwc-stop,.mwc-guild,.mwc-swap')) if (!alive.has(el)) el.remove();
  }

  const FLIPS = { buy: ['instant', 'order'], sell: ['instant', 'order'], goal: ['main', 'xp'], limit: ['any', 'coins'], oldGear: ['sell', 'keep'], labPick: ['value', 'gain'], abilGoal: ['xp', 'money'], keep: [1, 0] };

  function onClick(e) {
    const btn = e.target.closest && e.target.closest('[data-mwc]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const { mwc: what, id } = btn.dataset;
    if (what === 'allButOne') { fillAllButOne(btn); return; }
    if (what === 'taskFill') {
      const box = btn.closest('[class*="SkillActionDetail_regularComponent"]');
      const input = box && box.querySelector('[class*="maxActionCountInput"] input');
      if (input) typeInto(input, id);
      return;
    }
    if (what === 'open') { if (view.open) closePanel(); else openPanel(); return; }
    if (what === 'close') { closePanel(); return; }
    if (what === 'goMarket') { try { openMarket(btn, id); } catch (err) { note(err, 'open market'); } return; }
    if (what === 'updateCheck') { checkUpdate(true); drawPanel(); return; }
    if (what === 'updateOpen') { openInstall(); return; }
    if (what === 'updateCopy') {
      const done = (ok) => { view.linkNote = ok ? 'Link copied.' : 'Copying was blocked by the browser.'; drawPanel(); };
      if (navigator.clipboard) navigator.clipboard.writeText(SOURCE + 'user.js').then(() => done(true), () => done(false)); else done(false);
      return;
    }
    if (what === 'save') { saveGameData(); return; }
    if (what === 'partnerOpen') { openPartner(); return; }
    if (what === 'partnerUpdate') { const g = partner(); if (g && g.news) g.news.button.click(); return; }
    if (what === 'report' || what === 'partnerReport') {
      const text = what === 'report' ? problemReport() : partnerReport();
      const done = (ok) => { view.note = ok ? 'Copied. Paste it in your chat with Claude.' : 'Copying was blocked by the browser.'; drawPanel(); };
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => done(true), () => done(false)); else done(false);
      return;
    }
    if (what === 'tab' || what === 'section') {
      const sec = what === 'section' && SECTIONS.find((x) => x.id === id);
      const last = sec && pagesOf(sec).find(([p]) => p === prefs.pages[id]);
      prefs.tab = sec ? (last || sec.pages[0])[0] : id;
      view.row = view.slot = null;
      view.opts = view.about = false;
      view.note = view.linkNote = '';
    } else if (what === 'opts' || what === 'about') view[what] = !view[what];
    else if (what === 'abilFor') {
      const [loadout, zone, tier] = id.split('|');
      Object.assign(prefs, { abilLoadout: loadout, abilZone: zone + '|' + tier, tab: 'abilities' });
      view.row = null;
      view.opts = view.about = false;
    } else if (what === 'scrollFight') Object.assign(prefs, { scrollFor: 'combat', tab: 'scrolls' });
    else if (what === 'liftRun') startLift();
    else if (what === 'liftStop') { if (lift.stop) lift.stop(); }
    else if (what === 'row') view.row = view.row === id ? null : id;
    else if (what === 'slot') view.slot = view.slot === id ? null : id;
    else if (what === 'gearFor') {
      prefs.gearSkill = slugOf(gameData.actionDetailMap[id].type);
      view.item = id;
      savePrefs();
      openPanel('gear');
      return;
    } else if (what === 'combatRun') startCombat();
    else if (what === 'combatStop') { if (combat.stop) combat.stop(); }
    else if (what === 'labRun') startLab();
    else if (what === 'labStop') { if (lab.stop) lab.stop(); }
    else if (what === 'tuneRun') startTune();
    else if (what === 'tuneStop') { if (tune.stop) tune.stop(); }
    else if (what === 'honeRun') startHone();
    else if (what === 'honeStop') { if (hone.stop) hone.stop(); }
    else if (what === 'outfitRun') startOutfit();
    else if (what === 'outfitStop') { if (outfit.stop) outfit.stop(); }
    else if (what === 'scrollRun') startScrolls();
    else if (what === 'scrollStop') { if (fights.stop) fights.stop(); }
    else if (FLIPS[what]) prefs[what] = prefs[what] === FLIPS[what][0] ? FLIPS[what][1] : FLIPS[what][0];
    else prefs[what] = !prefs[what];
    if (/^(buy|sell|keep)$/.test(what)) version++;
    savePrefs();
    pass();
  }

  function onPick(e) {
    const key = e.target.dataset && e.target.dataset.mwcPick;
    if (!key) return;
    e.stopPropagation();
    if (key === 'gearAction') view.item = e.target.value;
    else prefs[key] = key === 'labTarget' || key === 'abilStep' ? Number(e.target.value) : e.target.value;
    if (key === 'gearSkill') view.item = view.slot = null;
    if (key === 'scrollFor' || /^abil/.test(key)) view.row = null;
    if (key === 'abilLoadout') prefs.abilZone = 'auto';
    savePrefs();
    e.target.blur();
    pass();
  }

  installListener();
  document.addEventListener('click', onClick, true);
  document.addEventListener('change', onPick, true);
  document.addEventListener('input', (e) => { if (!(e.target.closest && e.target.closest('.mwc-panel'))) schedule(); }, true);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && view.open) { e.stopPropagation(); closePanel(); } }, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) rememberCharacter(true); else schedule(); });
  window.addEventListener('pagehide', () => rememberCharacter(true));
  const start = () => {
    const mine = (n) => { const el = n.nodeType === 1 ? n : n.parentElement; return Boolean(el && el.closest('.mwc')); };
    new MutationObserver((list) => { if (!timer && list.some((m) => !mine(m.target))) schedule(); })
      .observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['href', 'xlink:href'] });
    setInterval(schedule, 2000); // catches changes that do not alter the page
    schedule();
  };
  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start);
})();
