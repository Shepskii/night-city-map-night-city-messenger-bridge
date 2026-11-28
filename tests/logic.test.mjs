import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mailSubject, pushTargets, keepWaitingForMap, MAP_WAIT_LIMIT_MS,
  isPerCharacterReward, parseReward, riskLevel, splitReward, completionShares, sharesOwed, settlePayment, paymentRetries, unpaidWhisper,
  statusTransitions, addedGigEvents, collectMarketAccessChanges, marketEligibilitySignature, planMarketAccess,
  mergeMarketAccess, writeMapStateInTurn, MAP_STATE_WRITES,
} from "../scripts/logic.js";

const gig = (id, status, extra = {}) => ({ id, status, title: `Gig ${id}`, ...extra });
const byId = (...list) => new Map(list.map((entry) => [entry.id, entry]));
const summary = (transitions) => transitions.map((t) => [t.type, t.gig?.id ?? t.gigs.map((g) => g.id).join(",")]);

// ── Rewards ──────────────────────────────────────────────────────────────────

test("rewards: eddies are read from the text, and anything else pays nothing", () => {
  assert.equal(parseReward("2,000 eb"), 2000);
  assert.equal(parseReward("Pays 500 eddies on delivery"), 500);
  assert.equal(parseReward("1 eddy"), 1);
  assert.equal(parseReward("750"), 750);
  assert.equal(parseReward("1500 eb × crew (hard)"), 1500);
  assert.equal(parseReward("A favour"), null);
  assert.equal(parseReward("0 eb"), null);
  assert.equal(parseReward(""), null);
  assert.equal(parseReward(undefined), null);
});

test("rewards: a crew reward is paid to each character, anything else is a team total", () => {
  for (const text of ["500 eb × crew (easy)", "500 eb x team", "500 eb * crew members", "500 eb per player", "500 eb each"]) {
    assert.equal(isPerCharacterReward(text), true, text);
  }
  for (const text of ["500 eb", "500 eb for the crew", "Teamwork pays 500 eb"]) {
    assert.equal(isPerCharacterReward(text), false, text);
  }
});

test("rewards: a team total splits evenly, the remainder one eddie at a time", () => {
  assert.deepEqual(splitReward(1000, ["a", "b", "c"], false).map((s) => s.amount), [334, 333, 333]);
  assert.deepEqual(splitReward(500, ["a", "b"], true).map((s) => s.amount), [500, 500]);
});

test("rewards: the risk band follows the payout", () => {
  assert.deepEqual(["150 eb", "200 eb", "400 eb", "1,000 eb", "1,001 eb", "A favour"].map(riskLevel),
    ["Low / Light", "Low / Light", "Moderate / Standard", "High / Hard", "Extreme / Deadly", "Unrated"]);
});

// ── Completion payments ─────────────────────────────────────────────────────

const pending = (extra = {}) => ({ gig: gig("g", "done"), fixerId: "f", actorIds: ["a", "b"], noticeSent: true, ...extra });
const share = (actor, amount) => ({ actor: { id: actor, name: actor.toUpperCase() }, amount });

test("a payment that goes through to everyone clears the completion, with no message", () => {
  assert.deepEqual(settlePayment(pending(), { paid: ["a", "b"], failed: [] }), { entry: null, changed: true, tellGM: false });
});

test("a first failure keeps the completion pending with who was paid, and asks to tell the GM", () => {
  const failed = [{ actorId: "b", name: "B", amount: 500 }];
  const out = settlePayment(pending(), { paid: ["a"], failed });
  assert.deepEqual(out, { entry: { ...pending(), paidActorIds: ["a"] }, changed: true, tellGM: true },
    "the GM is only marked as told once the whisper is sent");
});

test("a repeated failure changes nothing and does not tell the GM again", () => {
  const entry = pending({ paidActorIds: ["a"], gmTold: true });
  const out = settlePayment(entry, { paid: [], failed: [{ actorId: "b", name: "B", amount: 500 }] });
  assert.deepEqual(out, { entry, changed: false, tellGM: false });
});

test("a payment already recorded as it went through is not a change", () => {
  const entry = pending({ paidActorIds: ["a"], gmTold: true });
  assert.equal(settlePayment(entry, { paid: ["a"], failed: [{ actorId: "b", name: "B", amount: 500 }] }).changed, false);
});

test("a failure whose whisper was never sent asks to tell the GM again", () => {
  const entry = pending({ paidActorIds: ["a"] });
  const out = settlePayment(entry, { paid: [], failed: [{ actorId: "b", name: "B", amount: 500 }] });
  assert.deepEqual([out.changed, out.tellGM], [false, true]);
});

test("success after a failure clears the completion, with no further message", () => {
  const entry = pending({ paidActorIds: ["a"], gmTold: true });
  assert.deepEqual(settlePayment(entry, { paid: ["b"], failed: [] }), { entry: null, changed: true, tellGM: false });
});

test("the input completion is not changed", () => {
  const entry = pending();
  settlePayment(entry, { paid: ["a"], failed: [{ actorId: "b", name: "B", amount: 1 }] });
  assert.deepEqual(entry, pending());
});

const actor = (id) => ({ id, name: id.toUpperCase() });
const owedSummary = (shares) => shares.map((s) => [s.actor.id, s.amount]);

test("each character's share is fixed when the gig completes", () => {
  assert.deepEqual(completionShares("1,000 eb", ["a", "b", "c"]), { a: 334, b: 333, c: 333 });
  assert.deepEqual(completionShares("500 eb × crew", ["a", "b"]), { a: 500, b: 500 });
  assert.deepEqual(completionShares("A favour", ["a", "b"]), { a: 0, b: 0 }, "no eddies to pay");
});

test("a retry pays only the characters not paid yet, at the share fixed at completion", () => {
  const entry = pending({ gig: gig("g", "done", { reward: "1000 eb" }), actorIds: ["a", "b", "c"], shares: { a: 334, b: 333, c: 333 } });
  assert.deepEqual(owedSummary(sharesOwed(entry, ["a", "b", "c"].map(actor))), [["a", 334], ["b", 333], ["c", 333]], "nobody paid yet");
  // A was paid, then C's character was deleted: B still gets their own share, not half the reward.
  assert.deepEqual(owedSummary(sharesOwed({ ...entry, paidActorIds: ["a"] }, ["a", "b"].map(actor))), [["b", 333]]);
});

test("a completion saved before shares were stored is paid the shares it had at completion", () => {
  const entry = pending({ gig: gig("g", "done", { reward: "1000 eb" }), actorIds: ["a", "b", "c"], paidActorIds: ["a"] });
  assert.deepEqual(owedSummary(sharesOwed(entry, ["a", "b"].map(actor))), [["b", 333]]);
});

test("a failed payment is tried again at most once a minute", () => {
  const retries = paymentRetries();
  const failed = [{ actorId: "b", name: "B", amount: 500 }];
  assert.equal(retries.due("g", 0), true, "a first try is due at once");
  retries.failed("g", 1_000, failed);
  assert.equal(retries.due("g", 1_000 + 59_999), false);
  assert.equal(retries.due("g", 1_000 + 60_000), true);
  assert.equal(retries.due("other", 1_000), true, "other gigs are not held back");
});

test("a payment failure is logged once, not on every retry", () => {
  const retries = paymentRetries();
  const b = { actorId: "b", name: "B", amount: 500 };
  const c = { actorId: "c", name: "C", amount: 500 };
  assert.deepEqual(retries.failed("g", 0, [b]), [b]);
  assert.deepEqual(retries.failed("g", 60_000, [b]), []);
  assert.deepEqual(retries.failed("g", 120_000, [b, c]), [c], "a new failure is still logged");
});

test("a settled payment is forgotten", () => {
  const retries = paymentRetries();
  const b = { actorId: "b", name: "B", amount: 500 };
  retries.failed("g", 0, [b]);
  retries.settled("g");
  assert.equal(retries.due("g", 1), true);
  assert.deepEqual(retries.failed("g", 1, [b]), [b]);
});

test("the GM's whisper names the gig, and each unpaid player with their character and amount", () => {
  const content = unpaidWhisper(gig("g", "done", { title: "Heist <one>", reward: "A favour" }), [
    { actorId: "b", name: "Blue", player: "Sam", amount: 1500 },
    { actorId: "c", name: "Cyan", player: null, amount: 0 },
  ]);
  assert.match(content, /Gig payment failed:<\/strong> Heist &lt;one&gt;/);
  assert.match(content, /<li>Sam \(Blue\): 1,500 eb<\/li>/);
  assert.match(content, /<li>Cyan: A favour<\/li>/, "no player found, and no eddies: the reward as written");
});

// ── Gig status changes ──────────────────────────────────────────────────────

test("a gig that fails, completes, or is handed out needs an email", () => {
  const before = byId(gig("a", "active"), gig("b", "offer"), gig("c", "active"), gig("d", "hidden"), gig("e", "offer"));
  const after = byId(gig("a", "done"), gig("b", "failed"), gig("c", "failed"), gig("d", "active"), gig("e", "active"));
  assert.deepEqual(summary(statusTransitions(before, after)),
    [["completion", "a"], ["failed", "b"], ["failed", "c"], ["briefing", "d"], ["briefing", "e"]]);
});

test("changes that are not news send nothing", () => {
  const before = byId(gig("a", "hidden"), gig("b", "offer"), gig("c", "done"), gig("gone", "active"), gig("d", "active"));
  const after = byId(gig("a", "failed"), gig("b", "done"), gig("c", "failed"), gig("d", "active", { title: "Renamed" }), gig("new", "active"));
  assert.deepEqual(statusTransitions(before, after), [], "a hidden gig failing, a gig finished without being run, a reversal, a deletion, an edit, a new gig");
});

test("a gig a player was seen taking is their acceptance", () => {
  const takes = new Map([["a", "user-v"]]);
  const [t] = statusTransitions(byId(gig("a", "offer")), byId(gig("a", "active", { takenBy: "V" })), takes);
  assert.deepEqual([t.type, t.acceptedByUserId, t.acceptedByName], ["acceptance", "user-v", null]);
  assert.equal(takes.size, 0, "the take is used up");
});

test("a player taking a gig again is still an acceptance, not a briefing for the whole crew", () => {
  // The map keeps `takenBy` when the GM puts a taken gig back on offer, so the name does not change.
  const before = byId(gig("a", "offer", { takenBy: "V" }));
  const after = byId(gig("a", "active", { takenBy: "V" }));
  assert.deepEqual(summary(statusTransitions(before, after, new Map([["a", "user-v"]]))), [["acceptance", "a"]]);
  assert.deepEqual(summary(statusTransitions(before, after)), [["briefing", "a"]], "with no take seen, the GM handed it out");
});

test("a new taker's name is an acceptance even when the take itself was not seen", () => {
  const [t] = statusTransitions(byId(gig("a", "offer", { takenBy: "Jackie" })), byId(gig("a", "active", { takenBy: "V" })));
  assert.deepEqual([t.type, t.acceptedByUserId, t.acceptedByName], ["acceptance", null, "V"]);
});

// ── New gigs ─────────────────────────────────────────────────────────────────

test("a gig the GM writes is a special contract; generated gigs players can see are one screamsheet", () => {
  const before = byId(gig("old", "offer"));
  const after = byId(gig("old", "offer"), gig("n1", "hidden"), gig("n2", "offer"), gig("n3", "active"));
  assert.deepEqual(summary(addedGigEvents(before, after, "new-quest")), [["special", "n1"], ["special", "n2"], ["special", "n3"]]);
  assert.deepEqual(summary(addedGigEvents(before, after, "gen-gigs")), [["screamsheet", "n2,n3"]]);
  assert.deepEqual(addedGigEvents(before, byId(gig("old", "offer"), gig("n1", "hidden")), "gen-gig"), [], "only hidden gigs: no screamsheet");
  assert.deepEqual(addedGigEvents(before, after, "quest-status"), [], "other clicks add nothing");
});

// ── Night markets ────────────────────────────────────────────────────────────

test("access changes list who was let in and who was shut out", () => {
  const before = byId({ id: "m", access: ["u1", "u2"] }, { id: "old", access: [] });
  const after = byId({ id: "m", access: ["u2", "u3"] }, { id: "new", access: ["u1"] });
  assert.deepEqual(collectMarketAccessChanges(before, after), [
    { marketId: "m", userId: "u3", granted: true },
    { marketId: "m", userId: "u1", granted: false },
  ]);
});

test("the eligibility signature changes with a new market or threshold, not with access", () => {
  const sig = marketEligibilitySignature(byId({ id: "b", rep: 2, access: [] }, { id: "a", rep: 0 }));
  assert.equal(sig, marketEligibilitySignature(byId({ id: "a", rep: 0 }, { id: "b", rep: 2, access: ["u1"] })));
  assert.notEqual(sig, marketEligibilitySignature(byId({ id: "a", rep: 0 }, { id: "b", rep: 3 })));
  assert.notEqual(sig, marketEligibilitySignature(byId({ id: "a", rep: 0 }, { id: "b", rep: 2 }, { id: "c" })));
});

test("Reputation lets a player in, and shuts them out again only if it let them in", () => {
  const markets = [{ id: "m", rep: 3, access: ["gmGranted"] }];
  const players = [{ id: "rich", rep: 4 }, { id: "poor", rep: 1 }, { id: "gmGranted", rep: 0 }];
  const first = planMarketAccess({ markets, players, autoAccess: {}, overrides: {} });
  assert.deepEqual(first.changes, [{ marketId: "m", userId: "rich", granted: true, automatic: true }]);
  const afterFirst = mergeMarketAccess({ markets }, first.changes).state.markets;
  assert.deepEqual(afterFirst[0].access.sort(), ["gmGranted", "rich"]);
  assert.deepEqual(first.autoAccess, { m: { rich: true } });
  assert.deepEqual(markets[0].access, ["gmGranted"], "the input is not changed");

  const dropped = planMarketAccess({
    markets: afterFirst, players: [{ id: "rich", rep: 2 }, { id: "gmGranted", rep: 0 }], autoAccess: first.autoAccess, overrides: {},
  });
  assert.deepEqual(dropped.changes, [{ marketId: "m", userId: "rich", granted: false, automatic: true }]);
  assert.deepEqual(mergeMarketAccess({ markets: afterFirst }, dropped.changes).state.markets[0].access, ["gmGranted"], "access the GM gave is never taken away");
  assert.deepEqual(dropped.autoAccess, {});
});

test("the GM's own decision beats Reputation either way", () => {
  const markets = [{ id: "m", rep: 3, access: ["banned"] }];
  const out = planMarketAccess({
    markets,
    players: [{ id: "banned", rep: 9 }, { id: "invited", rep: 0 }],
    autoAccess: { m: { banned: true } },
    overrides: { m: { banned: false, invited: true } },
  });
  assert.deepEqual(out.changes.map((c) => [c.userId, c.granted]), [["banned", false], ["invited", true]]);
  assert.deepEqual(out.autoAccess, {}, "an overridden player is no longer counted as the bridge's");
  assert.equal(out.mapChanged, true);

  const quiet = planMarketAccess({ markets: mergeMarketAccess({ markets }, out.changes).state.markets, players: [{ id: "invited", rep: 0 }], autoAccess: {}, overrides: { m: { invited: true } } });
  assert.deepEqual([quiet.changes, quiet.mapChanged, quiet.autoAccessChanged], [[], false, false], "nothing to do once settled");
});

test("market access is merged into the latest map state, keeping everything else in it", () => {
  // As read just before saving: the NCI bridge's pins and categories, the map's own gigs and settings,
  // and a market whose name the GM edited since the bridge planned its change.
  const latest = {
    quests: [gig("q", "active")],
    pins: [{ id: "nci-pin", cat: "nci" }],
    cats: [{ id: "nci", name: "Investments" }],
    poi: { afterlife: { name: "The Afterlife" } },
    markets: [
      { id: "m", name: "Renamed market", rep: 3, access: ["gm-granted"] },
      { id: "other", name: "Other", rep: 0, access: ["u1"] },
    ],
  };
  const before = structuredClone(latest);
  const out = mergeMarketAccess(latest, [
    { marketId: "m", userId: "rich", granted: true },
    { marketId: "other", userId: "u1", granted: false },
    { marketId: "deleted", userId: "u1", granted: true },
  ]);
  assert.equal(out.changed, true);
  assert.deepEqual(out.state, {
    ...before,
    markets: [
      { id: "m", name: "Renamed market", rep: 3, access: ["gm-granted", "rich"] },
      { id: "other", name: "Other", rep: 0, access: [] },
    ],
  });
  assert.deepEqual(latest, before, "the state read is not changed");
});

test("market access already as planned leaves the map state alone", () => {
  const latest = { pins: [], markets: [{ id: "m", access: ["u1"] }] };
  const out = mergeMarketAccess(latest, [{ marketId: "m", userId: "u1", granted: true }, { marketId: "m", userId: "u2", granted: false }]);
  assert.deepEqual([out.changed, out.state], [false, latest]);
  assert.deepEqual(mergeMarketAccess(undefined, []), { state: {}, changed: false }, "no state yet");
});

// ── Writing the map's state in turn ─────────────────────────────────────────

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a map write waits for the one before it to finish", async () => {
  const holder = {};
  const first = deferred();
  const order = [];
  const one = writeMapStateInTurn(() => { order.push("first starts"); return first.promise; }, holder);
  const two = writeMapStateInTurn(() => { order.push("second starts"); }, holder);
  await tick();
  assert.deepEqual(order, ["first starts"]);
  first.resolve();
  await Promise.all([one, two]);
  assert.deepEqual(order, ["first starts", "second starts"]);
});

test("a failed map write fails for its caller, and the next write still runs", async () => {
  const holder = {};
  const failing = writeMapStateInTurn(() => { throw new Error("refused"); }, holder);
  const next = writeMapStateInTurn(() => "saved", holder);
  await assert.rejects(failing, /refused/);
  assert.equal(await next, "saved");
});

test("map writes wait for the other bridge's, which share the same chain", async () => {
  const other = deferred();
  const holder = { [MAP_STATE_WRITES]: other.promise };
  assert.equal(MAP_STATE_WRITES, "nightCityMapStateWrites", "the key the NCI bridge uses too");
  let started = false;
  const mine = writeMapStateInTurn(() => { started = true; }, holder);
  await tick();
  assert.equal(started, false);
  other.reject(new Error("the other bridge's save failed"));
  await mine;
  assert.equal(started, true);
});

test("a subject is kept within Messenger's limit", () => {
  assert.equal(mailSubject("x".repeat(500)).length, 190);
  assert.equal(mailSubject("Short"), "Short");
  assert.equal(mailSubject(undefined), "");
});

test("a fixer goes to each character a mail reaches, once", () => {
  assert.deepEqual(pushTargets([{ actorId: "a" }, { actorId: "b", contactId: "x" }, { actorId: "a" }, { actorId: null, contactId: "c" }, null]), ["a", "b"]);
  assert.deepEqual(pushTargets(undefined), []);
});

test("the wait for Night City Map's API stops after about a minute", () => {
  assert.equal(MAP_WAIT_LIMIT_MS, 60_000);
  assert.equal(keepWaitingForMap(1_000, 1_000), true, "just started");
  assert.equal(keepWaitingForMap(1_000, 60_999), true, "still within the limit");
  assert.equal(keepWaitingForMap(1_000, 61_000), false, "the limit is reached");
  assert.equal(keepWaitingForMap(0, 5_000, 3_000), false, "a shorter limit");
});
