/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPluginEnabled } from "@api/PluginManager";
import { definePluginSettings } from "@api/Settings";
import { EquicordDevs } from "@utils/constants";
import { Logger } from "@utils/Logger";
import { isObject } from "@utils/misc";
import definePlugin, { OptionType } from "@utils/types";
import type { FluxStore, GuildEmojis } from "@vencord/discord-types";
import { findAll, findStoreLazy, moduleListeners } from "@webpack";
import { EmojiStore } from "@webpack/common";

interface SpringModule {
    Globals: {
        skipAnimation: boolean;
        assign(options: { skipAnimation: boolean; }): void;
    };
    Springs: object;
}

const logger = new Logger("HisakoOptimizations");
const RawGuildEmojiStore = findStoreLazy("RawGuildEmojiStore") as FluxStore & {
    getGuildEmojis(guildId: string): GuildEmojis["_emojiMap"] | null;
};
const springGlobals = new Map<SpringModule["Globals"], boolean>();
let started = false;

const settings = definePluginSettings({
    optimizeEmojiProcessing: {
        type: OptionType.BOOLEAN,
        description: "Reuse Discord's emoji index when a member update leaves the server's emoji list unchanged.",
        default: true
    },
    optimizeMemberUpdates: {
        type: OptionType.BOOLEAN,
        description: "Skip emoji refreshes when your server membership changes without affecting emoji access.",
        default: true
    },
    reduceMemoryAllocations: {
        type: OptionType.BOOLEAN,
        description: "Build Discord's emoji index without creating a temporary list of IDs for each server.",
        default: true,
        restartNeeded: true
    },
    disableSpringAnimations: {
        type: OptionType.BOOLEAN,
        description: "Skip Discord spring animations.",
        default: true,
        disabled: () => isPluginEnabled("DisableAnimations"),
        onChange: syncSpringAnimations
    },
    throttleActivityDom: {
        type: OptionType.BOOLEAN,
        description: "Legacy setting. Activity DOM updates are no longer delayed.",
        default: false,
        hidden: true
    },
    activityDomDelay: {
        type: OptionType.SLIDER,
        description: "Legacy setting. Activity DOM updates are no longer delayed.",
        markers: [25, 50, 75, 100, 150, 200],
        default: 100,
        stickToMarkers: false,
        hidden: true
    },
    disableTypingDots: {
        type: OptionType.BOOLEAN,
        description: "Disable the CPU intensive typing dots animation.",
        default: true,
        disabled: () => isPluginEnabled("NoTypingAnimation"),
        restartNeeded: true
    }
});

function isSpringGlobals(value: unknown): value is SpringModule["Globals"] {
    return isObject(value) && "assign" in value && typeof value.assign === "function"
        && "skipAnimation" in value && typeof value.skipAnimation === "boolean";
}

function isSpringModule(value: unknown): value is SpringModule {
    if (!isObject(value)) return false;

    const module = value as Partial<Record<keyof SpringModule, unknown>>;
    return isSpringGlobals(module.Globals) && isObject(module.Springs);
}

function skipSpringAnimations(value: unknown) {
    const globals = isSpringModule(value) ? value.Globals : value;
    if (!isSpringGlobals(globals) || springGlobals.has(globals)) return;

    try {
        springGlobals.set(globals, globals.skipAnimation);
        globals.assign({ skipAnimation: true });
    } catch (error) {
        logger.warn("Failed to update a Discord animation module.", error);
    }
}

function syncSpringAnimations() {
    const otherPluginEnabled = isPluginEnabled("DisableAnimations");
    if (started && settings.store.disableSpringAnimations && !otherPluginEnabled) {
        if (moduleListeners.has(skipSpringAnimations)) return;

        moduleListeners.add(skipSpringAnimations);
        for (const module of findAll((value: unknown) => isSpringGlobals(value) || isSpringModule(value))) skipSpringAnimations(module);
        return;
    }

    moduleListeners.delete(skipSpringAnimations);
    for (const [globals, skipAnimation] of springGlobals) {
        try {
            if (!otherPluginEnabled) globals.assign({ skipAnimation });
        } catch (error) {
            logger.warn("Failed to update a Discord animation module.", error);
        }
    }
    springGlobals.clear();
}

function hasSameEmojiAccess(guild: GuildEmojis & { _hiddenEmojiIds?: Set<string> | null; }) {
    const { _emojiMap, _hiddenEmojiIds } = guild;
    for (const id in _emojiMap) {
        if (!Object.hasOwn(_emojiMap, id)) continue;
        const emoji = _emojiMap[id];
        if (emoji.roles.length && (!_hiddenEmojiIds || _hiddenEmojiIds.has(id) === guild.isUsable(emoji))) return false;
    }
    return true;
}

export default definePlugin({
    name: "Hisako's Optimizations",
    description: "Reduces animation overhead and repeated emoji processing during member updates.",
    authors: [EquicordDevs.irritably],
    tags: ["Utility", "Appearance"],
    searchTerms: ["performance", "optimization", "lag", "animation", "emoji", "memory"],
    settings,

    patches: [
        {
            find: 'displayName="EmojiStore"',
            group: true,
            replacement: [
                {
                    match: /(?<=function \i\(\)\{)\i=null(?=,\i\.reset\(\),\d+===\i&&\(\i\.compute\(\),\i\.compute\(\)\))/,
                    replace: "arguments[0]!==true&&($&)"
                },
                {
                    match: /(?<=GUILD_MEMBER_UPDATE:function\(\i\)\{.{0,90}?;)(\i\.id===\i\.\i\.getCurrentUser\(\)\?\.id)&&\((\i)\((\i)\),(\i)\(\)\)(?=\})/,
                    replace: "if($1)return $self.updateMemberEmojis($3,arguments[0].user.id,$2,$4)"
                }
            ]
        },
        {
            find: ".keys(this._emojiMap)",
            predicate: () => settings.store.reduceMemoryAllocations,
            replacement: {
                match: /for\(let (\i) of (\i)\[(\i)\]\.emojiIds\(\)\)(\i)\[\1\]=\3/,
                replace: "$self.indexEmojiIds($4,$3,$2[$3])"
            }
        },
        {
            find: "dotCycle",
            predicate: () => settings.store.disableTypingDots && !isPluginEnabled("NoTypingAnimation"),
            group: true,
            replacement: [
                {
                    match: /focused:(\i)/g,
                    replace: (_: string, focused: string) => `_focused:${focused}=false`
                },
                {
                    match: /(?<=to:)async \i=>\{.{0,350}?\}(?=\}\),"animate-always")/,
                    replace: "()=>{}"
                }
            ]
        }
    ],

    updateMemberEmojis(guildId: string, userId: string, rebuild: (id: string) => void, refresh: (keepIndex?: boolean) => void) {
        const { optimizeEmojiProcessing, optimizeMemberUpdates } = settings.store;
        const guild = (optimizeEmojiProcessing || optimizeMemberUpdates) && EmojiStore.getGuilds()[guildId];
        const sameMap = !!guild && guild._userId === userId && guild._emojiMap === RawGuildEmojiStore.getGuildEmojis(guildId);
        if (optimizeMemberUpdates && sameMap && hasSameEmojiAccess(guild)) return false;

        rebuild(guildId);
        refresh(optimizeEmojiProcessing && sameMap);
    },

    indexEmojiIds(index: Record<string, string>, guildId: string, guild: GuildEmojis) {
        const map = guild._emojiMap;
        for (const id in map) {
            if (Object.hasOwn(map, id)) index[id] = guildId;
        }
    },

    start() {
        started = true;
        syncSpringAnimations();
    },

    stop() {
        started = false;
        syncSpringAnimations();
    }
});
