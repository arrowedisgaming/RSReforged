import { beforeEach, expect, it, vi } from "vitest";
import { setupFoundryEnv } from "./helpers/foundry-env.mjs";

// Issue #48: deleting an RSR usage card deletes the rolls folded into it, across clients.

const USERS = {
    player: { id: "player", isGM: false },
    other: { id: "other", isGM: false },
    gm: { id: "gm", isGM: true }
};

let world;

beforeEach(async () => {
    vi.resetModules();
    await setupFoundryEnv();
    world = createWorld();
});

/**
 * A server and its connected clients. Each client has its own module instance, its own
 * message collection and its own user, and shares nothing with the others but the server.
 * Deletion follows Foundry: the whole batch leaves every collection, then each client
 * fires its delete hook per document with the requesting user's ID.
 */
function createWorld() {
    const sources = new Map();
    const clients = [];
    const deletions = [];
    const updates = [];

    function documentFor(source) {
        return {
            ...structuredClone(source),
            canUserModify: (user, action) => ["delete", "update"].includes(action) && (user.isGM || user.id === source.author)
        };
    }

    async function connect(userKey) {
        vi.resetModules();
        const cleanup = await import("../src/utils/native-cleanup.js");
        const user = USERS[userKey];
        const users = new Map(Object.values(USERS).map(u => [u.id, u]));
        const client = { user, cleanup, connected: true };
        client.game = {
            ...globalThis.game,
            user,
            users,
            messages: new Map([...sources].map(([id, source]) => [id, documentFor(source)]))
        };
        Object.defineProperty(users, "activeGM", {
            get: () => clients.find(c => c.connected && c.user.isGM) ? { isSelf: client.user.isGM } : null
        });
        clients.push(client);
        return client;
    }

    function as(client) {
        globalThis.game = client.game;
        return client;
    }

    async function deleteDocuments(ids, requester) {
        deletions.push({ by: requester.id, ids: [...ids] });
        // A round trip: requests sent at the same time all leave before any is applied.
        await Promise.resolve();
        for (const id of ids) {
            if (!sources.has(id)) throw new Error(`ChatMessage ${id} does not exist`);
            const source = sources.get(id);
            if (!requester.isGM && source.author !== requester.id) throw new Error(`${requester.id} may not delete ${id}`);
        }
        const deleted = ids.map(id => sources.get(id));
        ids.forEach(id => sources.delete(id));
        for (const client of clients) {
            for (const id of ids) client.game.messages.delete(id);
        }
        const pending = [];
        for (const client of clients.filter(c => c.connected && c.deliver !== false)) {
            for (const source of deleted) {
                as(client);
                pending.push(client.cleanup.cascadeUsageDeletion(documentFor(source), requester.id));
            }
        }
        await Promise.all(pending);
    }

    globalThis.ChatMessage = {
        implementation: {
            deleteDocuments: async ids => deleteDocuments(ids, globalThis.game.user),
            // Recorded only: deletion cleanup must never write to existing messages.
            updateDocuments: async (changes, options) => {
                updates.push({ by: globalThis.game.user.id, changes, options });
            }
        }
    };

    return {
        sources, clients, deletions, updates, connect, as,
        add(source) {
            sources.set(source.id, { flags: {}, system: {}, ...source });
            for (const client of clients) client.game.messages.set(source.id, documentFor(sources.get(source.id)));
        },
        /** A user deletes documents through their own client. */
        async remove(client, ids) {
            as(client);
            await globalThis.ChatMessage.implementation.deleteDocuments(ids);
        }
    };
}

const rsrUsage = (id, author) => ({ id, author, type: "usage", flags: { rsreforged: { workflowVersion: 2, quickRoll: true } } });
const vanillaUsage = (id, author) => ({ id, author, type: "usage" });
/** A roll created by this version from an RSR card. */
const folded = (id, parent, author, type = "damage") => ({
    id, author, type, system: { origin: parent }, flags: { rsreforged: { workflowVersion: 2, parentId: parent, deleteWithParent: true } }
});
/** A quick roll created before this version: linked, but never deleted without its card. */
const oldFolded = (id, parent, author, type = "damage") => ({
    id, author, type, system: { origin: parent }, flags: { rsreforged: { workflowVersion: 2, parentId: parent } }
});
const unlinked = (id, parent, author, type = "damage") => ({ id, author, type, system: { origin: parent } });

it("the deleting player removes its own rolls and the GM independently removes the rest, with no shared state", async () => {
    const [player, gm] = [await world.connect("player"), await world.connect("gm")];
    world.add(rsrUsage("card", "player"));
    world.add(folded("attack", "card", "player", "attack"));
    world.add(folded("gm-damage", "card", "gm"));

    await world.remove(player, ["card"]);

    expect(world.sources.size).toBe(0);
    expect(world.deletions).toEqual([
        { by: "player", ids: ["card"] },
        { by: "player", ids: ["attack"] },
        { by: "gm", ids: ["gm-damage"] }
    ]);
    expect(player.game.messages.size + gm.game.messages.size).toBe(0);
});

it("leaves rolls it may not delete for the next GM when none is online, who removes them at ready", async () => {
    const player = await world.connect("player");
    world.add(rsrUsage("card", "player"));
    world.add(folded("attack", "card", "player", "attack"));
    world.add(folded("other-damage", "card", "other"));

    await world.remove(player, ["card"]);
    expect([...world.sources.keys()]).toEqual(["other-damage"]);
    world.as(player);
    expect(player.cleanup.isOrphanedRoll(player.game.messages.get("other-damage"))).toBe(true);

    const gm = world.as(await world.connect("gm"));
    await gm.cleanup.deleteOrphanedRolls();
    expect(world.sources.size).toBe(0);
    expect(world.deletions.at(-1)).toEqual({ by: "gm", ids: ["other-damage"] });
});

it("recovers when the deleting client disconnects before its cascade: the GM removes the rest, then the remainder at its next ready", async () => {
    const [player, gm] = [await world.connect("player"), await world.connect("gm")];
    world.add(rsrUsage("card", "player"));
    world.add(folded("attack", "card", "player", "attack"));
    world.add(folded("gm-damage", "card", "gm"));
    player.deliver = false;

    await world.remove(player, ["card"]);
    // The GM never deletes what the player could, so the two never race.
    expect([...world.sources.keys()]).toEqual(["attack"]);

    world.as(gm);
    await gm.cleanup.deleteOrphanedRolls();
    expect(world.sources.size).toBe(0);
});

it("does nothing more after a cleared log, where every roll left with its card", async () => {
    const gm = await world.connect("gm");
    await world.connect("player");
    world.add(rsrUsage("card", "player"));
    world.add(folded("attack", "card", "player", "attack"));
    world.add(folded("damage", "card", "player"));

    await world.remove(gm, ["card", "attack", "damage"]);

    expect(world.deletions).toEqual([{ by: "gm", ids: ["card", "attack", "damage"] }]);
});

it("tolerates two sessions of the same user deleting the same rolls at once", async () => {
    const [tab, otherTab] = [await world.connect("player"), await world.connect("player")];
    world.add(rsrUsage("card", "player"));
    world.add(folded("attack", "card", "player", "attack"));
    const warn = vi.spyOn((await import("../src/utils/log.js")).LogUtility, "logWarning");

    await world.remove(tab, ["card"]);

    expect(world.sources.size).toBe(0);
    expect(otherTab.game.messages.size).toBe(0);
    expect(warn).not.toHaveBeenCalled();
});

it("never deletes rolls without evidence of belonging to the deleted RSR card", async () => {
    const [player, gm] = [await world.connect("player"), await world.connect("gm")];
    world.add(rsrUsage("card", "player"));
    world.add(vanillaUsage("vanilla", "gm"));
    // A GM's vanilla roll, its card deleted long ago, with no RSR link.
    world.add(unlinked("old-vanilla", "gone", "gm"));
    // Linked to the deleted card, but its native origin names another card.
    world.add({ ...folded("mismatch", "card", "gm"), system: { origin: "vanilla" } });
    // A vanilla card's own roll.
    world.add(unlinked("vanilla-damage", "vanilla", "gm"));
    // A player's link on their own message can only affect that message.
    world.add(folded("self-linked", "card", "player"));

    await world.remove(player, ["card"]);
    world.as(gm);
    await gm.cleanup.deleteOrphanedRolls();

    expect([...world.sources.keys()].sort()).toEqual(["mismatch", "old-vanilla", "vanilla", "vanilla-damage"]);
    world.as(player);
    expect(player.cleanup.isOrphanedRoll(player.game.messages.get("old-vanilla"))).toBe(false);
    expect(player.cleanup.isOrphanedRoll(player.game.messages.get("mismatch"))).toBe(false);
});

it("deletes rolls made before this version with their card, matching an older Damage-button roll by its native origin", async () => {
    const [player, gm] = [await world.connect("player"), await world.connect("gm")];
    world.add(rsrUsage("card", "player"));
    world.add(vanillaUsage("vanilla", "gm"));
    world.add(oldFolded("old-quick", "card", "player", "attack"));
    world.add(unlinked("old-manual", "card", "player"));
    world.add(unlinked("gm-old-manual", "card", "gm"));
    world.add(unlinked("vanilla-damage", "vanilla", "gm"));

    await world.remove(player, ["card"]);

    expect([...world.sources.keys()].sort()).toEqual(["vanilla", "vanilla-damage"]);
    expect(world.deletions).toEqual([
        { by: "player", ids: ["card"] },
        { by: "player", ids: ["old-quick", "old-manual"] },
        { by: "gm", ids: ["gm-old-manual"] }
    ]);
    expect(world.updates).toEqual([]);
});

it("lets only the active GM run the ready cleanup", async () => {
    const player = world.as(await world.connect("player"));
    world.add(folded("orphan", "gone", "player"));

    await player.cleanup.deleteOrphanedRolls();

    expect(world.sources.has("orphan")).toBe(true);
    expect(world.deletions).toEqual([]);
});

it("links a roll made from an RSR card at creation, and nothing else", async () => {
    const player = world.as(await world.connect("player"));
    world.add(rsrUsage("card", "player"));
    world.add(vanillaUsage("vanilla", "player"));
    const pending = (type, origin, flags = {}) => ({ type, flags, system: { origin }, updateSource: vi.fn() });

    const manual = pending("damage", "card");
    const vanilla = pending("damage", "vanilla");
    const quick = pending("damage", "card", { rsreforged: { parentId: "card" } });
    const save = pending("save", "card");
    [manual, vanilla, quick, save].forEach(player.cleanup.stampRsrParent);

    expect(manual.updateSource).toHaveBeenCalledWith({ "flags.rsreforged.parentId": "card", "flags.rsreforged.deleteWithParent": true });
    expect(vanilla.updateSource).not.toHaveBeenCalled();
    expect(quick.updateSource).not.toHaveBeenCalled();
    expect(save.updateSource).not.toHaveBeenCalled();
});

it("leaves rolls whose card was deleted before this version as they are, on every client, and writes nothing", async () => {
    // Before this version, deleting a card restored its quick rolls as standalone cards on purpose.
    world.add(oldFolded("old-attack", "gone", "player", "attack"));
    world.add(oldFolded("old-damage", "gone", "other"));
    world.add(unlinked("old-manual", "gone", "player"));
    const player = world.as(await world.connect("player"));
    for (const id of ["old-attack", "old-damage", "old-manual"]) {
        expect(player.cleanup.isOrphanedRoll(player.game.messages.get(id))).toBe(false);
    }

    const gm = world.as(await world.connect("gm"));
    await gm.cleanup.deleteOrphanedRolls();

    expect([...world.sources.keys()].sort()).toEqual(["old-attack", "old-damage", "old-manual"]);
    expect(world.deletions).toEqual([]);
    expect(world.updates).toEqual([]);
});

// Issue #51: revealing or concealing an RSR usage card does the same to the rolls folded into it.

/** Each connected client reacts to the card's audience change, as Foundry's update hook has it do. */
async function changeAudience(card, audience, requester) {
    Object.assign(world.sources.get(card), audience);
    const pending = [];
    for (const client of world.clients.filter(c => c.connected)) {
        world.as(client);
        const document = client.game.messages.get(card);
        Object.assign(document, structuredClone(audience));
        pending.push(client.cleanup.cascadeUsageAudience(document, audience, requester.user.id));
    }
    await Promise.all(pending);
}

const whispered = (source, whisper = ["gm"], blind = false) => ({ ...source, whisper, blind });

it("reveals a revealed card's rolls with it, in one update by the revealing user", async () => {
    const [gm, player] = [await world.connect("gm"), await world.connect("player")];
    world.add(whispered(rsrUsage("card", "gm")));
    world.add(whispered(folded("attack", "card", "gm", "attack")));
    world.add(whispered(folded("damage", "card", "gm")));

    await changeAudience("card", { whisper: [], blind: false }, gm);

    expect(world.updates).toEqual([{
        by: "gm",
        changes: [{ _id: "attack", whisper: [], blind: false }, { _id: "damage", whisper: [], blind: false }],
        options: undefined
    }]);
    expect(player.game.messages.size).toBe(3);
});

it("conceals a concealed card's rolls with it, keeping a blind card's rolls blind", async () => {
    const gm = await world.connect("gm");
    world.add(rsrUsage("card", "gm"));
    world.add(folded("attack", "card", "gm", "attack"));
    world.add(unlinked("button-damage", "card", "gm"));

    await changeAudience("card", { whisper: ["gm"], blind: true }, gm);

    expect(world.updates.map(update => update.changes)).toEqual([[
        { _id: "attack", whisper: ["gm"], blind: true },
        { _id: "button-damage", whisper: ["gm"], blind: true }
    ]]);
});

it("writes nothing when the rolls already have the card's audience, or the change was not to its audience", async () => {
    const gm = await world.connect("gm");
    world.add(whispered(rsrUsage("card", "gm"), ["gm", "other"]));
    world.add(whispered(folded("attack", "card", "gm", "attack"), ["other", "gm"]));

    await changeAudience("card", { whisper: ["gm", "other"] }, gm);
    world.as(gm);
    await gm.cleanup.cascadeUsageAudience(gm.game.messages.get("card"), { flags: {} }, "gm");

    expect(world.updates).toEqual([]);
});

it("has the revealing player update its own rolls and the active GM the ones it may not", async () => {
    const [player, gm, other] = [await world.connect("player"), await world.connect("gm"), await world.connect("other")];
    world.add(whispered(rsrUsage("card", "player"), ["gm", "player"]));
    world.add(whispered(folded("attack", "card", "player", "attack"), ["gm", "player"]));
    world.add(whispered(folded("gm-damage", "card", "gm"), ["gm", "player"]));

    await changeAudience("card", { whisper: [], blind: false }, player);

    expect(world.updates.map(({ by, changes }) => ({ by, ids: changes.map(change => change._id) }))).toEqual([
        { by: "player", ids: ["attack"] },
        { by: "gm", ids: ["gm-damage"] }
    ]);
    expect(other.user.isGM).toBe(false);
});

it("never changes the audience of rolls that do not belong to the changed RSR card", async () => {
    const gm = await world.connect("gm");
    world.add(whispered(rsrUsage("card", "gm")));
    world.add(whispered(rsrUsage("other-card", "gm")));
    world.add(whispered(vanillaUsage("vanilla", "gm")));
    world.add(whispered(folded("elsewhere", "other-card", "gm")));
    world.add(whispered(unlinked("vanilla-damage", "vanilla", "gm")));
    world.add(whispered({ id: "save", author: "gm", type: "save", system: { origin: "card" } }));

    await changeAudience("card", { whisper: [], blind: false }, gm);
    await changeAudience("vanilla", { whisper: [], blind: false }, gm);

    expect(world.updates).toEqual([]);
});

// Two users reveal and conceal one card at nearly the same moment: the conceal finds the
// rolls still private and leaves them, then the reveal's roll update lands on top.
it("has the user whose roll update landed late give the roll its card's audience back", async () => {
    const [gm, player] = [await world.connect("gm"), await world.connect("player")];
    world.add(whispered(rsrUsage("card", "gm")));
    world.add(folded("attack", "card", "gm", "attack"));
    world.add(unlinked("button-damage", "card", "gm"));

    for (const client of [gm, player]) {
        world.as(client);
        for (const id of ["attack", "button-damage"]) {
            await client.cleanup.restoreRollAudience(client.game.messages.get(id), { whisper: [] }, "gm");
        }
    }

    expect(world.updates.map(({ by, changes }) => ({ by, changes }))).toEqual([
        { by: "gm", changes: [{ _id: "attack", whisper: ["gm"], blind: false }] },
        { by: "gm", changes: [{ _id: "button-damage", whisper: ["gm"], blind: false }] }
    ]);
});

it("restores visibility by ID without scanning chat or trusting conflicting origins", async () => {
    const gm = world.as(await world.connect("gm"));
    world.add(whispered(rsrUsage("card", "gm")));
    world.add(whispered(rsrUsage("other", "gm")));
    world.add({ ...oldFolded("linked", "card", "gm"), system: {} });
    world.add(unlinked("legacy", "card", "gm"));
    world.add({ ...folded("conflict", "card", "gm"), system: { origin: "other" } });
    world.add(unlinked("save", "card", "gm", "save"));
    const messages = gm.game.messages;
    const scan = vi.spyOn(messages, "values");

    for (const id of ["linked", "legacy", "conflict", "save", "card"]) {
        await gm.cleanup.restoreRollAudience(messages.get(id), { whisper: [] }, "gm");
    }

    expect(world.updates.flatMap(update => update.changes)).toEqual([
        { _id: "linked", whisper: ["gm"], blind: false },
        { _id: "legacy", whisper: ["gm"], blind: false }
    ]);
    expect(scan).not.toHaveBeenCalled();
});

it("leaves an updated roll alone when it has its card's audience, has no RSR card, or its audience was not what changed", async () => {
    const gm = await world.connect("gm");
    world.add(whispered(rsrUsage("card", "gm")));
    world.add(vanillaUsage("vanilla", "gm"));
    world.add(whispered(folded("attack", "card", "gm", "attack")));
    world.add(folded("damage", "card", "gm"));
    world.add(whispered(unlinked("vanilla-damage", "vanilla", "gm")));
    world.add(whispered(folded("orphan", "gone", "gm")));
    world.as(gm);

    await gm.cleanup.restoreRollAudience(gm.game.messages.get("attack"), { whisper: ["gm"] }, "gm");
    await gm.cleanup.restoreRollAudience(gm.game.messages.get("damage"), { rolls: [] }, "gm");
    await gm.cleanup.restoreRollAudience(gm.game.messages.get("vanilla-damage"), { whisper: ["gm"] }, "gm");
    await gm.cleanup.restoreRollAudience(gm.game.messages.get("orphan"), { whisper: ["gm"] }, "gm");
    await gm.cleanup.restoreRollAudience(gm.game.messages.get("card"), { whisper: ["gm"] }, "gm");

    expect(world.updates).toEqual([]);
});
