// Pure decisions for the bridge: which gig and market changes need an email, how rewards are paid,
// and which players a Reputation change lets into a night market. No Foundry globals, so it can be
// tested on its own (tests/logic.test.mjs).

const playerVisible = (gig) => ["offer", "active"].includes(gig?.status);

// Text made safe to put in a mail or chat message; a dash when there is none.
export function html(value) {
  return String(value ?? "—").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}

// ── Rewards ──────────────────────────────────────────────────────────────────

// "eb × crew" (what Night City Map writes for generated gigs), "per player", "each" and the like.
export function isPerCharacterReward(reward) {
  return /(?:[×x*]\s*(?:team|crew(?:\s+members?)?)|\bper\s+(?:player|person|character)\b|\beach\b)/i.test(String(reward ?? ""));
}

// The eddies in a reward's text: "2,000 eb", "500 eddies", or a bare number. Null when there are none.
export function parseReward(reward) {
  const text = String(reward ?? "").trim();
  const currencyMatch = text.match(/(?:^|[^\d])([\d][\d,]*)\s*(?:eb\b|edd(?:y|ies)\b)/i);
  const numericMatch = text.match(/^([\d][\d,]*)$/);
  const amountText = currencyMatch?.[1] ?? numericMatch?.[1];
  if (!amountText) return null;
  const amount = Number.parseInt(amountText.replace(/,/g, ""), 10);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
}

export function riskLevel(reward) {
  const amount = parseReward(reward);
  if (amount === null) return "Unrated";
  if (amount <= 200) return "Low / Light";
  if (amount <= 500) return "Moderate / Standard";
  if (amount <= 1000) return "High / Hard";
  return "Extreme / Deadly";
}

// Each character's share: the full amount each for a per-character reward, else an even split with
// the remainder handed out one eddie at a time.
export function splitReward(amount, actors, perCharacter) {
  if (perCharacter) return actors.map((actor) => ({ actor, amount }));
  const base = Math.floor(amount / actors.length);
  const remainder = amount % actors.length;
  return actors.map((actor, index) => ({ actor, amount: base + (index < remainder ? 1 : 0) }));
}

// ── Completion payments ──────────────────────────────────────────────────────

// What each character is owed (actor id -> eddies), fixed when the gig completes; 0 each when the
// reward names no eddies.
export function completionShares(reward, actorIds) {
  const total = parseReward(reward);
  const shares = total === null ? actorIds.map((actor) => ({ actor, amount: 0 }))
    : splitReward(total, actorIds, isPerCharacterReward(reward));
  return Object.fromEntries(shares.map(({ actor, amount }) => [actor, amount]));
}

/**
 * The shares still to pay for a pending completion: each character still there and not paid yet,
 * at the share fixed at completion. A completion saved before shares were stored gets the same
 * shares worked out from the characters it was saved with.
 * @param {object} entry - the pending completion
 * @param {{id: string}[]} actors - its characters that still exist
 * @returns {{actor: object, amount: number}[]}
 */
export function sharesOwed(entry, actors) {
  const shares = entry.shares ?? completionShares(entry.gig?.reward, entry.actorIds ?? []);
  const paid = new Set(entry.paidActorIds ?? []);
  return actors.filter((actor) => !paid.has(actor.id)).map((actor) => ({ actor, amount: shares[actor.id] ?? 0 }));
}

/**
 * What a payment attempt means for its pending completion. Paid when no one is left unpaid: the
 * completion is cleared. Otherwise it stays pending with who was paid, to be retried later, and the
 * GM is told until a whisper has gone out (the caller marks `gmTold` once it has).
 * @param {object} entry - the pending completion; not changed
 * @param {{paid: string[], failed: object[]}} result - actor ids paid this attempt, and the shares that failed
 * @returns {{entry: object|null, changed: boolean, tellGM: boolean}} the completion to keep (null to
 *   clear it), whether it differs from `entry` (so needs saving), and whether to tell the GM
 */
export function settlePayment(entry, { paid = [], failed = [] }) {
  if (!failed.length) return { entry: null, changed: true, tellGM: false };
  const before = entry.paidActorIds ?? [];
  const paidActorIds = [...new Set([...before, ...paid])];
  const changed = paidActorIds.length !== before.length;
  return { entry: changed ? { ...entry, paidActorIds } : entry, changed, tellGM: !entry.gmTold };
}

/**
 * The GM's whisper about a gig payment that did not reach some characters, so they can pay by hand.
 * @param {object} gig
 * @param {{name: string, player: string|null, amount: number}[]} failed - each unpaid character, and its player if known
 * @returns {string} the message's HTML
 */
export function unpaidWhisper(gig, failed) {
  const lines = failed.map(({ name, player, amount }) =>
    `<li>${player ? `${html(player)} (${html(name)})` : html(name)}: ${amount ? `${amount.toLocaleString()} eb` : html(gig.reward)}</li>`);
  return `<p><strong>Gig payment failed:</strong> ${html(gig.title || "Untitled gig")}</p><ul>${lines.join("")}</ul>`
    + "<p>The bridge will try again in a minute. If it keeps failing, pay by hand.</p>";
}

// How long a failed payment waits before it is tried again.
export const PAYMENT_RETRY_MS = 60_000;

/**
 * Failed payments' retry times and which failures have been logged, per gig. Kept in memory only:
 * after a reload a payment may be retried, and its failure logged, at once.
 */
export function paymentRetries(retryMs = PAYMENT_RETRY_MS) {
  const waits = new Map(); // gig id -> { until, logged: Set of actor ids }
  return {
    // Whether the gig's payment may be tried at `now`.
    due: (gigId, now) => now >= (waits.get(gigId)?.until ?? 0),
    // The payment failed at `now`: it waits before its next try. Returns the failures not logged yet.
    failed(gigId, now, failures) {
      const logged = waits.get(gigId)?.logged ?? new Set();
      waits.set(gigId, { until: now + retryMs, logged });
      const fresh = failures.filter((failure) => !logged.has(failure.actorId));
      for (const failure of fresh) logged.add(failure.actorId);
      return fresh;
    },
    // Paid, or ended: nothing is remembered for it.
    settled: (gigId) => { waits.delete(gigId); },
  };
}

// ── Gigs ─────────────────────────────────────────────────────────────────────

/**
 * Status changes that need an email, between two looks at the map's gigs (Maps of id -> gig).
 * A gig going from offer to active is an acceptance when a player was seen taking it (`takes`,
 * gig id -> user id, consumed here), or when the map's `takenBy` changed to a new name; otherwise
 * the GM handed it out, which is a briefing for the whole crew. New gigs are not included: what
 * they are depends on the GM's click (see `addedGigEvents`).
 */
export function statusTransitions(before, after, takes = new Map()) {
  const transitions = [];
  for (const [id, previous] of before) {
    const gig = after.get(id);
    if (!gig) continue;

    if (gig.status === "failed" && playerVisible(previous)) {
      transitions.push({ type: "failed", gig });
    } else if (gig.status === "done" && previous.status === "active") {
      transitions.push({ type: "completion", gig });
    } else if (gig.status === "active" && previous.status !== "active") {
      const takenByUserId = previous.status === "offer" ? takes.get(id) ?? null : null;
      const takenByName = previous.status === "offer" && !takenByUserId && gig.takenBy && gig.takenBy !== previous.takenBy
        ? gig.takenBy
        : null;
      if (takenByUserId) takes.delete(id);
      transitions.push(takenByUserId || takenByName
        ? { type: "acceptance", gig, acceptedByUserId: takenByUserId, acceptedByName: takenByName }
        : { type: "briefing", gig });
    }
  }
  return transitions;
}

/**
 * New gigs the GM's click added: a gig written with "New" is a special contract; generated gigs
 * the players can see go out together as one screamsheet.
 */
export function addedGigEvents(before, after, action) {
  const added = [...after.values()].filter((gig) => !before.has(gig.id));
  if (action === "new-quest") return added.map((gig) => ({ type: "special", gig }));
  if (action === "gen-gig" || action === "gen-gigs") {
    const visible = added.filter(playerVisible);
    return visible.length ? [{ type: "screamsheet", gigs: visible }] : [];
  }
  return [];
}

// ── Night markets ────────────────────────────────────────────────────────────

// Players let in or shut out between two looks at the markets (Maps of id -> market).
export function collectMarketAccessChanges(before, after) {
  const changes = [];
  for (const [marketId, market] of after) {
    const previous = before.get(marketId);
    if (!previous) continue;
    const previousAccess = new Set(previous.access ?? []);
    const currentAccess = new Set(market.access ?? []);
    for (const userId of currentAccess) {
      if (!previousAccess.has(userId)) changes.push({ marketId, userId, granted: true });
    }
    for (const userId of previousAccess) {
      if (!currentAccess.has(userId)) changes.push({ marketId, userId, granted: false });
    }
  }
  return changes;
}

// Changes when a market is added or its Reputation threshold is edited, but not when access is toggled.
export function marketEligibilitySignature(markets) {
  return JSON.stringify([...markets.values()]
    .map((market) => [market.id, market.rep ?? 0])
    .sort(([leftId], [rightId]) => leftId.localeCompare(rightId)));
}

/**
 * Reputation-based access. A player whose Reputation reaches a market's threshold is let in; one
 * the bridge let in that way is shut out again when it drops below. Access the GM granted or
 * revoked by hand (`overrides`) always wins, and access the GM granted is never taken away.
 * @param {object[]} markets - the map's markets; not changed
 * @param {{id: string, rep: number}[]} players
 * @param {object} autoAccess - marketId -> userId -> true, for access the bridge granted; not changed
 * @param {object} overrides - marketId -> userId -> granted, for the GM's own decisions
 * @returns {{autoAccess: object, changes: object[], mapChanged: boolean, autoAccessChanged: boolean}} the access
 *   changes to make (applied to the map with `mergeMarketAccess`) and the bridge's own record of them
 */
export function planMarketAccess({ markets, players, autoAccess, overrides }) {
  const auto = structuredClone(autoAccess ?? {});
  const changes = [];
  let autoAccessChanged = false;

  for (const market of markets ?? []) {
    if (!market?.id) continue;
    const access = new Set(market.access ?? []);
    const requiredRep = Number(market.rep ?? 0);
    const threshold = Number.isFinite(requiredRep) ? requiredRep : 0;
    const marketOverrides = overrides?.[market.id] ?? {};
    auto[market.id] ??= {};

    const set = (userId, granted) => changes.push({ marketId: market.id, userId, granted, automatic: true });

    for (const player of players) {
      const isAccessible = access.has(player.id);
      const wasAutoGranted = !!auto[market.id][player.id];

      if (Object.hasOwn(marketOverrides, player.id)) {
        const overrideAccess = !!marketOverrides[player.id];
        if (wasAutoGranted) {
          delete auto[market.id][player.id];
          autoAccessChanged = true;
        }
        if (isAccessible !== overrideAccess) set(player.id, overrideAccess);
        continue;
      }

      const qualifies = player.rep >= threshold;
      if (qualifies && !isAccessible) {
        set(player.id, true);
        auto[market.id][player.id] = true;
        autoAccessChanged = true;
      } else if (!qualifies && isAccessible && wasAutoGranted) {
        set(player.id, false);
        delete auto[market.id][player.id];
        autoAccessChanged = true;
      } else if (!isAccessible && wasAutoGranted) {
        delete auto[market.id][player.id];
        autoAccessChanged = true;
      }
    }

    if (!Object.keys(auto[market.id]).length) delete auto[market.id];
  }

  return { autoAccess: auto, changes, mapChanged: changes.length > 0, autoAccessChanged };
}

/**
 * This bridge's market access changes applied to the map's state as just read, so a save never
 * undoes what the map or another bridge (the NCI bridge's pins, say) changed meanwhile. Only the
 * access lists of the markets changed are touched; a market no longer on the map is skipped.
 * @param {object} state - Night City Map's state setting, freshly read; not changed
 * @param {{marketId: string, userId: string, granted: boolean}[]} changes
 * @returns {{state: object, changed: boolean}} the state to save, and whether it differs
 */
export function mergeMarketAccess(state, changes) {
  const current = state ?? {};
  let changed = false;
  const markets = (current.markets ?? []).map((market) => {
    const mine = changes.filter((change) => change.marketId === market?.id);
    if (!mine.length) return market;
    const access = new Set(market.access ?? []);
    for (const { userId, granted } of mine) {
      if (granted) access.add(userId);
      else access.delete(userId);
    }
    const before = market.access ?? [];
    if (access.size === before.length && before.every((userId) => access.has(userId))) return market;
    changed = true;
    return { ...market, access: [...access] };
  });
  return changed ? { state: { ...current, markets }, changed } : { state: current, changed };
}

// The key, on globalThis, of the chain both bridges put their writes of Night City Map's state on.
export const MAP_STATE_WRITES = "nightCityMapStateWrites";

/**
 * Run `write` once every earlier write of Night City Map's state on this client has finished, failed
 * or not. On v12 a world setting's value only changes here when the server replies, so a write that
 * started sooner could still read the state as it was before the last save; one at a time, each
 * write reads the state the last one left. The NCI bridge chains its writes on the same key.
 * @param {() => any} write - reads the map's state, merges and saves
 * @param {object} [holder] - where the chain is kept (globalThis; a plain object in tests)
 * @returns {Promise} what `write` returns, or its failure; the chain itself carries on
 */
export function writeMapStateInTurn(write, holder = globalThis) {
  const run = Promise.resolve(holder[MAP_STATE_WRITES]).catch(() => {}).then(write);
  holder[MAP_STATE_WRITES] = run.catch(() => {});
  return run;
}

// Messenger refuses a subject over 200 characters, which a long gig title can reach.
export const mailSubject = (subject) => String(subject ?? "").slice(0, 190);

// The characters a mail reaches, once each: a group's members who are contacts with no character have no list to add to.
export const pushTargets = (recipients) => [...new Set((recipients ?? []).map((r) => r?.actorId).filter(Boolean))];

// ── Waiting for Night City Map ───────────────────────────────────────────────

// How long the bridge waits for Night City Map's API to appear before giving up.
export const MAP_WAIT_LIMIT_MS = 60_000;

// Whether to keep waiting for the map's API, given when the wait started and the time now.
export const keepWaitingForMap = (startedAt, now, limitMs = MAP_WAIT_LIMIT_MS) => now - startedAt < limitMs;
