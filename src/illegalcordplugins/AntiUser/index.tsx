/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { definePluginSettings } from "@api/Settings";
import { EquicordDevs } from "@utils/constants";
import definePlugin, { OptionType } from "@utils/types";
import type { User, VoiceState } from "@vencord/discord-types";
import { ChannelType } from "@vencord/discord-types/enums";
import {
    ChannelActions,
    ChannelStore,
    GuildChannelStore,
    GuildStore,
    Menu,
    PermissionsBits,
    PermissionStore,
    SelectedChannelStore,
    showToast,
    SnowflakeUtils,
    UserStore,
    VoiceStateStore
} from "@webpack/common";

const idSeparator = /[\s,]+/;
let lastMove: { channelId: string; counts: Map<string, number>; } | undefined;

function resetJoins() {
    lastMove = undefined;
}

const settings = definePluginSettings({
    userIds: {
        type: OptionType.STRING,
        displayName: "User IDs to avoid",
        description: "Enter one Discord user ID per line or separate them with commas or spaces.",
        multiline: true,
        default: "",
        onChange: resetJoins,
        isValid(value: string) {
            return value.split(idSeparator).every(id => !id || SnowflakeUtils.isProbablyAValidSnowflake(id))
                || "Enter valid Discord user IDs.";
        }
    },
    showInContextMenu: {
        type: OptionType.BOOLEAN,
        description: "Show the AntiUser blacklist option when you right click a user.",
        default: true
    },
    disconnectOnJoin: {
        type: OptionType.BOOLEAN,
        displayName: "Disconnect from voice",
        description: "Disconnect when someone on your list joins your channel. Turn this off to move to a random voice channel in the same server.",
        default: false,
        onChange: resetJoins
    },
    disconnectOnRepeat: {
        type: OptionType.BOOLEAN,
        displayName: "Disconnect after repeated joins",
        description: "Disconnect if the same person follows you into consecutive voice channels. Changing channels yourself resets the count.",
        default: true,
        onChange: resetJoins,
        hidden() {
            return this.store.disconnectOnJoin;
        }
    },
    joinLimit: {
        type: OptionType.NUMBER,
        description: "The first join counts. Set this to 3 to move twice and disconnect on the third join.",
        min: 2,
        default: 3,
        hidden() {
            return this.store.disconnectOnJoin || !this.store.disconnectOnRepeat;
        },
        isValid(value: number) {
            return Number.isInteger(Number(value)) || "Enter a whole number.";
        }
    },
    onlyOccupiedChannels: {
        type: OptionType.BOOLEAN,
        description: "Only join voice channels where at least one person is already connected. Bots don't count.",
        default: false,
        hidden() {
            return this.store.disconnectOnJoin;
        }
    },
    minimumFreeSlots: {
        type: OptionType.NUMBER,
        description: "Count yourself too. Set this to 2 for you and a friend. Only you will move.",
        min: 1,
        max: 99,
        default: 1,
        hidden() {
            return this.store.disconnectOnJoin;
        },
        isValid(value: number) {
            return Number.isInteger(Number(value)) || "Enter a whole number.";
        }
    }
});

export default definePlugin({
    name: "AntiUser",
    description: "Moves you to another voice channel or disconnects you when someone on your list joins yours.",
    authors: [EquicordDevs.irritably],
    tags: ["Voice", "Utility"],
    settings,
    stop: resetJoins,

    contextMenus: {
        "user-context"(children, { user }: { user?: User; }) {
            if (!settings.store.showInContextMenu || !user || user.id === UserStore.getCurrentUser().id) return;

            const ids = new Set(settings.store.userIds.split(idSeparator).filter(Boolean));
            const listed = ids.has(user.id);
            children.push(
                <Menu.MenuItem
                    id="vc-anti-user-blacklist"
                    label={listed ? "Remove from Blacklist AntiUser" : "Add to Blacklist AntiUser"}
                    color={listed ? undefined : "danger"}
                    action={() => {
                        if (listed) ids.delete(user.id);
                        else ids.add(user.id);
                        settings.store.userIds = [...ids].join("\n");
                    }}
                />
            );
        }
    },

    flux: {
        VOICE_CHANNEL_SELECT({ channelId }: { channelId: string | null; }) {
            if (channelId !== lastMove?.channelId) resetJoins();
        },

        VOICE_STATE_UPDATES({ voiceStates }: { voiceStates: VoiceState[]; }) {
            const currentId = SelectedChannelStore.getVoiceChannelId();
            if (!currentId) return resetJoins();

            const joins = voiceStates.filter(state => state.channelId === currentId && state.oldChannelId !== currentId);
            if (!joins.length) return;

            const { userIds, disconnectOnJoin, disconnectOnRepeat, joinLimit, onlyOccupiedChannels, minimumFreeSlots } = settings.store;
            const avoided = new Set(userIds.split(idSeparator));
            const selfId = UserStore.getCurrentUser().id;
            const previous = lastMove?.channelId === currentId ? lastMove.counts : undefined;
            const counts = new Map<string, number>();
            for (const { userId } of joins) {
                if (userId !== selfId && avoided.has(userId)) counts.set(userId, (previous?.get(userId) ?? 0) + 1);
            }
            if (!counts.size) return;

            const current = ChannelStore.getChannel(currentId);
            if (current.type !== ChannelType.GUILD_VOICE) return;

            if (disconnectOnJoin || (disconnectOnRepeat && Math.max(...counts.values()) >= joinLimit)) {
                resetJoins();
                ChannelActions.selectVoiceChannel(null);
                return;
            }

            const { afkChannelId } = GuildStore.getGuild(current.guild_id);
            const candidates = GuildChannelStore.getChannels(current.guild_id).VOCAL.filter(({ channel }) => {
                if (channel.type !== ChannelType.GUILD_VOICE || channel.id === currentId || channel.id === afkChannelId) return false;
                if (!PermissionStore.can(PermissionsBits.VIEW_CHANNEL, channel) || !PermissionStore.can(PermissionsBits.CONNECT, channel)) return false;

                const members = Object.values(VoiceStateStore.getVoiceStatesForChannel(channel.id) ?? {});
                if (channel.userLimit && channel.userLimit - members.length < minimumFreeSlots) return false;
                if (members.some(state => avoided.has(state.userId))) return false;
                return !onlyOccupiedChannels || members.some(state => !UserStore.getUser(state.userId).bot);
            });

            if (!candidates.length) {
                showToast({ text: "AntiUser couldn't find a suitable voice channel in this server." });
                return;
            }

            const { channel } = candidates[Math.floor(Math.random() * candidates.length)];
            if (disconnectOnRepeat) lastMove = { channelId: channel.id, counts };
            ChannelActions.selectVoiceChannel(channel.id);
        }
    }
});
