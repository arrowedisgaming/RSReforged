import { beforeEach, it, expect, vi } from "vitest";
import { setupFoundryEnv } from "./helpers/foundry-env.mjs";

let renderer;

beforeEach(async () => {
    vi.resetModules();
    await setupFoundryEnv();
    // The section markup has its own tests; here each child becomes a stub section.
    vi.doMock("../src/utils/native-card.js", () => ({
        renderRsrSection: vi.fn(async (parent, child) => {
            const section = document.createElement("div");
            section.className = `rsr-card rsr-section-${child.type}`;
            section.dataset.messageId = child.id;
            section.dataset.rsrMessageId = child.id;
            return section;
        }),
        renderRsrCheck: vi.fn(async (message) => {
            const section = document.createElement("div");
            section.className = "rsr-card rsr-check";
            section.dataset.messageId = message.id;
            return section;
        })
    }));
    renderer = await import("../src/utils/native-render.js");
});

function nativeChild(id, type, innerHTML) {
    const node = document.createElement("li");
    node.className = "chat-message message";
    node.dataset.messageId = id;
    node.innerHTML = `<header class="message-header">${id}</header><div class="message-content">${innerHTML}</div>`;
    return { node, message: { id, type, visible: true, isContentVisible: true, rolls: [], flags: {}, renderHTML: async () => node, delete: vi.fn() } };
}

function usageParent(children, { flags = { rsreforged: { workflowVersion: 2, quickRoll: true } } } = {}) {
    return { id: "parent", type: "usage", isContentVisible: true, flags, getAssociatedRolls: () => children };
}

function usageHtml() {
    const html = document.createElement("li");
    html.className = "chat-message message";
    html.dataset.messageId = "parent";
    html.innerHTML = `<div class="message-content"><div class="chat-card"><section class="icon-row"><ul>
        <li><button data-action="rollAttack">Attack</button></li>
        <li><button data-action="rollDamage">Damage</button></li>
    </ul></section></div><div class="card-summary"></div></div>`;
    return html;
}

function manualUsageHtml(actions = ["rollAttack", "rollDamage", "placeTemplate"]) {
    const html = document.createElement("li");
    html.className = "chat-message message";
    html.dataset.messageId = "parent";
    const buttons = actions.map((action) =>
        `<li><button type="button" class="icon" data-action="${action}" aria-label="${action}-label"><i class="fa-solid fa-burst"></i></button></li>`).join("");
    html.innerHTML = `<div class="message-content"><div class="chat-card"><section class="icon-row"><ul>${buttons}</ul></section></div></div>`;
    return html;
}

const isHidden = (html, action) => html.querySelector(`[data-action="${action}"]`).closest("li").classList.contains("rsr-native-hidden");

it("renders one RSR section per child under the item card, attack first, each keeping its child's identity", async () => {
    const attack = nativeChild("attack", "attack", "");
    const damage = nativeChild("damage", "damage", "");
    const html = usageHtml();

    // dnd5e's registry does not guarantee creation order.
    await renderer.renderNativeMessage(usageParent([damage.message, attack.message]), html);

    const combined = html.querySelector(".message-content > .rsr-native-combined");
    expect(combined.previousElementSibling.classList.contains("chat-card")).toBe(true);
    expect(combined.nextElementSibling.classList.contains("card-summary")).toBe(true);
    expect([...combined.children].map((node) => node.dataset.messageId)).toEqual(["attack", "damage"]);
    expect([...combined.children].every((node) => node.classList.contains("rsr-native-source"))).toBe(true);
    // Scopes the description and pill-row adjustments to RSR's cards.
    expect(html.classList.contains("rsr-native-card")).toBe(true);
    expect(attack.message.delete).not.toHaveBeenCalled();
});

it("hides the usage card's roll buttons once their rolls are shown, and widens an unrolled Damage", async () => {
    const attack = nativeChild("attack", "attack", "");
    const html = manualUsageHtml();

    await renderer.renderNativeMessage(usageParent([attack.message]), html);

    expect(isHidden(html, "rollAttack")).toBe(true);
    // Damage isn't rolled yet: its icon gives way to one wide button.
    expect(isHidden(html, "rollDamage")).toBe(true);
    expect(html.querySelectorAll(".rsr-wide-action")).toHaveLength(1);
    // Unrelated native actions stay usable, and so does their row.
    expect(isHidden(html, "placeTemplate")).toBe(false);
    expect(html.querySelector(".icon-row").classList.contains("rsr-native-hidden")).toBe(false);

    const both = manualUsageHtml(["rollAttack", "rollDamage"]);
    await renderer.renderNativeMessage(usageParent([attack.message, nativeChild("damage", "damage", "").message]), both);
    expect(both.querySelector(".rsr-wide-action")).toBeNull();
    expect(both.querySelector(".icon-row").classList.contains("rsr-native-hidden")).toBe(true);
});

it("offers no roll the quick workflow will make until it has run", async () => {
    const { beginNativeUsage } = await import("../src/utils/native-workflow.js");
    const flags = { rsreforged: { workflowVersion: 2, quickRoll: true } };
    beginNativeUsage(flags.rsreforged);
    const parent = usageParent([], { flags });
    const actions = ["rollAttack", "rollDamage", "rollHealing", "rollFormula", "placeTemplate"];

    // The card is posted, and template placement has not ended.
    const placing = manualUsageHtml(actions);
    await renderer.renderNativeMessage(parent, placing);
    for (const action of actions.slice(0, -1)) expect(isHidden(placing, action)).toBe(true);
    expect(placing.querySelector(".rsr-wide-action")).toBeNull();
    expect(isHidden(placing, "placeTemplate")).toBe(false);

    // Still rolling: the button must not come back between "running" and the results.
    flags.rsreforged.workflowState = "running";
    const running = manualUsageHtml(actions);
    await renderer.renderNativeMessage(parent, running);
    expect(running.querySelector(".rsr-wide-action")).toBeNull();

    // Damage deferred to the button (manual damage mode), or a veto: it is offered again.
    flags.rsreforged.workflowState = "complete";
    const complete = manualUsageHtml(actions);
    await renderer.renderNativeMessage(parent, complete);
    expect(complete.querySelector(".rsr-wide-action")).not.toBeNull();
    expect(isHidden(complete, "rollAttack")).toBe(false);
});

it("keeps a save offered while the quick workflow waits, since the workflow never rolls one", async () => {
    const { beginNativeUsage } = await import("../src/utils/native-workflow.js");
    const flags = { rsreforged: { workflowVersion: 2, quickRoll: true } };
    beginNativeUsage(flags.rsreforged);
    const html = document.createElement("li");
    html.className = "chat-message message";
    html.dataset.messageId = "parent";
    html.innerHTML = `<div class="message-content"><div class="chat-card"><section class="icon-row"><ul>
        <li><button type="button" class="icon" data-action="rollSave" data-ability="dex" data-dc="15" aria-label="Saving Throw"><i class="fa-solid fa-shield-heart"></i></button></li>
        <li><button type="button" class="icon" data-action="rollDamage" aria-label="Damage"><i class="fa-solid fa-burst"></i></button></li>
    </ul></section></div></div>`;

    await renderer.renderNativeMessage(usageParent([], { flags }), html);

    const wide = [...html.querySelectorAll(".rsr-wide-action")];
    expect(wide.map((button) => button.dataset.rsrActionKey)).toEqual(["parent.rollSave."]);
    expect(html.querySelector('[data-action="rollDamage"]').closest("li").classList.contains("rsr-native-hidden")).toBe(true);
});

it("offers the card's rolls on a client that did not start the use", async () => {
    // A GM viewing a player's card, or a card whose use a reload ended: nothing will roll
    // it here, and the workflow itself skips rolls that already exist.
    const flags = { rsreforged: { workflowVersion: 2, quickRoll: true, usageToken: "someone-elses" } };
    const html = manualUsageHtml(["rollDamage"]);

    await renderer.renderNativeMessage(usageParent([], { flags }), html);

    expect(html.querySelector(".rsr-wide-action")).not.toBeNull();
});

it("toggles a section's breakdown on click, but not from its buttons", async () => {
    const attack = nativeChild("attack", "attack", "");
    const html = usageHtml();
    await renderer.renderNativeMessage(usageParent([attack.message]), html);
    const section = html.querySelector(".rsr-card");
    section.innerHTML = `<div class="dice-roll"><h4 class="dice-total">12
        <div class="rsr-overlay"><div data-action="rsr-retro" data-state="kh"></div></div></h4>
        <button class="apply">x</button></div>`;
    const roll = section.querySelector(".dice-roll");

    section.querySelector(".dice-total").click();
    expect(roll.classList.contains("expanded")).toBe(true);
    section.querySelector(".apply").click();
    expect(roll.classList.contains("expanded")).toBe(true);
    // A hovered retro overlay covers the whole total: clicking the number through it
    // still toggles, but its chevrons do not.
    section.querySelector(".rsr-overlay").click();
    expect(roll.classList.contains("expanded")).toBe(false);
    section.querySelector(".rsr-overlay [data-action]").click();
    expect(roll.classList.contains("expanded")).toBe(false);
});

it("replaces a previous fold-in instead of stacking a second one", async () => {
    const attack = nativeChild("attack", "attack", '<button class="dice-roll"></button>');
    const parent = usageParent([attack.message]);
    const html = usageHtml();

    await renderer.renderNativeMessage(parent, html);
    await renderer.renderNativeMessage(parent, html);

    expect(html.querySelectorAll(".rsr-native-combined")).toHaveLength(1);
});

it("keeps private children and save responses out of the combined card", async () => {
    const { renderRsrSection } = await import("../src/utils/native-card.js");
    const hidden = { id: "hidden", type: "damage", visible: true, isContentVisible: false };
    const save = { id: "save", type: "save", visible: true, isContentVisible: true };
    const html = usageHtml();

    await renderer.renderNativeMessage(usageParent([hidden, save]), html);

    expect(renderRsrSection).not.toHaveBeenCalled();
    expect(html.querySelector(".rsr-native-combined")).toBeNull();
});

it("leaves usage cards that RSR did not manage and non-usage messages untouched", async () => {
    const child = nativeChild("attack", "attack", '<button class="dice-roll"></button>');
    const legacy = usageHtml();
    await renderer.renderNativeMessage(usageParent([child.message], { flags: {} }), legacy);
    expect(legacy.querySelector(".rsr-native-combined")).toBeNull();
    expect(legacy.classList.contains("rsr-native-card")).toBe(false);

    const before = child.node.outerHTML;
    await renderer.renderNativeMessage(child.message, child.node);
    expect(child.node.outerHTML).toBe(before);
});

it("keeps the combined block hidden until Dice So Nice finishes the child's throw", async () => {
    const attack = nativeChild("attack", "attack", '<button class="dice-roll"></button>');
    attack.message._dice3danimating = true;
    let finish;
    game.dice3d = {
        isEnabled: () => true,
        waitFor3DAnimationByMessageID: vi.fn((id) => new Promise((resolve) => { finish = () => resolve(id); }))
    };
    const html = usageHtml();

    const rendering = renderer.renderNativeMessage(usageParent([attack.message]), html);
    await Promise.resolve();
    await Promise.resolve();
    const combined = html.querySelector(".rsr-native-combined");
    expect(combined).not.toBeNull();
    expect(combined.hidden).toBe(true);
    expect(game.dice3d.waitFor3DAnimationByMessageID).toHaveBeenCalledWith("attack");

    finish();
    await rendering;
    expect(combined.hidden).toBe(false);
});

it("reveals the combined block even if Dice So Nice never reports the throw complete", async () => {
    vi.useFakeTimers();
    try {
        const attack = nativeChild("attack", "attack", '<button class="dice-roll"></button>');
        attack.message._dice3danimating = true;
        // A backgrounded tab or a Dice So Nice error: the completion hook never fires.
        game.dice3d = { isEnabled: () => true, waitFor3DAnimationByMessageID: () => new Promise(() => {}) };
        const html = usageHtml();

        const rendering = renderer.renderNativeMessage(usageParent([attack.message]), html);
        await vi.advanceTimersByTimeAsync(60_000);
        await rendering;

        expect(html.querySelector(".rsr-native-combined").hidden).toBe(false);
    } finally {
        vi.useRealTimers();
    }
});

it("lets the fold-ins renderNativeMessage builds hide their originals", async () => {
    const attack = nativeChild("attack", "attack", "<button>Roll</button>");
    game.messages.set("attack", attack.message);
    const html = usageHtml();
    await renderer.renderNativeMessage(usageParent([attack.message]), html);
    document.body.append(html, attack.node);

    // No manual registration: the sections come from the production render path.
    renderer.reconcileNativeSources();
    expect(attack.node.classList.contains("rsr-native-combined-original")).toBe(true);
});

it("hides an original child card only while a fold-in represents it", () => {
    const original = document.createElement("li");
    original.className = "message";
    original.dataset.messageId = "attack";
    original.innerHTML = '<div class="message-content"><button class="dice-roll"></button></div>';
    document.body.append(original);
    const folded = document.createElement("li");
    folded.className = "message";
    folded.dataset.messageId = "attack";
    folded.dataset.rsrMessageId = "attack";
    renderer.markNativeSource(folded);
    document.body.append(folded);
    ui.chat.updateMessage = vi.fn();
    game.messages.set("attack", { id: "attack" });

    renderer.reconcileNativeSources();
    expect(original.classList.contains("rsr-native-combined-original")).toBe(true);
    expect(original.querySelector(".message-content").childNodes).toHaveLength(0);

    folded.remove();
    renderer.reconcileNativeSources();
    expect(original.classList.contains("rsr-native-combined-original")).toBe(false);
    expect(ui.chat.updateMessage).toHaveBeenCalledWith(game.messages.get("attack"));
});

it("re-renders a managed parent once for roll-only child updates", async () => {
    const parent = { id: "parent", flags: { rsreforged: { workflowVersion: 2 } } };
    game.messages.set("parent", parent);
    ui.chat.updateMessage = vi.fn();
    const child = { id: "child", system: { origin: parent } };

    renderer.refreshNativeOrigin(child);
    renderer.refreshNativeOrigin(child);
    await Promise.resolve();

    expect(ui.chat.updateMessage).toHaveBeenCalledTimes(1);
    expect(ui.chat.updateMessage).toHaveBeenCalledWith(parent);
});

it("keeps the combined block hidden until RSR's pooled throw lands", async () => {
    const attack = nativeChild("attack", "attack", "");
    let land;
    attack.message._rsrNativeThrow = new Promise((resolve) => { land = resolve; });
    game.dice3d = { isEnabled: () => true, waitFor3DAnimationByMessageID: vi.fn() };
    const html = usageHtml();

    const rendering = renderer.renderNativeMessage(usageParent([attack.message]), html);
    await Promise.resolve();
    await Promise.resolve();
    expect(html.querySelector(".rsr-native-combined").hidden).toBe(true);
    expect(game.dice3d.waitFor3DAnimationByMessageID).not.toHaveBeenCalled();

    land();
    await rendering;
    expect(html.querySelector(".rsr-native-combined").hidden).toBe(false);
});

function checkMessage({ quickRoll = true, isContentVisible = true, isAuthor = true } = {}) {
    return { id: "chk", type: "check", isContentVisible, isAuthor, system: { type: "ability", skill: "ath" }, flags: { rsreforged: { quickRoll, processed: true } }, rolls: [] };
}

function checkHtml() {
    const html = document.createElement("li");
    html.className = "chat-message message";
    html.dataset.messageId = "chk";
    html.innerHTML = `<header class="message-header"><h4 class="message-sender">Azer</h4><span class="flavor-text">Athletics</span></header>
        <div class="message-content"><div class="chat-card"><p class="supplement">kept</p></div>
        <section class="icon-row"><i class="fa-dice"></i><button class="dice-roll">12</button><div class="roll-breakdown" popover></div></section></div>`;
    return html;
}

it("replaces a quick-rolled check's compact roll row with RSR's, keeping dnd5e's header and supplements", async () => {
    const html = checkHtml();

    await renderer.renderNativeMessage(checkMessage(), html);

    const content = html.querySelector(".message-content");
    expect(content.querySelector(":scope > .icon-row")).toBeNull();
    expect(content.querySelector(":scope > .rsr-check")).not.toBeNull();
    expect(content.querySelector(".supplement").textContent).toBe("kept");
    expect(html.classList.contains("rsr-native-card")).toBe(true);
    // The 4.x header "+" for the roll's author.
    expect(html.querySelector('.message-header .rsr-addon-bonus-btn[data-type="skill"]')).not.toBeNull();
});

it.each(["usage", "attack", "damage", "healing", "generic", "check", "save"])(
    "withholds the entire private %s card even when dnd5e supplies action details", async type => {
        const html = checkHtml();
        html.querySelector(".chat-card").innerHTML = `
            <img src="glaive.webp"><h3>Glaive +3</h3><p class="card-description">Description</p>
            <p class="supplement">Graze</p><ul class="pills"><li>Reach</li></ul>`;
        const message = type === "usage" ? usageParent([])
            : ["check", "save"].includes(type) ? checkMessage()
            : { flags: { rsreforged: { parentId: "parent" } } };
        await renderer.renderNativeMessage({ ...message, type, isContentVisible: false }, html);
        expect(html.querySelector(".message-content").innerHTML).toBe("rsreforged.chat.hide");
        expect(html.querySelector(".flavor-text")).toBeNull();
        expect(html.querySelector(".message-sender").textContent).toBe("Azer");
    }
);

it("keeps the blind author's native actions without folding in results", async () => {
    const html = manualUsageHtml(["rollDamage", "rollSave"]);
    const original = html.innerHTML;
    const card = usageParent([nativeChild("attack", "attack", "").message]);
    await renderer.renderNativeMessage({ ...card, blind: true, isAuthor: true, isContentVisible: false }, html);
    expect(html.innerHTML).toBe(original);
});

it.each(["attack", "damage"])("masks a blind %s even for its author", async type => {
    const { node, message } = nativeChild("roll", type, "<div>Glaive +3: 19</div>");
    message.flags.rsreforged = { workflowVersion: 2, parentId: "parent" };
    await renderer.renderNativeMessage({ ...message, blind: true, isAuthor: true, isContentVisible: false }, node);
    expect(node.querySelector(".message-content").textContent).toBe("rsreforged.chat.hide");
});

it("hides the blind usage card from a bystander", async () => {
    const html = manualUsageHtml(["rollDamage", "rollSave"]);
    await renderer.renderNativeMessage({ ...usageParent([]), blind: true, isAuthor: false, isContentVisible: false }, html);
    expect(html.querySelector(".message-content").textContent).toBe("rsreforged.chat.hide");
});

it("keeps action details for an authorized viewer of a whispered card", async () => {
    const html = usageHtml();
    html.querySelector(".chat-card").prepend("Glaive +3");
    await renderer.renderNativeMessage({ ...usageParent([]), whisper: ["gm"], blind: true }, html);
    expect(html.textContent).toContain("Glaive +3");
});

it("leaves unmanaged checks as dnd5e rendered them", async () => {
    const { renderRsrCheck } = await import("../src/utils/native-card.js");
    for (const message of [checkMessage({ quickRoll: false }), checkMessage({ quickRoll: false, isContentVisible: false })]) {
        const html = checkHtml();
        await renderer.renderNativeMessage(message, html);
        expect(html.querySelector(".icon-row .dice-roll")).not.toBeNull();
        expect(html.querySelector(".rsr-check")).toBeNull();
    }
    expect(renderRsrCheck).not.toHaveBeenCalled();
});

it("styles every check in vanilla-with-styling mode, and gives other players no bonus button", async () => {
    game.settings.set("rsreforged", "enableVanillaQuickRoll", true);
    const html = checkHtml();

    await renderer.renderNativeMessage(checkMessage({ quickRoll: false, isAuthor: false }), html);

    expect(html.querySelector(".rsr-check")).not.toBeNull();
    expect(html.querySelector(".rsr-addon-bonus-btn")).toBeNull();
});

it("masks an NPC's save summarised on a usage card for players, in either hidden style", async () => {
    game.settings.set("rsreforged", "hideNpcRollMode", "all");
    game.user.isGM = false;
    const save = { id: "sv", type: "save", system: { type: "ability", ability: "dex" }, getAssociatedActor: () => ({ isOwner: false }) };
    game.messages.set("sv", save);
    const summaryHtml = () => {
        const html = usageHtml();
        html.querySelector(".card-summary").dataset.messageId = "sv";
        html.querySelector(".card-summary").innerHTML = `<section class="icon-row save-summary">
            <button class="dice-roll failure"><span class="icons"><i class="fa-xmark"></i></span>
            <span class="result"><strong class="total">10</strong></span><span class="d20die"><span class="roll">9</span></span></button>
            <div class="roll-breakdown" popover>9 + 1</div></section>`;
        return html;
    };

    game.settings.set("rsreforged", "hideNpcRollStyle", "total");
    const total = summaryHtml();
    await renderer.renderNativeMessage(usageParent([]), total);
    const hidden = total.querySelector(".card-summary");
    expect(hidden.querySelector(".total").textContent).toBe("rsreforged.chat.hide");
    expect(hidden.querySelector(".d20die .roll").textContent).toBe("9");
    expect(hidden.querySelector(".icons").children).toHaveLength(0);
    expect(hidden.querySelector(".dice-roll").classList.contains("failure")).toBe(false);
    expect(hidden.querySelector(".roll-breakdown")).toBeNull();

    game.settings.set("rsreforged", "hideNpcRollStyle", "breakdown");
    const breakdown = summaryHtml();
    await renderer.renderNativeMessage(usageParent([]), breakdown);
    expect(breakdown.querySelector(".card-summary .total").textContent).toBe("10");
    expect(breakdown.querySelector(".card-summary .d20die")).toBeNull();

    // The GM always sees it.
    game.user.isGM = true;
    const gm = summaryHtml();
    await renderer.renderNativeMessage(usageParent([]), gm);
    expect(gm.querySelector(".card-summary .total").textContent).toBe("10");
});

it("asks dnd5e to refresh a usage card's cached save outcomes when a save's rolls change", async () => {
    // Any usage card, RSR-managed or not: its damage tray reads these outcomes.
    const onDescendentRefresh = vi.fn();
    const parent = { id: "spell", flags: {}, system: { onDescendentRefresh } };
    game.messages.set("spell", parent);
    ui.chat.updateMessage = vi.fn();
    const save = { id: "save", type: "save", system: { origin: parent } };

    renderer.refreshNativeOrigin(save, { rollsChanged: true });
    await Promise.resolve();

    expect(onDescendentRefresh).toHaveBeenCalledWith(save);
    expect(ui.chat.updateMessage).toHaveBeenCalledWith(parent);

    // Other changes leave a card RSR does not manage alone, as before.
    onDescendentRefresh.mockClear();
    ui.chat.updateMessage.mockClear();
    renderer.refreshNativeOrigin(save);
    await Promise.resolve();
    expect(onDescendentRefresh).not.toHaveBeenCalled();
    expect(ui.chat.updateMessage).not.toHaveBeenCalled();
});

it("puts the wide Damage button under the attack, forwarding the click and its keys to dnd5e's button", async () => {
    const attack = nativeChild("attack", "attack", "");
    const html = manualUsageHtml();
    const native = html.querySelector('[data-action="rollDamage"]');
    const clicks = [];
    native.addEventListener("click", (event) => clicks.push(event));

    await renderer.renderNativeMessage(usageParent([attack.message]), html);

    const combined = html.querySelector(".rsr-native-combined");
    expect(combined.lastElementChild.classList.contains("rsr-wide-actions")).toBe(true);
    const wide = combined.lastElementChild.querySelector("button.rsr-wide-action");
    expect(wide.textContent).toContain("rollDamage-label");
    expect(wide.hasAttribute("data-action")).toBe(false);

    wide.dispatchEvent(new window.MouseEvent("click", { bubbles: true, shiftKey: true }));
    expect(clicks).toHaveLength(1);
    expect(clicks[0].shiftKey).toBe(true);
    expect(clicks[0].button).toBe(0);
});

// Wide buttons find every copy of themselves in the document, as Foundry's chat log and
// popout hold them, so these tests attach their cards before clicking.
function postedManualCard(actions = ["rollDamage"], parent = usageParent([])) {
    const html = manualUsageHtml(actions);
    document.body.append(html);
    return { html, native: html.querySelector("[data-action]"), render: () => renderer.renderNativeMessage(parent, html) };
}

it("stays busy after forwarding, though dnd5e re-enables its Damage button before the roll exists", async () => {
    // dnd5e's AttackActivity handler doesn't await rollDamage, so Activity#onChatAction's
    // disable/re-enable of the clicked button is over within a microtask (seen live: a
    // double-click rolled damage twice).
    vi.useFakeTimers();
    try {
        const card = postedManualCard();
        const handler = vi.fn();
        card.native.addEventListener("click", handler);
        await card.render();
        const wide = card.html.querySelector(".rsr-wide-action");

        wide.click();
        wide.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        expect(handler).toHaveBeenCalledTimes(1);
        expect(wide.disabled).toBe(true);

        // A rolled card re-renders without the button; a cancelled dialog or a failed
        // roll re-renders nothing, so the button comes back on its own.
        vi.advanceTimersByTime(1500);
        expect(wide.disabled).toBe(false);
        wide.click();
        expect(handler).toHaveBeenCalledTimes(2);
    } finally {
        vi.useRealTimers();
    }
});

it("also stays busy for as long as dnd5e keeps its button disabled (saves await every target)", async () => {
    vi.useFakeTimers();
    try {
        const card = postedManualCard();
        const handler = vi.fn(() => { card.native.disabled = true; });
        card.native.addEventListener("click", handler);
        await card.render();
        const wide = card.html.querySelector(".rsr-wide-action");

        wide.click();
        vi.advanceTimersByTime(5000);
        await Promise.resolve();
        expect(wide.disabled).toBe(true);
        wide.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        expect(handler).toHaveBeenCalledTimes(1);

        card.native.disabled = false;
        await Promise.resolve();
        expect(wide.disabled).toBe(false);
    } finally {
        vi.useRealTimers();
    }
});

it("keeps an action busy across a re-render while dnd5e is still running it", async () => {
    // dnd5e re-renders the usage card as each save result posts (ChatMessage5e#_onCreate ->
    // #refreshOrigin, dnd5e.mjs ≈55988/55667) while SaveActivity#rollSave still awaits the
    // next target. Found in adversarial review: a fresh button let the batch start again.
    vi.useFakeTimers();
    try {
        const first = postedManualCard();
        first.native.addEventListener("click", () => { first.native.disabled = true; });
        await first.render();
        first.html.querySelector(".rsr-wide-action").click();

        // ChatLog replaces the whole message element.
        first.html.remove();
        const second = postedManualCard();
        const fresh = vi.fn();
        second.native.addEventListener("click", fresh);
        await second.render();
        const wide = second.html.querySelector(".rsr-wide-action");

        vi.advanceTimersByTime(1500);
        expect(wide.disabled).toBe(true);
        wide.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        expect(fresh).not.toHaveBeenCalled();

        // dnd5e's `finally` re-enables the original, now detached, button.
        first.native.disabled = false;
        await Promise.resolve();
        expect(wide.disabled).toBe(false);
        wide.click();
        expect(fresh).toHaveBeenCalledTimes(1);
    } finally {
        vi.useRealTimers();
    }
});

it("shares busy state between copies of one card, and only that card", async () => {
    // The sidebar log, its popout, and a chat notification each render their own copy.
    vi.useFakeTimers();
    try {
        const handler = vi.fn();
        const other = vi.fn();
        const sidebar = postedManualCard();
        const popout = postedManualCard();
        const otherCard = postedManualCard(["rollDamage"], { ...usageParent([]), id: "other" });
        sidebar.native.addEventListener("click", handler);
        popout.native.addEventListener("click", handler);
        otherCard.native.addEventListener("click", other);
        for (const card of [sidebar, popout, otherCard]) await card.render();
        const wide = (card) => card.html.querySelector(".rsr-wide-action");

        wide(sidebar).click();
        expect(wide(popout).disabled).toBe(true);
        wide(popout).dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
        expect(handler).toHaveBeenCalledTimes(1);

        expect(wide(otherCard).disabled).toBe(false);
        wide(otherCard).click();
        expect(other).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(1500);
        expect(wide(popout).disabled).toBe(false);
    } finally {
        vi.useRealTimers();
    }
});

it("shows the wide button under the item card when nothing has been rolled yet", async () => {
    // A save or damage activity in "manual damage for everything" mode has no children at first.
    const html = manualUsageHtml(["rollDamage"]);

    await renderer.renderNativeMessage(usageParent([]), html);

    const row = html.querySelector(".message-content > .rsr-wide-actions");
    expect(row.previousElementSibling.classList.contains("chat-card")).toBe(true);
});

it("rebuilds the wide buttons and RSR's hiding on every render of the same card", async () => {
    const attack = nativeChild("attack", "attack", "");
    const damage = nativeChild("damage", "damage", "");

    // Attack only, rendered twice: still exactly one wide Damage button.
    const twice = manualUsageHtml();
    await renderer.renderNativeMessage(usageParent([attack.message]), twice);
    await renderer.renderNativeMessage(usageParent([attack.message]), twice);
    expect(twice.querySelectorAll(".rsr-wide-action")).toHaveLength(1);

    // Nothing rolled -> attack -> damage on one root: the standalone row goes, then the wide button goes.
    const html = manualUsageHtml();
    await renderer.renderNativeMessage(usageParent([]), html);
    expect(html.querySelector(".message-content > .rsr-wide-actions")).not.toBeNull();
    expect(isHidden(html, "rollAttack")).toBe(false);

    await renderer.renderNativeMessage(usageParent([attack.message]), html);
    expect(html.querySelector(".message-content > .rsr-wide-actions")).toBeNull();
    expect(html.querySelectorAll(".rsr-native-combined .rsr-wide-action")).toHaveLength(1);

    await renderer.renderNativeMessage(usageParent([attack.message, damage.message]), html);
    expect(html.querySelectorAll(".rsr-wide-action")).toHaveLength(0);
    expect(isHidden(html, "rollDamage")).toBe(true);

    // And back: a deleted damage child brings the wide button back.
    await renderer.renderNativeMessage(usageParent([attack.message]), html);
    expect(html.querySelectorAll(".rsr-wide-action")).toHaveLength(1);
});

it("gives a single-ability save the 4.x wide DC button, hiding the DC when dnd5e would", async () => {
    CONFIG.DND5E = { ...(CONFIG.DND5E ?? {}), abilities: { dex: { label: "Dexterity" } } };
    const damage = nativeChild("damage", "damage", "");
    for (const [shouldDisplayChallenge, key] of [[true, "DND5E.SavingThrowDC"], [false, "DND5E.SavePromptTitle"]]) {
        const html = manualUsageHtml([]);
        html.querySelector(".icon-row ul").innerHTML =
            '<li><button type="button" class="icon" data-action="rollSave" data-ability="dex" data-dc="15" aria-label="Saving Throw"><i class="fa-solid fa-shield-heart"></i></button></li>';
        const parent = { ...usageParent([damage.message]), shouldDisplayChallenge };

        await renderer.renderNativeMessage(parent, html);

        const wide = html.querySelector(".rsr-native-combined > .rsr-wide-actions > .rsr-wide-action");
        expect(wide.textContent).toContain(key);
        expect(wide.textContent.includes('"dc":"15"')).toBe(shouldDisplayChallenge);
    }
});

it("leaves grouped multi-ability saves as dnd5e's icon", async () => {
    const html = manualUsageHtml([]);
    html.querySelector(".icon-row ul").innerHTML =
        '<li><button type="button" class="icon" data-group data-forward-action="rollSave" aria-label="Saving Throw"></button></li>';

    await renderer.renderNativeMessage(usageParent([]), html);

    expect(html.querySelector(".rsr-wide-actions")).toBeNull();
    expect(html.querySelector("[data-forward-action]").closest("li").classList.contains("rsr-native-hidden")).toBe(false);
});

// Foundry 14 renders the sidebar log and the popout as separate ChatLog instances, each
// with its own scroll position and pinned state.
function chatLogs({ mainAtBottom = true, popoutAtBottom = true } = {}) {
    const main = document.createElement("section");
    const pop = document.createElement("section");
    document.body.append(main, pop);
    ui.chat = {
        element: main, isAtBottom: mainAtBottom, scrollBottom: vi.fn(),
        popout: { element: pop, isAtBottom: popoutAtBottom, scrollBottom: vi.fn() }
    };
    return { main, pop };
}

it("re-pins only the log holding a check whose taller RSR row was swapped in", async () => {
    const { main, pop } = chatLogs();
    const inMain = checkHtml();
    main.append(inMain);
    await renderer.renderNativeMessage(checkMessage(), inMain);
    expect(ui.chat.scrollBottom).toHaveBeenCalled();
    expect(ui.chat.popout.scrollBottom).not.toHaveBeenCalled();

    ui.chat.scrollBottom.mockClear();
    const inPopout = checkHtml();
    pop.append(inPopout);
    await renderer.renderNativeMessage(checkMessage(), inPopout);
    expect(ui.chat.popout.scrollBottom).toHaveBeenCalled();
    expect(ui.chat.scrollBottom).not.toHaveBeenCalled();
});

it("leaves a log alone when its user has scrolled up, whatever the other log's state", async () => {
    const { pop } = chatLogs({ mainAtBottom: true, popoutAtBottom: false });
    const html = checkHtml();
    pop.append(html);

    await renderer.renderNativeMessage(checkMessage(), html);

    expect(ui.chat.popout.scrollBottom).not.toHaveBeenCalled();
    expect(ui.chat.scrollBottom).not.toHaveBeenCalled();
});

it("does nothing for a card not yet in any log; ChatLog scrolls when it posts it", async () => {
    chatLogs();
    await renderer.renderNativeMessage(checkMessage(), checkHtml());
    expect(ui.chat.scrollBottom).not.toHaveBeenCalled();
    expect(ui.chat.popout.scrollBottom).not.toHaveBeenCalled();
});

it("re-pins when a usage card's results appear after the dice land, unless the user scrolled up meanwhile", async () => {
    for (const scrolledUp of [false, true]) {
        const { main } = chatLogs();
        const attack = nativeChild("attack", "attack", "");
        let land;
        attack.message._rsrNativeThrow = new Promise((resolve) => { land = resolve; });
        game.dice3d = { isEnabled: () => true, waitFor3DAnimationByMessageID: vi.fn() };
        const html = usageHtml();
        main.append(html);

        const rendering = renderer.renderNativeMessage(usageParent([attack.message]), html);
        await Promise.resolve();
        ui.chat.scrollBottom.mockClear();
        if (scrolledUp) ui.chat.isAtBottom = false;
        land();
        await rendering;

        expect(ui.chat.scrollBottom).toHaveBeenCalledTimes(scrolledUp ? 0 : 1);
    }
});

it("re-pins when a check's RSR result appears after its own dice land (Always Roll Multiple Dice)", async () => {
    // Reproduced live (Foundry 14.367, dnd5e 6.0.1, DSN 6.4.1, Chat Portrait 14.0.0): the
    // card is posted and scrolled with RSR's section hidden, then grows by ~70px when the
    // throw lands, leaving its bottom under the chat input.
    const { main } = chatLogs();
    const html = checkHtml();
    main.append(html);
    const message = checkMessage();
    let land;
    message._rsrNativeThrow = new Promise((resolve) => { land = resolve; });

    await renderer.renderNativeMessage(message, html);
    expect(html.querySelector(".rsr-check").hidden).toBe(true);
    ui.chat.scrollBottom.mockClear();

    land();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(html.querySelector(".rsr-check").hidden).toBe(false);
    expect(ui.chat.scrollBottom).toHaveBeenCalledTimes(1);
});

it("forwards the click's position, which dnd5e uses to place its damage dialog", async () => {
    // DamageActivity#rollDamage sets the dialog's top to event.clientY - 80 (dnd5e.mjs ≈18213).
    const html = manualUsageHtml(["rollDamage"]);
    const native = html.querySelector('[data-action="rollDamage"]');
    const clicks = [];
    native.addEventListener("click", (event) => clicks.push(event));
    await renderer.renderNativeMessage(usageParent([]), html);

    html.querySelector(".rsr-wide-action").dispatchEvent(new window.MouseEvent("click", {
        bubbles: true, clientX: 640, clientY: 700, screenX: 900, screenY: 820
    }));

    expect(clicks).toHaveLength(1);
    expect([clicks[0].clientX, clicks[0].clientY, clicks[0].screenX, clicks[0].screenY]).toEqual([640, 700, 900, 820]);
});

it("releases a copy rendered while busy but inserted only after the action ended", async () => {
    // ChatLog renders a whole batch (e.g. a newly opened popout) before inserting any of it
    // (chat.mjs ≈306-322), and every single message before inserting it. Found in review.
    vi.useFakeTimers();
    try {
        const sidebar = postedManualCard();
        sidebar.native.addEventListener("click", () => { sidebar.native.disabled = true; });
        await sidebar.render();
        sidebar.html.querySelector(".rsr-wide-action").click();

        const pending = manualUsageHtml(["rollDamage"]);
        await renderer.renderNativeMessage(usageParent([]), pending);
        const copy = pending.querySelector(".rsr-wide-action");
        expect(copy.disabled).toBe(true);

        vi.advanceTimersByTime(1500);
        sidebar.native.disabled = false;
        await Promise.resolve();

        document.body.append(pending);
        expect(copy.disabled).toBe(false);
    } finally {
        vi.useRealTimers();
    }
});

it("ignores buttons an item's author wrote into its description", async () => {
    // Foundry's sanitizer allows <button> and data-* in item descriptions, which dnd5e
    // renders inside .chat-card (card-face.hbs). Found in pre-release review.
    vi.useFakeTimers();
    try {
        const card = postedManualCard(["rollAttack", "rollDamage"]);
        card.html.querySelector(".chat-card").insertAdjacentHTML("afterbegin", `<section class="card-description"><div class="wrapper">
            <button data-action="rollDamage" data-index='0"], #unrelated, [data-x="'>fake damage</button>
            <button data-action="rollAttack">fake attack</button></div></section>`);
        const unrelated = document.createElement("button");
        unrelated.id = "unrelated";
        unrelated.disabled = true;
        document.body.append(unrelated);
        const real = card.html.querySelector('.icon-row [data-action="rollDamage"]');
        const realClicks = vi.fn();
        real.addEventListener("click", realClicks);

        await renderer.renderNativeMessage(usageParent([nativeChild("attack", "attack", "").message]), card.html);

        const fakes = [...card.html.querySelectorAll(".card-description button")];
        expect(fakes.every((fake) => !fake.closest(".rsr-native-hidden"))).toBe(true);
        const wides = card.html.querySelectorAll(".rsr-wide-action");
        expect(wides).toHaveLength(1);
        wides[0].click();
        expect(realClicks).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1500);
        expect(unrelated.disabled).toBe(true);
    } finally {
        vi.useRealTimers();
    }
});

it("never builds a selector from a button's data, so odd values can't break the busy cleanup", async () => {
    vi.useFakeTimers();
    try {
        const card = postedManualCard();
        card.native.dataset.index = '0"]';
        const handler = vi.fn();
        card.native.addEventListener("click", handler);
        await card.render();
        const wide = card.html.querySelector(".rsr-wide-action");

        expect(() => wide.click()).not.toThrow();
        expect(handler).toHaveBeenCalledTimes(1);
        expect(wide.disabled).toBe(true);
        expect(() => vi.advanceTimersByTime(1500)).not.toThrow();
        expect(wide.disabled).toBe(false);
    } finally {
        vi.useRealTimers();
    }
});

it("coalesces reconcile requests on the timer path into one pass", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        const spy = vi.spyOn(document, "querySelectorAll");
        const passes = () => spy.mock.calls.filter(([selector]) => selector === ".message[data-message-id]").length;
        for (let i = 0; i < 10; i++) renderer.scheduleReconcile();
        vi.runAllTimers();
        expect(passes()).toBe(1);
        // A lone later request runs once.
        renderer.scheduleReconcile();
        vi.runAllTimers();
        expect(passes()).toBe(2);
    } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
    }
});

// Animation frames per the HTML spec: a flush runs the callbacks queued before it, skipping
// any cancelled meanwhile; callbacks queued during the flush wait for the next one.
function stubFrames() {
    const frames = new Map();
    let next = 1;
    vi.stubGlobal("requestAnimationFrame", vi.fn(callback => {
        frames.set(next, callback);
        return next++;
    }));
    vi.stubGlobal("cancelAnimationFrame", vi.fn(id => frames.delete(id)));
    return {
        frames,
        flush() {
            for (const id of [...frames.keys()]) {
                const callback = frames.get(id);
                if (!callback) continue;
                frames.delete(id);
                callback(0);
            }
        }
    };
}

// The JSDOM document is shared across tests: restore it after each one.
function restoreDocument() {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
}

function reconcilePasses(spy) {
    return spy.mock.calls.filter(([selector]) => selector === ".message[data-message-id]").length;
}

function representedPair(id = "attack") {
    const original = document.createElement("li");
    original.className = "message";
    original.dataset.messageId = id;
    original.innerHTML = '<div class="message-content"><button class="dice-roll"></button></div>';
    const folded = document.createElement("li");
    folded.className = "message";
    folded.dataset.messageId = id;
    folded.dataset.rsrMessageId = id;
    renderer.markNativeSource(folded);
    game.messages.set(id, { id });
    return { original, folded };
}

it("coalesces reconcile requests made before a frame into one pass", () => {
    const { frames, flush } = stubFrames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        const spy = vi.spyOn(document, "querySelectorAll");
        for (let i = 0; i < 10; i++) renderer.scheduleReconcile();
        expect(frames.size).toBe(1);
        expect(vi.getTimerCount()).toBe(1);
        flush();
        expect(reconcilePasses(spy)).toBe(1);
        // The frame ran, so its fallback timer is gone.
        expect(vi.getTimerCount()).toBe(0);
        // A request made after the pass queues a new one.
        renderer.scheduleReconcile();
        flush();
        expect(reconcilePasses(spy)).toBe(2);
    } finally {
        restoreDocument();
    }
});

it("still reconciles when frames stall, as in a hidden tab with a detached chat window in view", () => {
    const { frames, flush } = stubFrames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        const { original, folded } = representedPair();
        document.body.append(original);
        const spy = vi.spyOn(document, "querySelectorAll");

        // Queued as a frame that never runs (the tab hid, or the window is throttled).
        renderer.scheduleReconcile();
        // A fold-in renders later, with no visibility change in between.
        document.body.append(folded);
        renderer.scheduleReconcile();

        vi.advanceTimersByTime(100);
        expect(reconcilePasses(spy)).toBe(1);
        expect(original.classList.contains("rsr-native-combined-original")).toBe(true);
        // The fallback cancels its frame: resuming frames must not repeat the work.
        vi.advanceTimersByTime(100);
        expect(reconcilePasses(spy)).toBe(1);
        expect(frames.size).toBe(0);
        flush();
        vi.runAllTimers();
        expect(reconcilePasses(spy)).toBe(1);
    } finally {
        restoreDocument();
    }
});

it("keeps reconciling while requests keep arriving and frames stall", () => {
    stubFrames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        const { original, folded } = representedPair();
        document.body.append(original, folded);
        const spy = vi.spyOn(document, "querySelectorAll");

        // A request every 50 ms for a second: none may push the fallback back.
        for (let elapsed = 0; elapsed < 1000; elapsed += 50) {
            renderer.scheduleReconcile();
            vi.advanceTimersByTime(50);
            if (elapsed === 100) expect(original.classList.contains("rsr-native-combined-original")).toBe(true);
        }
        expect(reconcilePasses(spy)).toBeGreaterThanOrEqual(9);
    } finally {
        restoreDocument();
    }
});

it("preserves a request triggered by restoring an original during reconciliation", () => {
    const { frames, flush } = stubFrames();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
        const { original } = representedPair();
        original.classList.add("rsr-native-combined-original");
        document.body.append(original);
        // Restoring a card can cause a new render before the current pass returns.
        ui.chat.updateMessage = vi.fn(() => renderer.scheduleReconcile());
        const spy = vi.spyOn(document, "querySelectorAll");
        renderer.scheduleReconcile();
        flush();
        expect(original.classList.contains("rsr-native-combined-original")).toBe(false);
        expect(frames.size).toBe(1);
        flush();
        expect(reconcilePasses(spy)).toBe(2);
        expect(frames.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
    } finally {
        restoreDocument();
    }
});
