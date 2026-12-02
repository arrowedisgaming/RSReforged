import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { JSDOM } from "jsdom";

// Issue #44: RSReforged restyles dnd5e's native Apply tray on its own cards. These tests
// guard the scope of those rules only. Appearance is checked live: jsdom has no layout
// and no Foundry theme.

const TRAY = /multiplier-button|damage-multipliers|apply-button/;
// The main multiplier row and the tray's Apply button, on RSReforged cards only. dnd5e
// reuses the multiplier classes inside each target pill's pane, which keeps dnd5e's look.
const ALLOWED = /^\.rsr-card damage-application (\.multiplier-row > \.damage-multipliers|\.card-tray \.apply-button)/;

const splitList = text => text.split(/,(?![^(]*\))/).map(s => s.trim());

function styleRules(rules, out = []) {
    for (const rule of rules) {
        if (rule.selectorText !== undefined) out.push(rule);
        if (rule.cssRules?.length) styleRules(rule.cssRules, out);
    }
    return out;
}

function trayRules(cssText) {
    const dom = new JSDOM(`<style>${cssText}</style>`);
    return styleRules(dom.window.document.styleSheets[0].cssRules)
        .map(rule => ({ selectors: splitList(rule.selectorText), declarationCount: rule.style.length }))
        .filter(rule => rule.selectors.some(selector => TRAY.test(selector)));
}

function offenders(cssText) {
    return trayRules(cssText)
        .flatMap(rule => rule.selectors)
        .filter(selector => TRAY.test(selector) && !ALLOWED.test(selector));
}

const sheet = readFileSync(new URL("../css/rsreforged.css", import.meta.url), "utf8");

describe("native Apply tray styles (issue #44)", () => {
    it("defines tray rules, none of them empty", () => {
        const rules = trayRules(sheet);
        expect(rules.length).toBeGreaterThan(0);
        for (const rule of rules) expect(rule.declarationCount).toBeGreaterThan(0);
    });

    it("reaches only the main multiplier row and Apply on RSReforged cards", () => {
        expect(offenders(sheet)).toEqual([]);
    });

    it("catches an unscoped selector in a list, and a selector that reaches target panes", () => {
        const applyOk = ".rsr-card damage-application .card-tray .apply-button";
        expect(offenders(`${applyOk}, effect-application .apply-button { color: inherit }`))
            .toEqual(["effect-application .apply-button"]);
        expect(offenders(".rsr-card damage-application .damage-multipliers .multiplier-button { color: inherit }"))
            .toHaveLength(1);
    });
});
