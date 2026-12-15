/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileFunction } from "node:vm";

import { transformSync } from "esbuild";

const { code } = transformSync(readFileSync(new URL("index.tsx", import.meta.url), "utf8"), { loader: "tsx", format: "cjs" });

function fixture(modules = []) {
    const listeners = new Set();
    const enabled = new Set();
    const warnings = [];
    const guilds = {};
    const maps = {};
    const dependencies = {
        "@api/PluginManager": { isPluginEnabled: name => enabled.has(name) },
        "@api/Settings": { definePluginSettings(def) {
            const values = Object.fromEntries(Object.entries(def).map(([key, option]) => [key, option.default]));
            return { store: new Proxy(values, { set(target, key, value) {
                target[key] = value;
                def[key].onChange?.(value);
                return true;
            } }) };
        } },
        "@utils/constants": { EquicordDevs: {} },
        "@utils/Logger": { Logger: class { warn(...args) { warnings.push(args); } } },
        "@utils/misc": { isObject: value => typeof value === "object" && value !== null && !Array.isArray(value) },
        "@utils/types": { __esModule: true, default: plugin => plugin, OptionType: {} },
        "@webpack": {
            findAll: filter => modules.filter(filter),
            moduleListeners: listeners,
            findStoreLazy: name => {
                assert.equal(name, "RawGuildEmojiStore");
                return { getGuildEmojis: id => maps[id] ?? null };
            }
        },
        "@webpack/common": { EmojiStore: { getGuilds: () => guilds } }
    };
    const module = { exports: {} };
    compileFunction(code, ["require", "module", "exports"])(name => {
        assert.ok(Object.hasOwn(dependencies, name), `Unexpected dependency: ${name}`);
        return dependencies[name];
    }, module, module.exports);
    return { plugin: module.exports.default, listeners, enabled, warnings, guilds, maps };
}

function emojiFixture() {
    const { plugin, guilds, maps } = fixture();
    const calls = [];
    const map = maps.server = { open: { roles: [] }, restricted: { roles: ["member"] } };
    const guild = guilds.server = {
        _userId: "self",
        _emojiMap: map,
        _hiddenEmojiIds: new Set(["restricted"]),
        isUsable: () => false,
        emojiIds: () => Object.keys(map)
    };
    const update = () => plugin.updateMemberEmojis("server", "self", id => calls.push(id), keep => calls.push(keep));
    return { plugin, guilds, maps, guild, calls, update };
}

test("Member updates skip only confirmed unchanged access, including servers without restricted emoji", () => {
    const { guild, update, calls } = emojiFixture();
    assert.equal(update(), false);
    guild._hiddenEmojiIds.clear();
    guild.isUsable = () => true;
    assert.equal(update(), false);
    guild._hiddenEmojiIds = null;
    delete guild._emojiMap.restricted;
    assert.equal(update(), false);
    assert.deepEqual(calls, []);
});

test("Granting or losing emoji access and unknown permissions refresh both rankings but reuse the ID index", () => {
    const { guild, update, calls } = emojiFixture();
    guild.isUsable = () => true;
    update();
    guild._hiddenEmojiIds.clear();
    guild.isUsable = () => false;
    update();
    guild._hiddenEmojiIds = null;
    update();
    assert.deepEqual(calls, ["server", true, "server", true, "server", true]);
});

test("A different account, replaced emoji map or missing server falls back to a full refresh", () => {
    const { guild, guilds, maps, update, calls } = emojiFixture();
    guild._userId = "other";
    update();
    guild._userId = "self";
    maps.server = {};
    update();
    delete guilds.server;
    update();
    assert.deepEqual(calls, ["server", false, "server", false, "server", false]);
});

test("The member and emoji options can be disabled independently", () => {
    const { plugin, update, calls } = emojiFixture();
    plugin.settings.store.optimizeEmojiProcessing = false;
    assert.equal(update(), false);
    plugin.settings.store.optimizeMemberUpdates = false;
    update();
    plugin.settings.store.optimizeEmojiProcessing = true;
    update();
    assert.deepEqual(calls, ["server", false, "server", true]);
});

test("The patched store refreshes only the current user and still invalidates the index on emoji changes", () => {
    const { plugin, guild, guilds, calls } = emojiFixture();
    plugin.settings.store.optimizeMemberUpdates = false;
    Object.setPrototypeOf(guild._emojiMap, { inherited: {} });
    const source = [
        'const displayName="EmojiStore",users={api:{getCurrentUser:()=>({id:"self"})}};',
        "class Guild{emojiIds(){return Object.keys(this._emojiMap)}}",
        "let idx=null,ready=2;const ctx={reset(){}},rank={compute(){}};",
        "function refresh(){idx=null,ctx.reset(),2===ready&&(rank.compute(),rank.compute())}",
        "function read(){if(null==idx)for(let g in idx={},guilds)for(let key of guilds[g].emojiIds())idx[key]=g;return idx}",
        "return {read,GUILD_MEMBER_UPDATE:function(a){let{user:u,guildId:g}=a;u.id===users.api.getCurrentUser()?.id&&(reload(g),refresh())},GUILD_EMOJIS_UPDATE:refresh}"
    ].join("");
    for (const reduce of [false, true]) {
        plugin.settings.store.reduceMemoryAllocations = reduce;
        let patched = source;
        for (const patch of plugin.patches) {
            if (!source.includes(patch.find) || patch.predicate?.() === false) continue;
            for (const { match, replace } of [patch.replacement].flat()) {
                const regex = new RegExp(match.source.replaceAll("\\i", "(?:[A-Za-z_$][\\w$]*)"));
                assert.match(patched, regex);
                patched = patched.replace(regex, replace);
            }
        }
        const store = compileFunction(patched, ["$self", "guilds", "reload"])(plugin, guilds, id => calls.push(id));
        if (reduce) guild.emojiIds = () => assert.fail("Unnecessary array allocation");
        const index = store.read();
        assert.deepEqual(index, { open: "server", restricted: "server" });
        store.GUILD_MEMBER_UPDATE({ guildId: "server", user: { id: "other" } });
        assert.deepEqual(calls, []);
        store.GUILD_MEMBER_UPDATE({ guildId: "server", user: { id: "self" } });
        assert.deepEqual(calls.splice(0), ["server"]);
        assert.equal(store.read(), index);
        store.GUILD_EMOJIS_UPDATE();
        assert.notEqual(store.read(), index);
    }
});

function globals(skipAnimation = false) {
    return { skipAnimation, assignments: 0, assign(options) {
        this.assignments++;
        this.skipAnimation = options.skipAnimation;
    } };
}

test("Skips existing and late loaded springs once and restores their original preferences", () => {
    const existing = globals();
    const reducedMotion = globals(true);
    const f = fixture([existing, { Globals: existing, Springs: {} }, reducedMotion]);
    f.plugin.start();
    assert.equal(existing.skipAnimation, true);
    assert.equal(existing.assignments, 1);
    const late = globals();
    for (const listener of f.listeners) {
        listener(late);
        listener({ Globals: late, Springs: {} });
        listener({ unrelated: true });
    }
    assert.equal(late.skipAnimation, true);
    assert.equal(late.assignments, 1);
    f.plugin.stop();
    assert.equal(existing.skipAnimation, false);
    assert.equal(late.skipAnimation, false);
    assert.equal(reducedMotion.skipAnimation, true);
    assert.equal(f.listeners.size, 0);
});

test("Setting changes remove the listener and disabling respects DisableAnimations", () => {
    const spring = globals();
    const f = fixture([spring]);
    f.plugin.start();
    f.plugin.settings.store.disableSpringAnimations = false;
    assert.equal(spring.skipAnimation, false);
    assert.equal(f.listeners.size, 0);
    f.plugin.settings.store.disableSpringAnimations = true;
    assert.equal(f.listeners.size, 1);
    f.enabled.add("DisableAnimations");
    f.plugin.stop();
    assert.equal(spring.skipAnimation, true);
    assert.equal(f.listeners.size, 0);
    f.plugin.start();
    assert.equal(f.listeners.size, 0);
});

test("Failing spring modules do not prevent other animations from being skipped or restored", () => {
    const spring = globals();
    const f = fixture([{ skipAnimation: false, assign() { throw new Error("Unavailable"); } }, spring]);
    assert.doesNotThrow(() => f.plugin.start());
    assert.equal(spring.skipAnimation, true);
    assert.doesNotThrow(() => f.plugin.stop());
    assert.equal(spring.skipAnimation, false);
    assert.equal(f.warnings.length, 2);
    assert.equal(f.listeners.size, 0);
});
