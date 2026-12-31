/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { isPluginEnabled } from "@api/PluginManager";
import { SettingsStore } from "@api/Settings";
import PinDMs from "@plugins/pinDms";
import { init } from "@plugins/pinDms/data";

const KEYS = ["active", "hideInterface", "manualMode", "enabled", "streamerMode", "blacklistedGuilds"] as const;

export function installPinDmsPrivacy(isInterfaceHidden: () => boolean) {
    const originals = {
        categoryLen: PinDMs.categoryLen,
        getChannelList: PinDMs.getChannelList,
        getNavigationChannels: PinDMs.getNavigationChannels,
        makeProps: PinDMs.makeProps,
        makeSpanProps: PinDMs.makeSpanProps
    };
    PinDMs.categoryLen = () => isInterfaceHidden() ? 0 : originals.categoryLen.call(PinDMs);
    PinDMs.getChannelList = channelIds => isInterfaceHidden() ? { pinnedChannelIds: [], privateChannelIds: channelIds } : originals.getChannelList(channelIds);
    PinDMs.getNavigationChannels = channelIds => isInterfaceHidden() ? channelIds : originals.getNavigationChannels(channelIds);
    PinDMs.makeProps = (instance, props) => originals.makeProps.call(PinDMs, isInterfaceHidden() ? null : instance, props);
    PinDMs.makeSpanProps = () => isInterfaceHidden() ? undefined : originals.makeSpanProps.call(PinDMs);

    function refresh() {
        if (isPluginEnabled("PinDMs")) void init();
    }
    for (const key of KEYS) SettingsStore.addChangeListener(`plugins.GhostClient.${key}`, refresh);
    refresh();

    return {
        refresh,
        stop() {
            for (const key of KEYS) SettingsStore.removeChangeListener(`plugins.GhostClient.${key}`, refresh);
            Object.assign(PinDMs, originals);
            refresh();
        }
    };
}
