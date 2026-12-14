/*
 * Vencord, a Discord client mod
 * Copyright (c) 2026 Vendicated and contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import "./style.css";

import { showNotification } from "@api/Notifications";
import { isPluginEnabled, plugins } from "@api/PluginManager";
import { definePluginSettings } from "@api/Settings";
import { BaseText } from "@components/BaseText";
import { Button } from "@components/Button";
import { CodeBlock } from "@components/CodeBlock";
import ErrorBoundary from "@components/ErrorBoundary";
import { Flex } from "@components/Flex";
import { FormSwitch } from "@components/FormSwitch";
import { ClockIcon, CopyIcon, MagnifyingGlassIcon, ResetIcon } from "@components/Icons";
import { isGhostClientActive } from "@illegalcordplugins/ghostClient/settings";
import SettingsPlugin from "@plugins/_core/settings";
import { EquicordDevs, IS_LINUX } from "@utils/constants";
import { classNameFactory } from "@utils/css";
import { copyWithToast } from "@utils/discord";
import { Logger } from "@utils/Logger";
import { isObject, removeFromArray } from "@utils/misc";
import { useFixedTimer } from "@utils/react";
import definePlugin, { OptionType, type Plugin, StartAt } from "@utils/types";
import { React, SettingsRouter, TabBar, TextInput, useState } from "@webpack/common";

import { recordHealthCallback } from "./causes";
import { ClientHealthPage, resetHealth, startHealth, stopHealth } from "./health";
import { startResourceMonitor, stopResourceMonitor } from "./resourceMonitor";

type SortBy = "impact" | "cpu" | "memory" | "calls" | "resources";
type ClientDiagnosticsTab = "diagnostics" | "analysis" | "monitor" | "health" | "guide" | "settings";
type SettingKey = "sortBy" | "showDisabled" | "showApiPlugins" | "refreshMs";
type ResourceKey = "intervals" | "pendingTimeouts" | "animationFrames" | "listeners";
type AnyCallback = (this: unknown, ...args: never[]) => unknown;

interface PerformanceMemory {
    usedJSHeapSize: number;
    totalJSHeapSize: number;
    jsHeapSizeLimit: number;
}

interface PerformanceWithMemory extends Performance {
    memory?: PerformanceMemory;
}

interface ActiveContext {
    pluginName: string;
    surface: string;
    session: object;
}

interface SurfaceStats {
    calls: number;
    totalMs: number;
    maxMs: number;
    slowCalls: number;
    asyncMs: number;
}

interface PluginStats {
    name: string;
    calls: number;
    totalMs: number;
    maxMs: number;
    slowCalls: number;
    asyncCalls: number;
    asyncMs: number;
    errors: number;
    heapIncrease: number;
    heapDecrease: number;
    lastHeapDelta: number;
    memorySamples: number;
    nextMemorySample: number;
    intervals: number;
    pendingTimeouts: number;
    animationFrames: number;
    listeners: number;
    surfaces: Record<string, SurfaceStats>;
}

interface DiagnosticsRow extends PluginStats {
    enabled: boolean;
    api: boolean;
    impact: number;
    hotSurface: string;
    resources: number;
}

interface SourceSnippet {
    surface: string;
    label: string;
    code: string;
    source?: WeakRef<object>;
}

interface ListenerOwner {
    pluginName: string;
    cleanup?(): void;
}

interface ImpactReason {
    label: string;
    value: string;
    description: string;
    level: "high" | "medium" | "low";
}

interface ImpactAnalysisItem {
    row: DiagnosticsRow;
    reasons: ImpactReason[];
    recommendation: string;
    shouldDisable: boolean;
    summary: string;
}

const PLUGIN_NAME = "ClientDiagnostics";
const ENTRY_KEY = "illegalcord_client_diagnostics";
const SETTINGS_KEYS: SettingKey[] = ["sortBy", "showDisabled", "showApiPlugins", "refreshMs"];
const REFRESH_SETTING_KEYS: SettingKey[] = ["refreshMs"];
const MONITOR_SETTING_KEYS: SettingKey[] = ["showDisabled", "showApiPlugins", "refreshMs"];
const LAG_NOTIFICATION_CHECK_MS = 30_000;
const LAG_NOTIFICATION_COOLDOWN_MS = 10 * 60_000;
const LAG_NOTIFICATION_MIN_COLLECTION_MS = 30_000;
const cl = classNameFactory("vc-client-diagnostics-");
const logger = new Logger("ClientDiagnostics");
const GUIDE_ITEMS = [
    {
        label: "Impact",
        description: "An internal score that combines per-minute CPU, slow calls, callback errors, net heap growth, and active resources with the worst observed spike. The higher it is, the more the plugin deserves attention."
    },
    {
        label: "CPU",
        description: "The total time measured plugin functions spent on the JavaScript thread since collection started or was reset."
    },
    {
        label: "Calls",
        description: "The number of times a measured plugin function was called."
    },
    {
        label: "Slow",
        description: "Counts how many calls passed the slow call threshold configured in the plugin settings."
    },
    {
        label: "Heap net",
        description: "Shows increases minus decreases in sampled plugin heap measurements. It uses Chromium heap data, so it does not represent the full process RAM."
    },
    {
        label: "Resources",
        description: "Adds up still-active resources created by the plugin, such as intervals, pending timeouts, animation frames, and listeners."
    },
    {
        label: "Listeners",
        description: "Counts event listeners registered while the plugin was running measured code."
    },
    {
        label: "Hot surface",
        description: "Shows the plugin surface that consumed the most total time, such as start, flux, interval, command, or context menu."
    },
    {
        label: "Max",
        description: "The slowest single call observed for that plugin."
    },
    {
        label: "Errors",
        description: "Counts measured callbacks and promises that failed. Repeated errors often identify a broken plugin even when its CPU use is low."
    }
] satisfies Array<{ label: string; description: string; }>;

const MONITOR_GUIDE_ITEMS = [
    {
        label: "Extra CPU",
        description: "In the monitor, this compares the plugin CPU time with the time elapsed since reset. It estimates the extra observed work."
    },
    {
        label: "CPU share",
        description: "Shows how much of the measured plugin CPU time belongs to the selected plugin."
    },
    {
        label: "Extra RAM",
        description: "Compares the plugin's observed net heap growth with the JavaScript heap currently in use."
    },
    {
        label: "RAM share",
        description: "Shows how much of the measured heap growth belongs to the selected plugin."
    }
] satisfies Array<{ label: string; description: string; }>;

const settings = definePluginSettings({
    profilingEnabled: {
        type: OptionType.BOOLEAN,
        displayName: "Collect diagnostics",
        description: "Collect plugin timings, heap usage, and client health. Turning collection off also pauses lag notifications and automatic resource restarts.",
        default: true,
        onChange: syncProfiling
    },
    profilingPause: {
        type: OptionType.COMPONENT,
        component: ProfilingPauseControls,
        default: null
    },
    sortBy: {
        type: OptionType.SELECT,
        description: "Controls the default sorting in the diagnostics table.",
        options: [
            { label: "Impact", value: "impact", default: true },
            { label: "CPU time", value: "cpu" },
            { label: "Memory delta", value: "memory" },
            { label: "Calls", value: "calls" },
            { label: "Resources", value: "resources" }
        ]
    },
    showDisabled: {
        type: OptionType.BOOLEAN,
        description: "Include disabled plugins in the table.",
        default: false
    },
    showApiPlugins: {
        type: OptionType.BOOLEAN,
        description: "Include internal API plugins in the table.",
        default: false
    },
    refreshMs: {
        type: OptionType.SLIDER,
        description: "How often the diagnostics page refreshes.",
        markers: [500, 1000, 2000, 5000],
        default: 1000
    },
    slowCallThresholdMs: {
        type: OptionType.SLIDER,
        description: "Callback time that counts as a slow call.",
        markers: [8, 16, 33, 50, 100],
        default: 16
    },
    trackMemory: {
        type: OptionType.BOOLEAN,
        description: "Measure sampled Chromium JS heap changes when available.",
        default: true
    },
    memorySamplingMs: {
        type: OptionType.SLIDER,
        displayName: "Memory sampling interval (ms)",
        description: "Minimum time between heap measurements for each plugin. Set to 0 to measure every callback.",
        markers: [0, 100, 250, 1000],
        default: 100
    },
    lagNotifications: {
        type: OptionType.BOOLEAN,
        description: "Send a notification when a plugin may make Discord lag.",
        default: true,
        onChange: syncLagNotifications
    },
    autoRestart: {
        type: OptionType.BOOLEAN,
        displayName: "Automatic resource restarts",
        description: "Automatically restart the desktop client after sustained high CPU or memory usage. Click the restart notification to cancel.",
        default: false,
        target: "DESKTOP",
        onChange: syncResourceMonitor
    },
    restartCpuPercent: {
        type: OptionType.NUMBER,
        displayName: "CPU threshold (%)",
        description: "Discord CPU usage as a percentage of total system capacity. Set to 0 to disable this threshold.",
        default: 80,
        target: "DESKTOP",
        disabled: () => !settings.store.autoRestart,
        isValid: (value: number) => Number.isFinite(value) && value >= 0 && value <= 100 || "Enter a percentage from 0 to 100.",
        onChange: syncResourceMonitor
    },
    restartMemoryMb: {
        type: OptionType.NUMBER,
        displayName: "RAM threshold (MiB)",
        description: "Combined RAM usage of Discord processes in MiB. Set to 0 to disable this threshold. Available on Windows and macOS.",
        default: 4096,
        target: "DESKTOP",
        disabled: () => !settings.store.autoRestart || IS_LINUX,
        isValid: (value: number) => Number.isInteger(value) && value >= 0 && value <= 65_536 || "Enter a whole number from 0 to 65536.",
        onChange: syncResourceMonitor
    },
    restartAfterSeconds: {
        type: OptionType.SLIDER,
        displayName: "Time above threshold (seconds)",
        description: "How long the same threshold must remain exceeded before a restart is scheduled. Monitoring skips the first minute after starting.",
        markers: [10, 30, 60, 120],
        default: 30,
        target: "DESKTOP",
        disabled: () => !settings.store.autoRestart,
        onChange: syncResourceMonitor
    },
    restartCooldownMinutes: {
        type: OptionType.SLIDER,
        displayName: "Restart cooldown (minutes)",
        description: "Minimum time between automatic restart attempts, including cancelled attempts. This limit survives client restarts.",
        markers: [5, 15, 30, 60],
        default: 15,
        target: "DESKTOP",
        disabled: () => !settings.store.autoRestart,
        onChange: syncResourceMonitor
    },
    restartPauseDuringCalls: {
        type: OptionType.BOOLEAN,
        displayName: "Pause restarts during calls",
        description: "Wait until your voice call or screen share ends before restarting automatically.",
        default: true,
        target: "DESKTOP",
        disabled: () => !settings.store.autoRestart,
        onChange: syncResourceMonitor
    }
}).withPrivateSettings<{ lastResourceRestartAt?: number; pausedUntil?: number; }>();

const PROFILING_KEYS: ("profilingEnabled" | "pausedUntil")[] = ["profilingEnabled", "pausedUntil"];

const activeStack: ActiveContext[] = [];
const stats = new Map<string, PluginStats>();
const measuredFunctions = new WeakMap<object, AnyCallback>();
const intervalOwners = new Map<number, string>();
const timeoutOwners = new Map<number, string>();
const frameOwners = new Map<number, string>();
let listenerOwners = new WeakMap<EventTarget, Map<string, Map<EventListenerOrEventListenerObject, ListenerOwner>>>();
const listenerCountByPlugin = new Map<string, number>();
const sourceSnippets = new Map<string, SourceSnippet[]>();
const sourceCode = new WeakMap<object, string>();
const patchSnippets = new WeakMap<Plugin, SourceSnippet[]>();

let startedAt = Date.now();
let restoreGlobalProbes: (() => void) | undefined;
let profilingSession: object | undefined;
let resumeTimer: number | undefined;
let lagNotificationInterval: number | undefined;
let lagNotificationPending = false;
let pluginStarted = false;
const lagNotificationTimes = new Map<string, number>();

function createPluginStats(pluginName: string): PluginStats {
    return {
        name: pluginName,
        calls: 0,
        totalMs: 0,
        maxMs: 0,
        slowCalls: 0,
        asyncCalls: 0,
        asyncMs: 0,
        errors: 0,
        heapIncrease: 0,
        heapDecrease: 0,
        lastHeapDelta: 0,
        memorySamples: 0,
        nextMemorySample: 0,
        intervals: 0,
        pendingTimeouts: 0,
        animationFrames: 0,
        listeners: 0,
        surfaces: {}
    };
}

function getPluginStats(pluginName: string) {
    let stat = stats.get(pluginName);

    if (!stat) {
        stat = createPluginStats(pluginName);
        stats.set(pluginName, stat);
    }

    return stat;
}

function getSurfaceStats(stat: PluginStats, surface: string) {
    return stat.surfaces[surface] ??= {
        calls: 0,
        totalMs: 0,
        maxMs: 0,
        slowCalls: 0,
        asyncMs: 0
    };
}

function getHeapUsed() {
    const { memory } = (performance as PerformanceWithMemory);
    return memory?.usedJSHeapSize;
}

function recordCall(stat: PluginStats, surface: string, duration: number, failed: boolean, beforeHeap?: number, afterHeap?: number) {
    const surfaceStat = getSurfaceStats(stat, surface);
    const isSlow = duration >= (settings.plain.slowCallThresholdMs ?? settings.def.slowCallThresholdMs.default);

    stat.calls++;
    stat.totalMs += duration;
    stat.maxMs = Math.max(stat.maxMs, duration);

    surfaceStat.calls++;
    surfaceStat.totalMs += duration;
    surfaceStat.maxMs = Math.max(surfaceStat.maxMs, duration);

    if (isSlow) {
        stat.slowCalls++;
        surfaceStat.slowCalls++;
    }

    if (failed) stat.errors++;

    if (beforeHeap !== undefined && afterHeap !== undefined) {
        stat.memorySamples++;
        const delta = afterHeap - beforeHeap;
        stat.lastHeapDelta = delta;

        if (delta > 0) stat.heapIncrease += delta;
        else stat.heapDecrease -= delta;
    }
}

function recordAsync(session: object, pluginName: string, surface: string, duration: number, failed: boolean) {
    if (session !== profilingSession) return;

    const stat = getPluginStats(pluginName);
    const surfaceStat = getSurfaceStats(stat, surface);

    stat.asyncCalls++;
    stat.asyncMs += duration;
    surfaceStat.asyncMs += duration;
    if (failed) stat.errors++;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    if (value === null) return false;

    const valueType = typeof value;
    if (valueType !== "object" && valueType !== "function") return false;

    const { then } = (value as { then?: unknown; });
    return typeof then === "function";
}

function normalizeCodeSnippet(code: string) {
    return code.trim().replace(/\n{3,}/g, "\n\n").slice(0, 6000);
}

function stringifyCodePart(value: unknown) {
    if (typeof value === "function") {
        let code = sourceCode.get(value);
        if (code === undefined) {
            code = normalizeCodeSnippet(value.toString());
            sourceCode.set(value, code);
        }
        return code;
    }
    if (value instanceof RegExp) return value.toString();
    if (typeof value === "string") return value;
    return String(value);
}

function rememberSourceSnippet(pluginName: string, surface: string, label: string, source: unknown) {
    if (typeof source !== "function") return;

    const snippets = sourceSnippets.get(pluginName) ?? [];
    for (const snippet of snippets) {
        if (snippet.surface === surface && snippet.source?.deref() === source) return;
    }
    const reference = new WeakRef(source);

    let code: string | undefined;
    snippets.push({
        surface, label, source: reference,
        get code() {
            const callback = reference.deref();
            return code ??= callback ? stringifyCodePart(callback) : "";
        }
    });
    if (snippets.length > 30) snippets.shift();
    sourceSnippets.set(pluginName, snippets);
}

function runMeasured<T extends AnyCallback>(context: ActiveContext, original: T, receiver: ThisParameterType<T>, args: Parameters<T>): ReturnType<T> {
    const { pluginName, surface, session } = context;
    const stat = getPluginStats(pluginName);
    const { trackMemory = settings.def.trackMemory.default, memorySamplingMs = settings.def.memorySamplingMs.default } = settings.plain;
    let start = performance.now();
    const sampleMemory = trackMemory && (memorySamplingMs === 0 || start >= stat.nextMemorySample);
    const beforeHeap = sampleMemory ? getHeapUsed() : undefined;
    if (sampleMemory) {
        stat.nextMemorySample = start + memorySamplingMs;
        start = performance.now();
    }
    let failed = true;

    activeStack.push(context);

    try {
        const result = original.apply(receiver, args) as ReturnType<T>;

        if (session === profilingSession && isPromiseLike(result)) {
            const asyncStart = performance.now();
            void Promise.resolve(result).then(
                () => recordAsync(session, pluginName, surface, performance.now() - asyncStart, false),
                () => recordAsync(session, pluginName, surface, performance.now() - asyncStart, true)
            );
        }

        failed = false;
        return result;
    } finally {
        activeStack.pop();
        if (session === profilingSession) {
            const end = performance.now();
            if (activeStack.length === 0) recordHealthCallback(pluginName, surface, start, end);
            recordCall(stat, surface, end - start, failed, beforeHeap, beforeHeap === undefined ? undefined : getHeapUsed());
        }
    }
}

function wrapMeasured<T extends AnyCallback>(pluginName: string, surface: string, original: T): T {
    let context: ActiveContext | undefined;
    const wrapped = function (this: ThisParameterType<T>, ...args: Parameters<T>): ReturnType<T> {
        const session = profilingSession;
        if (!session) return original.apply(this, args) as ReturnType<T>;
        if (context?.session !== session) context = { pluginName, surface, session };
        return runMeasured(context, original, this, args);
    } as T;

    measuredFunctions.set(wrapped, original);
    return wrapped;
}

function wrapObjectMethod(owner: Record<PropertyKey, unknown>, key: string, pluginName: string, surface: string) {
    const original = owner[key];

    if (typeof original !== "function") return;

    rememberSourceSnippet(pluginName, surface, `${surface} callback`, measuredFunctions.get(original) ?? original);
    if (!measuredFunctions.has(original)) owner[key] = wrapMeasured(pluginName, surface, original as AnyCallback);
}

function asRecord(value: unknown) {
    return isObject(value) ? value as Record<PropertyKey, unknown> : null;
}

function getPatchSnippets(plugin: Plugin): SourceSnippet[] {
    const cached = patchSnippets.get(plugin);
    if (cached) return cached;

    const snippets: SourceSnippet[] = [];
    for (const [patchIndex, patch] of (plugin.patches ?? []).entries()) {
        const replacements = Array.isArray(patch.replacement) ? patch.replacement : [patch.replacement];

        for (const [replacementIndex, replacement] of replacements.entries()) {
            let code: string | undefined;
            snippets.push({
                surface: "patch",
                label: `patch ${patchIndex + 1}.${replacementIndex + 1}`,
                get code() {
                    return code ??= normalizeCodeSnippet([
                        `find: ${stringifyCodePart(patch.find)}`,
                        `match: ${stringifyCodePart(replacement.match)}`,
                        `replace: ${stringifyCodePart(replacement.replace)}`
                    ].join("\n"));
                }
            });
        }
    }
    patchSnippets.set(plugin, snippets);
    return snippets;
}

function instrumentPlugin(plugin: Plugin) {
    if (plugin.name === PLUGIN_NAME) return;

    const pluginRecord = asRecord(plugin);
    if (!pluginRecord) return;

    wrapObjectMethod(pluginRecord, "start", plugin.name, "start");
    wrapObjectMethod(pluginRecord, "stop", plugin.name, "stop");
    wrapObjectMethod(pluginRecord, "onBeforeMessageSend", plugin.name, "message send");
    wrapObjectMethod(pluginRecord, "onBeforeMessageEdit", plugin.name, "message edit");
    wrapObjectMethod(pluginRecord, "onMessageClick", plugin.name, "message click");
    wrapObjectMethod(pluginRecord, "renderMessageAccessory", plugin.name, "message accessory");
    wrapObjectMethod(pluginRecord, "renderMessageDecoration", plugin.name, "message decoration");
    wrapObjectMethod(pluginRecord, "renderMemberListDecorator", plugin.name, "member list decorator");
    wrapObjectMethod(pluginRecord, "renderNicknameIcon", plugin.name, "nickname icon");

    for (const command of plugin.commands ?? []) {
        const commandRecord = asRecord(command);
        if (commandRecord) wrapObjectMethod(commandRecord, "execute", plugin.name, "command");
    }

    const fluxRecord = asRecord(plugin.flux);
    if (fluxRecord) {
        for (const event of Object.keys(fluxRecord)) {
            wrapObjectMethod(fluxRecord, event, plugin.name, `flux ${event}`);
        }
    }

    const contextMenuRecord = asRecord(plugin.contextMenus);
    if (contextMenuRecord) {
        for (const menu of Object.keys(contextMenuRecord)) {
            wrapObjectMethod(contextMenuRecord, menu, plugin.name, `context menu ${menu}`);
        }
    }

    const renderFields = [
        ["chatBarButton", "render", "chat bar button"],
        ["chatBarButtonWrapper", "wrapper", "chat bar wrapper"],
        ["messagePopoverButton", "render", "message popover"],
        ["headerBarButton", "render", "header bar button"],
        ["userAreaButton", "render", "user area button"],
        ["renderProfileCollection", "render", "profile collection"],
        ["renderProfileSection", "render", "profile section"]
    ] as const;

    for (const [field, key, surface] of renderFields) {
        const owner = asRecord(pluginRecord[field]);
        if (owner) wrapObjectMethod(owner, key, plugin.name, surface);
    }

    wrapObjectMethod(pluginRecord, "audioProcessor", plugin.name, "audio processor");
    wrapObjectMethod(pluginRecord, "gifPickerContextMenu", plugin.name, "GIF picker context menu");

    if (typeof plugin.toolboxActions === "function") {
        wrapObjectMethod(pluginRecord, "toolboxActions", plugin.name, "toolbox actions");
    } else {
        const toolboxRecord = asRecord(plugin.toolboxActions);
        if (toolboxRecord) for (const label of Object.keys(toolboxRecord)) {
            wrapObjectMethod(toolboxRecord, label, plugin.name, `toolbox ${label}`);
        }
    }
}

function currentContext() {
    const context = activeStack[activeStack.length - 1];
    if (context && context.session === profilingSession && context.pluginName !== PLUGIN_NAME) return context;
}

function changeResource(pluginName: string, key: ResourceKey, delta: 1 | -1) {
    const stat = getPluginStats(pluginName);
    stat[key] = Math.max(0, stat[key] + delta);
}

function rememberResource(map: Map<number, string>, id: number, pluginName: string, key: ResourceKey) {
    map.set(id, pluginName);
    changeResource(pluginName, key, 1);
}

function forgetResource(map: Map<number, string>, id: number, key: ResourceKey) {
    const pluginName = map.get(id);
    if (!pluginName) return;

    map.delete(id);
    changeResource(pluginName, key, -1);
}

function getListenerSource(listener: EventListenerOrEventListenerObject) {
    if (typeof listener === "function") return listener;

    const record = asRecord(listener);
    const handleEvent = record?.handleEvent;

    return typeof handleEvent === "function" ? handleEvent : undefined;
}

function getEventKey(type: string, options?: boolean | AddEventListenerOptions) {
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    return `${type}:${capture}`;
}

function changeListenerCount(pluginName: string, delta: 1 | -1) {
    const count = Math.max(0, (listenerCountByPlugin.get(pluginName) ?? 0) + delta);

    if (count === 0) listenerCountByPlugin.delete(pluginName);
    else listenerCountByPlugin.set(pluginName, count);

    changeResource(pluginName, "listeners", delta);
}

function rememberListener(target: EventTarget, type: string, listener: EventListenerOrEventListenerObject, pluginName: string, options?: boolean | AddEventListenerOptions) {
    const key = getEventKey(type, options);
    let targetListeners = listenerOwners.get(target);

    if (!targetListeners) {
        targetListeners = new Map();
        listenerOwners.set(target, targetListeners);
    }

    let listeners = targetListeners.get(key);
    if (!listeners) {
        listeners = new Map();
        targetListeners.set(key, listeners);
    }

    if (listeners.has(listener)) return;

    const owner: ListenerOwner = { pluginName };
    listeners.set(listener, owner);
    rememberSourceSnippet(pluginName, `event listener ${type}`, `event listener ${type}`, getListenerSource(listener));
    changeListenerCount(pluginName, 1);
    return owner;
}

function forgetListener(target: EventTarget, type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) {
    const targetListeners = listenerOwners.get(target);
    if (!targetListeners) return;
    const key = getEventKey(type, options);
    const listeners = targetListeners.get(key);
    if (!listeners) return;
    const owner = listeners.get(listener);

    if (!owner) return;

    owner.cleanup?.();
    listeners.delete(listener);
    if (listeners.size === 0) targetListeners.delete(key);
    if (targetListeners.size === 0) listenerOwners.delete(target);
    changeListenerCount(owner.pluginName, -1);
}

function installGlobalProbes() {
    const originalSetTimeout = window.setTimeout;
    const originalClearTimeout = window.clearTimeout;
    const originalSetInterval = window.setInterval;
    const originalClearInterval = window.clearInterval;
    const originalRequestAnimationFrame = window.requestAnimationFrame;
    const originalCancelAnimationFrame = window.cancelAnimationFrame;
    const originalAddEventListener = EventTarget.prototype.addEventListener;
    const originalRemoveEventListener = EventTarget.prototype.removeEventListener;
    const probeListeners = new AbortController();

    window.setTimeout = ((handler: string | ((...args: unknown[]) => void), timeout?: number, ...args: unknown[]) => {
        const context = currentContext();

        if (!context || typeof handler !== "function") {
            return originalSetTimeout(handler, timeout, ...args);
        }

        let id = 0;
        const measured = wrapMeasured(context.pluginName, "timeout", handler);
        const wrapped = (...callbackArgs: unknown[]) => {
            forgetResource(timeoutOwners, id, "pendingTimeouts");
            return measured(...callbackArgs);
        };

        rememberSourceSnippet(context.pluginName, "timeout", "setTimeout callback", handler);
        id = originalSetTimeout(wrapped, timeout, ...args);
        rememberResource(timeoutOwners, id, context.pluginName, "pendingTimeouts");
        return id;
    }) as typeof window.setTimeout;

    window.clearTimeout = ((id?: number) => {
        if (id !== undefined) {
            forgetResource(timeoutOwners, id, "pendingTimeouts");
            forgetResource(intervalOwners, id, "intervals");
        }
        return originalClearTimeout(id);
    }) as typeof window.clearTimeout;

    window.setInterval = ((handler: string | ((...args: unknown[]) => void), timeout?: number, ...args: unknown[]) => {
        const context = currentContext();

        if (!context || typeof handler !== "function") {
            return originalSetInterval(handler, timeout, ...args);
        }

        const wrapped = wrapMeasured(context.pluginName, "interval", handler);
        const id = originalSetInterval(wrapped, timeout, ...args);

        rememberSourceSnippet(context.pluginName, "interval", "setInterval callback", handler);
        rememberResource(intervalOwners, id, context.pluginName, "intervals");
        return id;
    }) as typeof window.setInterval;

    window.clearInterval = ((id?: number) => {
        if (id !== undefined) {
            forgetResource(intervalOwners, id, "intervals");
            forgetResource(timeoutOwners, id, "pendingTimeouts");
        }
        return originalClearInterval(id);
    }) as typeof window.clearInterval;

    window.requestAnimationFrame = callback => {
        const context = currentContext();

        if (!context) return originalRequestAnimationFrame(callback);

        let id = 0;
        const measured = wrapMeasured(context.pluginName, "animation frame", callback);
        const wrapped = (timestamp: DOMHighResTimeStamp) => {
            forgetResource(frameOwners, id, "animationFrames");
            return measured(timestamp);
        };

        rememberSourceSnippet(context.pluginName, "animation frame", "requestAnimationFrame callback", callback);
        id = originalRequestAnimationFrame(wrapped);
        rememberResource(frameOwners, id, context.pluginName, "animationFrames");
        return id;
    };

    window.cancelAnimationFrame = id => {
        forgetResource(frameOwners, id, "animationFrames");
        return originalCancelAnimationFrame(id);
    };

    EventTarget.prototype.addEventListener = function (type, listener, options) {
        const context = currentContext();
        const optionObject = typeof options === "object" ? options : undefined;

        if (context && listener && !probeListeners.signal.aborted && !optionObject?.signal?.aborted) {
            if (optionObject?.once) {
                rememberSourceSnippet(context.pluginName, `event listener ${type}`, `event listener ${type}`, getListenerSource(listener));
            } else {
                const owner = rememberListener(this, type, listener, context.pluginName, options);
                if (owner && optionObject?.signal) {
                    const target = this;
                    const signal = AbortSignal.any([optionObject.signal, probeListeners.signal]);
                    const handleAbort = () => {
                        if (context.session === profilingSession) forgetListener(target, type, listener, options);
                    };
                    owner.cleanup = () => originalRemoveEventListener.call(signal, "abort", handleAbort);
                    originalAddEventListener.call(signal, "abort", handleAbort, { once: true });
                }
            }
        }
        return originalAddEventListener.call(this, type, listener, options);
    };

    EventTarget.prototype.removeEventListener = function (type, listener, options) {
        if (listener) forgetListener(this, type, listener, options);
        return originalRemoveEventListener.call(this, type, listener, options);
    };

    restoreGlobalProbes = () => {
        window.setTimeout = originalSetTimeout;
        window.clearTimeout = originalClearTimeout;
        window.setInterval = originalSetInterval;
        window.clearInterval = originalClearInterval;
        window.requestAnimationFrame = originalRequestAnimationFrame;
        window.cancelAnimationFrame = originalCancelAnimationFrame;
        EventTarget.prototype.addEventListener = originalAddEventListener;
        EventTarget.prototype.removeEventListener = originalRemoveEventListener;
        probeListeners.abort();
    };
}

function rebuildResourceCounters() {
    for (const stat of stats.values()) {
        stat.intervals = 0;
        stat.pendingTimeouts = 0;
        stat.animationFrames = 0;
        stat.listeners = 0;
    }

    for (const pluginName of intervalOwners.values()) changeResource(pluginName, "intervals", 1);
    for (const pluginName of timeoutOwners.values()) changeResource(pluginName, "pendingTimeouts", 1);
    for (const pluginName of frameOwners.values()) changeResource(pluginName, "animationFrames", 1);
    for (const [pluginName, count] of listenerCountByPlugin) {
        getPluginStats(pluginName).listeners = count;
    }
}

function resetStats() {
    resetHealth();
    stats.clear();
    lagNotificationTimes.clear();
    startedAt = Date.now();
    rebuildResourceCounters();
}

function getHotSurface(stat: PluginStats) {
    let hottest = "No samples";
    let max = -1;
    for (const surface in stat.surfaces) {
        const { totalMs } = stat.surfaces[surface];
        if (totalMs <= max) continue;
        hottest = surface;
        max = totalMs;
    }
    return hottest;
}

function getHeapGrowth(stat: PluginStats) {
    return Math.max(0, stat.heapIncrease - stat.heapDecrease);
}

function hasMeasurements(stat: PluginStats) {
    return stat.calls > 0 || stat.asyncCalls > 0 || stat.intervals > 0 || stat.pendingTimeouts > 0 || stat.animationFrames > 0 || stat.listeners > 0;
}

function perMinuteFactor() {
    return 60_000 / Math.max(LAG_NOTIFICATION_MIN_COLLECTION_MS, Date.now() - startedAt);
}

function formatRate(value: number) {
    return value < 10 ? value.toFixed(1) : formatNumber(Math.round(value));
}

function getImpact(row: PluginStats, rate: number, slowCallThresholdMs: number) {
    const resources = row.intervals + row.pendingTimeouts + row.animationFrames + row.listeners;

    return row.totalMs * rate +
        row.maxMs * 2 +
        row.slowCalls * rate * slowCallThresholdMs +
        getHeapGrowth(row) * rate / 65536 +
        row.errors * rate * 100 +
        row.intervals * 120 +
        row.pendingTimeouts * 2 +
        row.animationFrames * 4 +
        row.listeners * 5 +
        resources;
}

function buildRows(showDisabled: boolean, showApiPlugins: boolean, sortBy: SortBy, includeIdle = true) {
    const rows = new Map<string, DiagnosticsRow>();
    const rate = perMinuteFactor();
    const { slowCallThresholdMs } = settings.store;

    for (const [name, stat] of stats) {
        const api = name.endsWith("API");
        if (!showApiPlugins && api) continue;
        const enabled = plugins[name] ? isPluginEnabled(name) : false;
        if (!showDisabled && !enabled) continue;

        rows.set(name, {
            ...stat,
            enabled,
            api,
            impact: getImpact(stat, rate, slowCallThresholdMs),
            hotSurface: getHotSurface(stat),
            resources: stat.intervals + stat.pendingTimeouts + stat.animationFrames + stat.listeners
        });
    }

    for (const plugin of includeIdle ? Object.values(plugins) : []) {
        if (rows.has(plugin.name)) continue;
        const api = plugin.name.endsWith("API");
        if (!showApiPlugins && api) continue;
        const enabled = isPluginEnabled(plugin.name);
        if (!showDisabled && !enabled) continue;

        const stat = createPluginStats(plugin.name);
        rows.set(plugin.name, {
            ...stat,
            enabled,
            api,
            impact: 0,
            hotSurface: "No samples",
            resources: 0
        });
    }

    const sorted = Array.from(rows.values());

    sorted.sort((a, b) => {
        switch (sortBy) {
            case "cpu":
                return b.totalMs - a.totalMs;
            case "memory":
                return getHeapGrowth(b) - getHeapGrowth(a);
            case "calls":
                return b.calls - a.calls;
            case "resources":
                return b.resources - a.resources;
            default:
                return b.impact - a.impact;
        }
    });

    return sorted;
}

export function getMemoryRecommendations(limit: number) {
    if (!profilingSession) return [];

    return buildRows(false, false, "memory", false)
        .filter(row => row.name !== PLUGIN_NAME && getHeapGrowth(row) > 0)
        .slice(0, limit)
        .map(row => ({
            name: row.name,
            heapGrowthBytes: getHeapGrowth(row)
        }));
}

function getMemory() {
    return (performance as PerformanceWithMemory).memory;
}

function formatMs(value: number) {
    if (value >= 1000) return `${(value / 1000).toFixed(2)}s`;
    return `${value.toFixed(value >= 10 ? 0 : 1)}ms`;
}

function formatBytes(value?: number) {
    if (value === undefined) return "Unavailable";

    const sign = value < 0 ? "-" : "";
    const absValue = Math.abs(value);

    if (absValue >= 1024 * 1024 * 1024) return `${sign}${(absValue / 1024 / 1024 / 1024).toFixed(2)} GB`;
    if (absValue >= 1024 * 1024) return `${sign}${(absValue / 1024 / 1024).toFixed(1)} MB`;
    if (absValue >= 1024) return `${sign}${(absValue / 1024).toFixed(1)} KB`;
    return `${sign}${absValue} B`;
}

function formatNumber(value: number) {
    return value.toLocaleString();
}

function getPercent(part: number, total: number) {
    if (part === 0) return 0;
    return total > 0 ? part / total * 100 : undefined;
}

function formatPercent(value?: number) {
    if (value === undefined || !Number.isFinite(value)) return "Unavailable";
    if (value <= 0) return "0%";
    if (value < 0.1) return "<0.1%";
    if (value >= 100) return `${value.toFixed(0)}%`;
    return `${value.toFixed(value >= 10 ? 1 : 2)}%`;
}

function normalizeSearch(value: string) {
    return value.trim().toLowerCase();
}

function matchesPluginSearch(pluginName: string, query: string) {
    if (!query) return true;

    const normalizedName = normalizeSearch(pluginName);
    return query.split(/\s+/).every(part => normalizedName.includes(part));
}

function getPluginSearchRank(pluginName: string, query: string) {
    if (!query) return 0;

    const normalizedName = normalizeSearch(pluginName);
    if (normalizedName === query) return 0;
    if (normalizedName.startsWith(query)) return 1;
    if (normalizedName.split(/\s+/).some(part => part.startsWith(query))) return 2;
    return 3;
}

function getImpactClass(impact: number) {
    if (impact >= 2000) return "high";
    if (impact >= 500) return "medium";
    if (impact > 0) return "low";
    return "idle";
}

function getImpactReasons(row: DiagnosticsRow, rate = perMinuteFactor(), slowCallThresholdMs = settings.store.slowCallThresholdMs): ImpactReason[] {
    const reasons: ImpactReason[] = [];
    const heapGrowth = getHeapGrowth(row);
    const cpuPerMinute = row.totalMs * rate;
    const errorsPerMinute = row.errors * rate;
    const heapGrowthPerMinute = heapGrowth * rate;
    const slowCallsPerMinute = row.slowCalls * rate;

    if (cpuPerMinute >= 1000) {
        reasons.push({
            label: "High CPU",
            value: `${formatMs(cpuPerMinute)}/min`,
            description: "Measured callbacks consistently spend a lot of time on the JavaScript thread.",
            level: "high"
        });
    } else if (cpuPerMinute >= 200) {
        reasons.push({
            label: "Noticeable CPU",
            value: `${formatMs(cpuPerMinute)}/min`,
            description: "This plugin's callback rate is high enough to be worth checking.",
            level: "medium"
        });
    }

    if (row.maxMs >= 50) {
        reasons.push({
            label: "Slow spike",
            value: formatMs(row.maxMs),
            description: "A single call was long enough to cause a visible stutter.",
            level: "high"
        });
    } else if (row.maxMs >= slowCallThresholdMs) {
        reasons.push({
            label: "Spike over threshold",
            value: formatMs(row.maxMs),
            description: "At least one call exceeded the configured slow call threshold.",
            level: "medium"
        });
    }

    if (slowCallsPerMinute >= 10) {
        reasons.push({
            label: "Many slow calls",
            value: `${formatRate(slowCallsPerMinute)}/min`,
            description: "The issue appears repeatedly, so it can matter during normal use.",
            level: "high"
        });
    } else if (slowCallsPerMinute >= 1) {
        reasons.push({
            label: "Slow calls",
            value: `${formatRate(slowCallsPerMinute)}/min`,
            description: "Some calls were slower than the configured threshold.",
            level: "medium"
        });
    }

    if (errorsPerMinute >= 5) {
        reasons.push({
            label: "Repeated errors",
            value: `${formatRate(errorsPerMinute)}/min`,
            description: "Measured callbacks or promises failed repeatedly.",
            level: "high"
        });
    } else if (errorsPerMinute >= 0.5) {
        reasons.push({
            label: "Callback errors",
            value: `${formatRate(errorsPerMinute)}/min`,
            description: "At least one measured callback or promise failed.",
            level: "medium"
        });
    }

    if (heapGrowthPerMinute >= 50 * 1024 * 1024) {
        reasons.push({
            label: "Net heap growth",
            value: `${formatBytes(heapGrowthPerMinute)}/min`,
            description: "Observed JavaScript heap increases substantially exceeded decreases.",
            level: "high"
        });
    } else if (heapGrowthPerMinute >= 10 * 1024 * 1024) {
        reasons.push({
            label: "Noticeable memory",
            value: `${formatBytes(heapGrowthPerMinute)}/min`,
            description: "Observed net heap growth is large enough to deserve attention.",
            level: "medium"
        });
    }

    if (row.intervals > 0) {
        reasons.push({
            label: "Active intervals",
            value: formatNumber(row.intervals),
            description: "Intervals keep running code while the plugin remains active.",
            level: row.intervals >= 3 ? "high" : "medium"
        });
    }

    if (row.listeners >= 20) {
        reasons.push({
            label: "Many listeners",
            value: formatNumber(row.listeners),
            description: "Many listeners can increase work on frequent events.",
            level: "high"
        });
    } else if (row.listeners > 0) {
        reasons.push({
            label: "Active listeners",
            value: formatNumber(row.listeners),
            description: "This plugin still has runtime listeners registered.",
            level: "low"
        });
    }

    if (row.animationFrames > 0) {
        reasons.push({
            label: "Frame callbacks",
            value: formatNumber(row.animationFrames),
            description: "Frame-bound callbacks can directly affect client smoothness.",
            level: "medium"
        });
    }

    if (row.pendingTimeouts >= 10) {
        reasons.push({
            label: "Pending timeouts",
            value: formatNumber(row.pendingTimeouts),
            description: "Many scheduled timeouts can create bursts of work later.",
            level: "medium"
        });
    }

    if (reasons.length === 0 && row.impact > 0) {
        reasons.push({
            label: "Low impact",
            value: row.impact.toFixed(0),
            description: "This plugin has measured samples, but no single signal is very high.",
            level: "low"
        });
    }

    return reasons;
}

function getRecommendation(row: DiagnosticsRow, reasons: ImpactReason[]) {
    const highReasons = reasons.filter(reason => reason.level === "high").length;

    if (row.impact >= 2000 || highReasons >= 2) {
        return {
            shouldDisable: true,
            text: "Temporarily disabling this plugin is recommended so you can compare client smoothness."
        };
    }

    if (row.impact >= 500 || highReasons === 1) {
        return {
            shouldDisable: false,
            text: "Worth watching. Disable it only if you notice lag during related actions."
        };
    }

    return {
        shouldDisable: false,
        text: "Disabling it does not seem necessary right now."
    };
}

function getRelevantSnippets(row: DiagnosticsRow) {
    const plugin = plugins[row.name];
    const snippets = [...(sourceSnippets.get(row.name) ?? []), ...(plugin ? getPatchSnippets(plugin) : [])]
        .sort((a, b) => {
            if (a.surface === b.surface) return 0;
            if (a.surface === row.hotSurface) return -1;
            if (b.surface === row.hotSurface) return 1;
            if (a.surface === "patch") return -1;
            if (b.surface === "patch") return 1;
            return a.surface.localeCompare(b.surface);
        });
    const relevant: SourceSnippet[] = [];
    for (const snippet of snippets) {
        const { code } = snippet;
        if (!code || code.includes("[native code]") || relevant.some(other => other.surface === snippet.surface && other.code === code)) continue;
        relevant.push(snippet);
        if (relevant.length === 6) break;
    }
    return relevant;
}

function buildImpactAnalysis() {
    const rate = perMinuteFactor();
    const { slowCallThresholdMs } = settings.store;
    const rows = buildRows(false, false, "impact", false);
    return rows
        .filter(row => row.impact > 0)
        .map(row => {
            const reasons = getImpactReasons(row, rate, slowCallThresholdMs);
            const recommendation = getRecommendation(row, reasons);
            const strongestReason = reasons[0]?.description ?? "Runtime samples have been collected for this plugin.";

            return {
                row,
                reasons,
                recommendation: recommendation.text,
                shouldDisable: recommendation.shouldDisable,
                summary: strongestReason
            };
        });
}

function openClientDiagnosticsSettings() {
    SettingsRouter.openUserSettings(`${ENTRY_KEY}_panel`);
}

function getLagNotificationCandidates() {
    return buildImpactAnalysis()
        .filter(item => item.shouldDisable);
}

function maybeSendLagNotification() {
    if (!settings.store.lagNotifications || lagNotificationPending) return;
    if (isGhostClientActive()) return;
    const now = Date.now();
    if (now - startedAt < LAG_NOTIFICATION_MIN_COLLECTION_MS) return;
    const candidate = getLagNotificationCandidates()
        .find(item => now - (lagNotificationTimes.get(item.row.name) ?? 0) >= LAG_NOTIFICATION_COOLDOWN_MS);

    if (!candidate) return;

    const signal = candidate.reasons.find(reason => reason.level === "high") ?? candidate.reasons[0];
    const signalText = signal ? `${signal.label}: ${signal.value}.` : `Impact: ${candidate.row.impact.toFixed(0)}.`;

    lagNotificationTimes.set(candidate.row.name, now);
    lagNotificationPending = true;
    void showNotification({
        title: "Client Diagnostics",
        body: `${candidate.row.name} may be making Discord lag. ${signalText} Open Client Diagnostics to review it.`,
        onClick: openClientDiagnosticsSettings,
        onClose: () => { lagNotificationPending = false; }
    }).catch(error => {
        lagNotificationPending = false;
        logger.error("Could not show the lag notification.", error);
    });
}

function startLagNotifications() {
    if (lagNotificationInterval !== undefined) return;

    lagNotificationInterval = window.setInterval(maybeSendLagNotification, LAG_NOTIFICATION_CHECK_MS);
}

function stopLagNotifications() {
    if (lagNotificationInterval === undefined) return;

    window.clearInterval(lagNotificationInterval);
    lagNotificationInterval = undefined;
    lagNotificationTimes.clear();
}

function syncLagNotifications() {
    if (profilingSession && settings.store.lagNotifications) startLagNotifications();
    else stopLagNotifications();
}

function syncResourceMonitor() {
    stopResourceMonitor();
    if (IS_WEB || !profilingSession || !settings.store.autoRestart) return;

    startResourceMonitor(() => settings.store, (timestamp: number) => {
        settings.store.lastResourceRestartAt = timestamp;
    });
}

function stopProfiling() {
    if (!profilingSession) return;

    profilingSession = undefined;
    stopLagNotifications();
    stopResourceMonitor();
    stopHealth();
    restoreGlobalProbes?.();
    restoreGlobalProbes = undefined;
    stats.clear();
    intervalOwners.clear();
    timeoutOwners.clear();
    frameOwners.clear();
    listenerOwners = new WeakMap();
    listenerCountByPlugin.clear();
    sourceSnippets.clear();
}

function syncProfiling() {
    window.clearTimeout(resumeTimer);
    resumeTimer = undefined;
    if (!pluginStarted) {
        stopProfiling();
        return;
    }

    const { profilingEnabled, pausedUntil = 0 } = settings.store;
    const remaining = pausedUntil - Date.now();
    if (profilingEnabled && remaining > 0) {
        stopProfiling();
        resumeTimer = window.setTimeout(syncProfiling, remaining);
        return;
    }

    if (pausedUntil) settings.store.pausedUntil = 0;
    if (!profilingEnabled) {
        stopProfiling();
    } else if (!profilingSession) {
        startedAt = Date.now();
        profilingSession = {};
        for (const plugin of Object.values(plugins)) instrumentPlugin(plugin);
        installGlobalProbes();
        startHealth();
        syncLagNotifications();
        syncResourceMonitor();
    }
}

function getReportRows() {
    return buildRows(false, false, "impact").slice(0, 25);
}

function copyReport() {
    const memory = getMemory();
    const lines = [
        "Client diagnostics",
        `Collected for ${formatMs(Date.now() - startedAt)}`,
        `Heap used: ${formatBytes(memory?.usedJSHeapSize)}`,
        `Memory sampling interval: ${settings.store.memorySamplingMs} ms per plugin`,
        "",
        "Plugin | Impact | CPU | Calls | Slow | Errors | Heap net | Heap samples | Resources | Hot surface",
        ...getReportRows().map(row => [
            row.name,
            row.impact.toFixed(0),
            formatMs(row.totalMs),
            formatNumber(row.calls),
            formatNumber(row.slowCalls),
            formatNumber(row.errors),
            formatBytes(getHeapGrowth(row)),
            formatNumber(row.memorySamples),
            formatNumber(row.resources),
            row.hotSurface
        ].join(" | "))
    ];

    copyWithToast(lines.join("\n"));
}

function copyImpactAnalysisReport() {
    const items = buildImpactAnalysis();
    const lines = [
        "Impact analysis",
        `Collected for ${formatMs(Date.now() - startedAt)}`,
        "",
        "Plugin | Impact | Recommendation | Signals | Hot surface",
        ...items.map(item => [
            item.row.name,
            item.row.impact.toFixed(0),
            item.recommendation,
            item.reasons.map(reason => `${reason.label}: ${reason.value}`).join(", ") || "No signals",
            item.row.hotSurface
        ].join(" | "))
    ];

    copyWithToast(lines.join("\n"));
}

function copyPluginMonitorReport(selectedRow: DiagnosticsRow, rows: DiagnosticsRow[]) {
    const memory = getMemory();
    const measuredRows = rows.filter(hasMeasurements);
    const totalCpu = measuredRows.reduce((sum, row) => sum + row.totalMs, 0);
    const totalHeapGrowth = measuredRows.reduce((sum, row) => sum + getHeapGrowth(row), 0);
    const elapsedMs = Math.max(1, Date.now() - startedAt);
    const reasons = getImpactReasons(selectedRow);
    const surfaces = Object.entries(selectedRow.surfaces)
        .sort(([, a], [, b]) => b.totalMs - a.totalMs)
        .slice(0, 6);
    const lines = [
        "Plugin monitor",
        `Collected for ${formatMs(Date.now() - startedAt)}`,
        `Plugin: ${selectedRow.name}`,
        `Status: ${selectedRow.enabled ? "Enabled" : "Disabled"}${selectedRow.api ? " API" : ""}`,
        "",
        "Metric | Value",
        `Impact | ${selectedRow.impact.toFixed(0)}`,
        `Extra CPU | ${formatPercent(getPercent(selectedRow.totalMs, elapsedMs))}`,
        `CPU share | ${formatPercent(getPercent(selectedRow.totalMs, totalCpu))}`,
        `Extra RAM | ${formatPercent(memory ? getPercent(getHeapGrowth(selectedRow), memory.usedJSHeapSize) : undefined)}`,
        `RAM share | ${formatPercent(getPercent(getHeapGrowth(selectedRow), totalHeapGrowth))}`,
        `Observed net heap | ${formatBytes(getHeapGrowth(selectedRow))}`,
        `Memory samples | ${formatNumber(selectedRow.memorySamples)}`,
        `Errors | ${formatNumber(selectedRow.errors)}`,
        `Max call | ${formatMs(selectedRow.maxMs)}`,
        `Slow calls | ${formatNumber(selectedRow.slowCalls)}`,
        `Resources | ${formatNumber(selectedRow.resources)}`,
        "",
        "Signals",
        ...(reasons.length > 0
            ? reasons.map(reason => `${reason.label}: ${reason.value}. ${reason.description}`)
            : ["No risk signal for this plugin yet."]),
        "",
        "Most expensive surfaces",
        ...(surfaces.length > 0
            ? surfaces.map(([surface, stat]) => `${surface} | ${formatMs(stat.totalMs)} | ${formatNumber(stat.calls)} calls | ${formatMs(stat.maxMs)} max`)
            : ["No measured surface yet."]),
        "",
        "Top measured plugins",
        "Plugin | Impact | CPU share",
        ...measuredRows
            .slice(0, 16)
            .map(row => `${row.name} | ${row.impact.toFixed(0)} | ${formatPercent(getPercent(row.totalMs, totalCpu))}`)
    ];

    copyWithToast(lines.join("\n"));
}

function Metric({ label, value, detail }: { label: string; value: string; detail?: string; }) {
    return (
        <div className={cl("metric")}>
            <BaseText size="xs" color="text-muted" weight="medium">{label}</BaseText>
            <BaseText size="lg" weight="semibold" tabularNumbers>{value}</BaseText>
            {detail && <BaseText size="xs" color="text-muted" lineClamp={1}>{detail}</BaseText>}
        </div>
    );
}

function SearchControls({ query, onChange, resultCount, totalCount }: { query: string; onChange(value: string): void; resultCount: number; totalCount: number; }) {
    const resultLabel = resultCount === 1 ? "plugin" : "plugins";

    return (
        <div className={cl("search-controls")}>
            <div className={cl("search-field")}>
                <MagnifyingGlassIcon className={cl("search-icon")} height={18} width={18} />
                <div className={cl("search-input")}>
                    <TextInput
                        aria-label="Search plugins"
                        placeholder="Type a plugin name..."
                        value={query}
                        onChange={onChange}
                    />
                </div>
                {query && (
                    <Button variant="secondary" size="small" onClick={() => onChange("")}>
                        Clear
                    </Button>
                )}
            </div>
            <BaseText className={cl("search-summary")} size="xs" color="text-muted">
                {resultCount === totalCount ? `${totalCount} ${resultLabel}` : `${resultCount} of ${totalCount} plugins`}
            </BaseText>
        </div>
    );
}

function PluginRow({ row }: { row: DiagnosticsRow; }) {
    const impactClass = getImpactClass(row.impact);
    const status = row.enabled ? hasMeasurements(row) ? "Measured" : "Idle" : "Disabled";
    const errorStatus = row.errors ? ` · ${formatNumber(row.errors)} errors` : "";

    return (
        <div className={cl("row", "body")}>
            <div className={cl("plugin-cell")}>
                <BaseText size="sm" weight="semibold" lineClamp={1}>{row.name}</BaseText>
                <BaseText size="xs" color="text-muted" lineClamp={1}>{status}{row.api ? " API" : ""}{errorStatus}</BaseText>
            </div>
            <BaseText className={cl("impact", impactClass)} size="sm" weight="semibold" tabularNumbers>{row.impact.toFixed(0)}</BaseText>
            <BaseText size="sm" tabularNumbers>{formatMs(row.totalMs)}</BaseText>
            <BaseText size="sm" tabularNumbers>{formatNumber(row.calls)}</BaseText>
            <BaseText size="sm" tabularNumbers>{formatNumber(row.slowCalls)}</BaseText>
            <BaseText size="sm" tabularNumbers>{formatBytes(getHeapGrowth(row))}</BaseText>
            <BaseText size="sm" tabularNumbers>{formatNumber(row.resources)}</BaseText>
            <BaseText size="sm" tabularNumbers>{formatNumber(row.listeners)}</BaseText>
            <BaseText size="sm" lineClamp={1}>{row.hotSurface}</BaseText>
            <BaseText size="sm" tabularNumbers>{formatMs(row.maxMs)}</BaseText>
        </div>
    );
}

function ReasonPill({ reason }: { reason: ImpactReason; }) {
    return (
        <div className={cl("reason", reason.level)}>
            <BaseText size="xs" weight="semibold">{reason.label}</BaseText>
            <BaseText size="xs" tabularNumbers>{reason.value}</BaseText>
        </div>
    );
}

function SurfaceBreakdown({ row }: { row: DiagnosticsRow; }) {
    const surfaces = Object.entries(row.surfaces)
        .sort(([, a], [, b]) => b.totalMs - a.totalMs)
        .slice(0, 6);

    if (surfaces.length === 0) {
        return <BaseText size="sm" color="text-muted">No measured surface yet.</BaseText>;
    }

    return (
        <div className={cl("surface-list")}>
            {surfaces.map(([surface, stat]) => (
                <div className={cl("surface-row")} key={surface}>
                    <BaseText size="sm" weight="medium" lineClamp={1}>{surface}</BaseText>
                    <BaseText size="sm" tabularNumbers>{formatMs(stat.totalMs)}</BaseText>
                    <BaseText size="sm" tabularNumbers>{formatNumber(stat.calls)} calls</BaseText>
                    <BaseText size="sm" tabularNumbers>{formatMs(stat.maxMs)} max</BaseText>
                </div>
            ))}
        </div>
    );
}

function SnippetList({ item }: { item: ImpactAnalysisItem; }) {
    const snippets = getRelevantSnippets(item.row);
    if (snippets.length === 0) {
        return (
            <BaseText size="sm" color="text-muted">
                No snippet is available. This happens when the cost comes from code already patched into Discord or from functions that cannot be inspected at runtime.
            </BaseText>
        );
    }

    return (
        <div className={cl("snippet-list")}>
            {snippets.map((snippet, index) => (
                <div className={cl("snippet")} key={`${snippet.surface}-${index}`}>
                    <div className={cl("snippet-title")}>
                        <BaseText size="sm" weight="semibold">{snippet.label}</BaseText>
                        <BaseText size="xs" color="text-muted">{snippet.surface}</BaseText>
                    </div>
                    <div className={cl("snippet-code")}>
                        <CodeBlock content={snippet.code} lang="tsx" />
                    </div>
                </div>
            ))}
        </div>
    );
}

function ImpactDetails({ item }: { item: ImpactAnalysisItem; }) {
    const { row } = item;

    return (
        <div className={cl("details")}>
            <div className={cl("detail-grid")}>
                <Metric label="Impact" value={row.impact.toFixed(0)} detail={getImpactClass(row.impact)} />
                <Metric label="Total CPU" value={formatMs(row.totalMs)} detail={`${formatNumber(row.calls)} calls, ${formatNumber(row.errors)} errors`} />
                <Metric label="Net heap" value={formatBytes(getHeapGrowth(row))} detail={`Last delta ${formatBytes(row.lastHeapDelta)}`} />
                <Metric label="Resources" value={formatNumber(row.resources)} detail={`${row.intervals} intervals, ${row.listeners} listeners`} />
            </div>

            <div className={cl("detail-section")}>
                <BaseText size="md" weight="semibold">Why it matters</BaseText>
                <div className={cl("reason-list")}>
                    {item.reasons.map(reason => (
                        <div className={cl("reason-line")} key={`${reason.label}-${reason.value}`}>
                            <ReasonPill reason={reason} />
                            <BaseText size="sm">{reason.description}</BaseText>
                        </div>
                    ))}
                </div>
            </div>

            <div className={cl("detail-section")}>
                <BaseText size="md" weight="semibold">Most expensive surfaces</BaseText>
                <SurfaceBreakdown row={row} />
            </div>

            <div className={cl("detail-section")}>
                <BaseText size="md" weight="semibold">Related code</BaseText>
                <SnippetList item={item} />
            </div>
        </div>
    );
}

function ImpactAnalysisCard({ item, selected, onSelect }: { item: ImpactAnalysisItem; selected: boolean; onSelect(): void; }) {
    const { row } = item;
    const impactClass = getImpactClass(row.impact);

    return (
        <div className={cl("analysis-card", selected && "selected")}>
            <div className={cl("analysis-card-head")}>
                <div className={cl("analysis-title")}>
                    <BaseText size="md" weight="semibold" lineClamp={1}>{row.name}</BaseText>
                    <BaseText size="sm" color="text-muted" lineClamp={2}>{item.summary}</BaseText>
                </div>
                <div className={cl("analysis-side")}>
                    <BaseText className={cl("impact", impactClass)} size="sm" weight="semibold" tabularNumbers>{row.impact.toFixed(0)}</BaseText>
                    <Button variant={selected ? "primary" : "secondary"} size="small" onClick={onSelect}>
                        {selected ? "Hide" : "Details"}
                    </Button>
                </div>
            </div>

            <div className={cl("analysis-meta")}>
                <BaseText size="sm" color={item.shouldDisable ? "text-feedback-warning" : "text-muted"}>
                    {item.recommendation}
                </BaseText>
                <div className={cl("reason-list", "compact")}>
                    {item.reasons.slice(0, 4).map(reason => <ReasonPill key={`${reason.label}-${reason.value}`} reason={reason} />)}
                </div>
            </div>

            {selected && <ImpactDetails item={item} />}
        </div>
    );
}

function ImpactAnalysisPage() {
    const { refreshMs } = settings.use(REFRESH_SETTING_KEYS);
    const [query, setQuery] = useState("");
    const [selectedPlugin, setSelectedPlugin] = useState<string | undefined>();
    const initialTime = React.useMemo(Date.now, [refreshMs]);
    const elapsed = useFixedTimer({ interval: refreshMs, initialTime });
    const items = React.useMemo(buildImpactAnalysis, [elapsed]);
    const normalizedQuery = normalizeSearch(query);
    const filteredItems = React.useMemo(
        () => !normalizedQuery ? items : items
            .filter(item => matchesPluginSearch(item.row.name, normalizedQuery))
            .sort((a, b) => getPluginSearchRank(a.row.name, normalizedQuery) - getPluginSearchRank(b.row.name, normalizedQuery)),
        [items, normalizedQuery]
    );
    const reviewCount = items.filter(item => item.shouldDisable).length;
    const highSignalCount = items.filter(item => item.reasons.some(reason => reason.level === "high")).length;

    return (
        <div className={cl("page")}>
            <div className={cl("toolbar")}>
                <div>
                    <BaseText tag="h2" size="xl" weight="semibold">Impact analysis</BaseText>
                    <BaseText size="sm" color="text-muted">
                        This page interprets the metrics and flags plugins that may make Illegalcord lag.
                    </BaseText>
                </div>
                <div className={cl("actions")}>
                    <Button variant="secondary" onClick={copyImpactAnalysisReport} disabled={items.length === 0}>
                        <CopyIcon height={16} width={16} />
                        Copy report
                    </Button>
                </div>
            </div>

            <div className={cl("metrics")}>
                <Metric label="Needs review" value={formatNumber(reviewCount)} detail="Strong disable recommendation" />
                <Metric label="High signals" value={formatNumber(highSignalCount)} detail="Plugins with a high-risk signal" />
                <Metric label="Measured candidates" value={formatNumber(items.length)} detail="Enabled plugins with samples" />
                <Metric label="Highest impact" value={items[0]?.row.impact.toFixed(0) ?? "0"} detail={items[0]?.row.name ?? "No samples yet"} />
            </div>

            <SearchControls
                query={query}
                onChange={setQuery}
                resultCount={filteredItems.length}
                totalCount={items.length}
            />

            {items.length === 0 ? (
                <div className={cl("empty")}>
                    <BaseText size="md" weight="semibold">No suspicious plugins yet.</BaseText>
                    <BaseText size="sm" color="text-muted">Use the client for a few minutes, then come back here to see collected samples.</BaseText>
                </div>
            ) : filteredItems.length === 0 ? (
                <div className={cl("empty")}>
                    <BaseText size="md" weight="semibold">No plugin matches that search.</BaseText>
                    <BaseText size="sm" color="text-muted">Try another plugin name or clear the search field.</BaseText>
                </div>
            ) : (
                <div className={cl("analysis-list")}>
                    {filteredItems.map(item => (
                        <ImpactAnalysisCard
                            key={item.row.name}
                            item={item}
                            selected={selectedPlugin === item.row.name}
                            onSelect={() => setSelectedPlugin(selectedPlugin === item.row.name ? undefined : item.row.name)}
                        />
                    ))}
                </div>
            )}
        </div>
    );
}

function PluginMonitorPage() {
    const { showDisabled, showApiPlugins, refreshMs } = settings.use(MONITOR_SETTING_KEYS);
    const [query, setQuery] = useState("");
    const [selectedPlugin, setSelectedPlugin] = useState<string | undefined>();
    const initialTime = React.useMemo(Date.now, [refreshMs]);
    const elapsed = useFixedTimer({ interval: refreshMs, initialTime });
    const memory = getMemory();
    const rows = React.useMemo(
        () => buildRows(showDisabled, showApiPlugins, "impact"),
        [elapsed, showDisabled, showApiPlugins]
    );
    const normalizedQuery = normalizeSearch(query);
    const matchingRows = React.useMemo(
        () => !normalizedQuery ? rows : rows
            .filter(row => matchesPluginSearch(row.name, normalizedQuery))
            .sort((a, b) => getPluginSearchRank(a.name, normalizedQuery) - getPluginSearchRank(b.name, normalizedQuery)),
        [normalizedQuery, rows]
    );
    const filteredRows = matchingRows.slice(0, 16);
    const measuredRows = rows.filter(hasMeasurements);
    const selectedRow = filteredRows.find(row => row.name === selectedPlugin) ?? filteredRows[0];
    const totalCpu = measuredRows.reduce((sum, row) => sum + row.totalMs, 0);
    const totalHeapGrowth = measuredRows.reduce((sum, row) => sum + getHeapGrowth(row), 0);
    const elapsedMs = Math.max(1, Date.now() - startedAt);
    const reasons = selectedRow ? getImpactReasons(selectedRow) : [];

    return (
        <div className={cl("page")}>
            <div className={cl("toolbar")}>
                <div>
                    <BaseText tag="h2" size="xl" weight="semibold">Plugin monitor</BaseText>
                    <BaseText size="sm" color="text-muted">
                        Search a plugin and compare its measured CPU and RAM contribution.
                    </BaseText>
                </div>
                <div className={cl("actions")}>
                    <Button variant="secondary" onClick={() => selectedRow && copyPluginMonitorReport(selectedRow, rows)} disabled={!selectedRow}>
                        <CopyIcon height={16} width={16} />
                        Copy report
                    </Button>
                </div>
            </div>

            <SearchControls
                query={query}
                onChange={setQuery}
                resultCount={matchingRows.length}
                totalCount={rows.length}
            />

            <div className={cl("monitor-layout")}>
                <div className={cl("monitor-results")}>
                    {filteredRows.length === 0 ? (
                        <BaseText size="sm" color="text-muted">No plugin matches that search.</BaseText>
                    ) : filteredRows.map(row => (
                        <div className={cl("monitor-result", selectedRow?.name === row.name && "selected")} key={row.name}>
                            <div className={cl("plugin-cell")}>
                                <BaseText size="sm" weight="semibold" lineClamp={1}>{row.name}</BaseText>
                                <BaseText size="xs" color="text-muted" lineClamp={1}>{row.enabled ? "Enabled" : "Disabled"}{row.api ? " API" : ""}</BaseText>
                            </div>
                            <BaseText size="sm" tabularNumbers>{formatPercent(getPercent(row.totalMs, totalCpu))}</BaseText>
                            <Button variant={selectedRow?.name === row.name ? "primary" : "secondary"} size="small" onClick={() => setSelectedPlugin(row.name)}>
                                View
                            </Button>
                        </div>
                    ))}
                </div>

                {selectedRow ? (
                    <div className={cl("monitor-panel")}>
                        <div className={cl("monitor-panel-head")}>
                            <div className={cl("analysis-title")}>
                                <BaseText size="lg" weight="semibold" lineClamp={1}>{selectedRow.name}</BaseText>
                                <BaseText size="sm" color="text-muted" lineClamp={2}>
                                    {selectedRow.calls > 0
                                        ? `Measured through ${formatNumber(selectedRow.calls)} callbacks.`
                                        : selectedRow.resources > 0
                                            ? `${formatNumber(selectedRow.resources)} active resources remain after reset.`
                                            : "No measured callbacks yet."}
                                </BaseText>
                            </div>
                            <BaseText className={cl("impact", getImpactClass(selectedRow.impact))} size="sm" weight="semibold" tabularNumbers>{selectedRow.impact.toFixed(0)}</BaseText>
                        </div>

                        <div className={cl("metrics")}>
                            <Metric label="Extra CPU" value={formatPercent(getPercent(selectedRow.totalMs, elapsedMs))} detail={`${formatMs(selectedRow.totalMs)} since reset`} />
                            <Metric label="CPU share" value={formatPercent(getPercent(selectedRow.totalMs, totalCpu))} detail="Of measured plugin CPU" />
                            <Metric label="Extra RAM" value={formatPercent(memory ? getPercent(getHeapGrowth(selectedRow), memory.usedJSHeapSize) : undefined)} detail={`${formatBytes(getHeapGrowth(selectedRow))} observed net heap`} />
                            <Metric label="RAM share" value={formatPercent(getPercent(getHeapGrowth(selectedRow), totalHeapGrowth))} detail="Of measured net heap growth" />
                        </div>

                        <div className={cl("detail-grid")}>
                            <Metric label="Max call" value={formatMs(selectedRow.maxMs)} detail={`${formatNumber(selectedRow.slowCalls)} slow calls`} />
                            <Metric label="Resources" value={formatNumber(selectedRow.resources)} detail={`${selectedRow.intervals} intervals, ${selectedRow.listeners} listeners`} />
                            <Metric label="Async wait" value={formatMs(selectedRow.asyncMs)} detail={`${formatNumber(selectedRow.asyncCalls)} promises observed`} />
                            <Metric label="Last heap delta" value={formatBytes(selectedRow.lastHeapDelta)} detail={memory ? "Chromium heap sample" : "Chromium heap unavailable"} />
                        </div>

                        <div className={cl("detail-section")}>
                            <BaseText size="md" weight="semibold">Signals</BaseText>
                            {reasons.length === 0 ? (
                                <BaseText size="sm" color="text-muted">No risk signal for this plugin yet.</BaseText>
                            ) : (
                                <div className={cl("reason-list")}>
                                    {reasons.map(reason => (
                                        <div className={cl("reason-line")} key={`${reason.label}-${reason.value}`}>
                                            <ReasonPill reason={reason} />
                                            <BaseText size="sm">{reason.description}</BaseText>
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>

                        <div className={cl("detail-section")}>
                            <BaseText size="md" weight="semibold">Most expensive surfaces</BaseText>
                            <SurfaceBreakdown row={selectedRow} />
                        </div>
                    </div>
                ) : (
                    <div className={cl("empty")}>
                        <BaseText size="md" weight="semibold">No plugin selected.</BaseText>
                        <BaseText size="sm" color="text-muted">Search for a plugin name, then pick one from the results.</BaseText>
                    </div>
                )}
            </div>
        </div>
    );
}

function DiagnosticsPage() {
    const { sortBy, showDisabled, showApiPlugins, refreshMs } = settings.use(SETTINGS_KEYS);
    const [query, setQuery] = useState("");
    const initialTime = React.useMemo(Date.now, [refreshMs]);
    const elapsed = useFixedTimer({ interval: refreshMs, initialTime });
    const memory = getMemory();
    const rows = React.useMemo(
        () => buildRows(showDisabled, showApiPlugins, sortBy as SortBy),
        [elapsed, showDisabled, showApiPlugins, sortBy]
    );
    const normalizedQuery = normalizeSearch(query);
    const filteredRows = React.useMemo(
        () => !normalizedQuery ? rows : rows
            .filter(row => matchesPluginSearch(row.name, normalizedQuery))
            .sort((a, b) => getPluginSearchRank(a.name, normalizedQuery) - getPluginSearchRank(b.name, normalizedQuery)),
        [rows, normalizedQuery]
    );
    const measuredRows = rows.filter(hasMeasurements);
    const totalCpu = measuredRows.reduce((sum, row) => sum + row.totalMs, 0);
    const activeResources = measuredRows.reduce((sum, row) => sum + row.resources, 0);

    return (
        <div className={cl("page")}>
            <div className={cl("toolbar")}>
                <div>
                    <BaseText tag="h2" size="xl" weight="semibold">Client diagnostics</BaseText>
                    <BaseText size="sm" color="text-muted">
                        CPU is measured as JavaScript callback time. Memory uses Chromium heap deltas when available.
                    </BaseText>
                </div>
                <div className={cl("actions")}>
                    <Button variant="secondary" onClick={copyReport}>
                        <CopyIcon height={16} width={16} />
                        Copy report
                    </Button>
                    <Button variant="secondary" onClick={resetStats}>
                        <ResetIcon height={16} width={16} />
                        Reset
                    </Button>
                </div>
            </div>

            <div className={cl("metrics")}>
                <Metric label="Heap used" value={formatBytes(memory?.usedJSHeapSize)} detail={memory ? `${formatBytes(memory.totalJSHeapSize)} allocated` : "Chromium did not expose heap data"} />
                <Metric label="Measured plugins" value={formatNumber(measuredRows.length)} detail={`${formatNumber(filteredRows.length)} of ${formatNumber(rows.length)} shown`} />
                <Metric label="Callback time" value={formatMs(totalCpu)} detail={`Collected for ${formatMs(Date.now() - startedAt)}`} />
                <Metric label="Active resources" value={formatNumber(activeResources)} detail="Timers, frames, and listeners" />
            </div>

            <SearchControls
                query={query}
                onChange={setQuery}
                resultCount={filteredRows.length}
                totalCount={rows.length}
            />

            <div className={cl("table")}>
                <div className={cl("row", "head")}>
                    <BaseText size="xs" weight="semibold">Plugin</BaseText>
                    <BaseText size="xs" weight="semibold">Impact</BaseText>
                    <BaseText size="xs" weight="semibold">CPU</BaseText>
                    <BaseText size="xs" weight="semibold">Calls</BaseText>
                    <BaseText size="xs" weight="semibold">Slow</BaseText>
                    <BaseText size="xs" weight="semibold">Heap net</BaseText>
                    <BaseText size="xs" weight="semibold">Resources</BaseText>
                    <BaseText size="xs" weight="semibold">Listeners</BaseText>
                    <BaseText size="xs" weight="semibold">Hot surface</BaseText>
                    <BaseText size="xs" weight="semibold">Max</BaseText>
                </div>
                {filteredRows.map(row => <PluginRow key={row.name} row={row} />)}
            </div>
            {filteredRows.length === 0 && (
                <div className={cl("empty")}>
                    <BaseText size="md" weight="semibold">No plugin matches that search.</BaseText>
                    <BaseText size="sm" color="text-muted">Try another plugin name or clear the search field.</BaseText>
                </div>
            )}
        </div>
    );
}

function GuidePage() {
    return (
        <div className={cl("page")}>
            <div className={cl("toolbar")}>
                <div>
                    <BaseText tag="h2" size="xl" weight="semibold">Guide</BaseText>
                    <BaseText size="sm" color="text-muted">
                        This page explains what Client Diagnostics measures and how to read the numbers without knowing the code.
                    </BaseText>
                </div>
            </div>

            <div className={cl("guide-section")}>
                <BaseText size="md" weight="semibold">What it is for</BaseText>
                <BaseText size="sm" color="text-muted">
                    Client Diagnostics helps find plugins that may cause lag, freezes, or extra memory usage. It measures time spent inside plugin functions, JavaScript memory growth, and resources that remain active.
                </BaseText>
                <BaseText size="sm" color="text-muted">
                    The numbers are samples collected while you use Illegalcord. If a plugin is not used during collection, it may look light even if it does more work in other situations.
                </BaseText>
            </div>

            <div className={cl("guide-section")}>
                <BaseText size="md" weight="semibold">What the columns mean</BaseText>
                <div className={cl("guide-grid")}>
                    {GUIDE_ITEMS.map(item => (
                        <div className={cl("guide-item")} key={item.label}>
                            <BaseText size="sm" weight="semibold">{item.label}</BaseText>
                            <BaseText size="sm" color="text-muted">{item.description}</BaseText>
                        </div>
                    ))}
                </div>
            </div>

            <div className={cl("guide-section")}>
                <BaseText size="md" weight="semibold">Monitor percentages</BaseText>
                <div className={cl("guide-grid")}>
                    {MONITOR_GUIDE_ITEMS.map(item => (
                        <div className={cl("guide-item")} key={item.label}>
                            <BaseText size="sm" weight="semibold">{item.label}</BaseText>
                            <BaseText size="sm" color="text-muted">{item.description}</BaseText>
                        </div>
                    ))}
                </div>
            </div>

            <div className={cl("guide-section")}>
                <BaseText size="md" weight="semibold">Measurement limits</BaseText>
                <BaseText size="sm" color="text-muted">
                    CPU and RAM are not per-plugin values read directly from the operating system. The plugin estimates cost by observing JavaScript work, Chromium heap data, and resources created during plugin callbacks.
                </BaseText>
                <BaseText size="sm" color="text-muted">
                    Impact uses per-minute rates so a lightweight plugin does not become suspicious only because Discord stayed open for a long time. Async wait time is reported separately and does not count as CPU.
                </BaseText>
            </div>
        </div>
    );
}

function setProfilingPause(minutes: number) {
    settings.store.pausedUntil = minutes > 0 ? Date.now() + minutes * 60_000 : 0;
    syncProfiling();
}

function ProfilingPauseControls() {
    const { profilingEnabled, pausedUntil } = settings.use(PROFILING_KEYS);
    if (!profilingEnabled) return null;

    return (
        <Flex gap="8px" flexWrap="wrap" alignItems="center">
            {pausedUntil ? (
                <>
                    <BaseText size="sm" color="text-muted">Paused until {new Date(pausedUntil).toLocaleString()}.</BaseText>
                    <Button variant="secondary" onClick={() => setProfilingPause(0)}>Resume now</Button>
                </>
            ) : (
                <>
                    <BaseText size="sm" color="text-muted">Pausing ends the current profiling session.</BaseText>
                    {[15, 30, 60].map(minutes => (
                        <Button key={minutes} variant="secondary" onClick={() => setProfilingPause(minutes)}>
                            Pause for {minutes} min
                        </Button>
                    ))}
                </>
            )}
        </Flex>
    );
}

function ClientDiagnosticsPage() {
    const [tab, setTab] = useState<ClientDiagnosticsTab>("diagnostics");
    const { profilingEnabled, pausedUntil } = settings.use(PROFILING_KEYS);
    const collecting = profilingEnabled && !pausedUntil;

    return (
        <div className={cl("root")}>
            <TabBar
                type="top"
                look="brand"
                selectedItem={tab}
                onItemSelect={setTab}
                className={cl("tabs")}
            >
                <TabBar.Item id="diagnostics">Client Diagnostics</TabBar.Item>
                <TabBar.Item id="analysis">Impact analysis</TabBar.Item>
                <TabBar.Item id="monitor">Plugin monitor</TabBar.Item>
                <TabBar.Item id="health">Client health</TabBar.Item>
                <TabBar.Item id="guide">Guide</TabBar.Item>
                <TabBar.Item id="settings">Settings</TabBar.Item>
            </TabBar>

            {collecting && tab === "diagnostics" && <DiagnosticsPage />}
            {collecting && tab === "analysis" && <ImpactAnalysisPage />}
            {collecting && tab === "monitor" && <PluginMonitorPage />}
            {collecting && tab === "health" && <ClientHealthPage />}
            {tab === "guide" && <GuidePage />}
            {tab === "settings" && (
                <div className={cl("page")}>
                    <FormSwitch
                        title={settings.def.profilingEnabled.displayName}
                        description={settings.def.profilingEnabled.description}
                        value={profilingEnabled}
                        onChange={value => settings.store.profilingEnabled = value}
                    />
                    <ProfilingPauseControls />
                </div>
            )}
            {!collecting && tab !== "guide" && tab !== "settings" && (
                <div className={cl("empty")}>
                    <BaseText size="md" weight="semibold">{pausedUntil ? "Diagnostic collection is paused." : "Diagnostic collection is off."}</BaseText>
                    <Button variant="secondary" onClick={() => setTab("settings")}>Collection settings</Button>
                </div>
            )}
        </div>
    );
}

const DiagnosticsPageWrapped = ErrorBoundary.wrap(ClientDiagnosticsPage, { noop: true });

export default definePlugin({
    name: "ClientDiagnostics",
    description: "Profiles plugins and monitors client memory growth, possible leaks, and responsiveness.",
    authors: [EquicordDevs.irritably],
    tags: ["Developers", "Utility"],
    searchTerms: ["lag", "cpu", "ram", "memory", "performance", "profiler"],
    enabledByDefault: true,
    startAt: StartAt.Init,
    requiresRestart: true,
    settings,

    start() {
        try {
            pluginStarted = true;
            syncProfiling();
            if (!SettingsPlugin.customEntries.some(entry => entry.key === ENTRY_KEY)) {
                SettingsPlugin.customEntries.push({
                    key: ENTRY_KEY,
                    title: "Client diagnostics",
                    Component: DiagnosticsPageWrapped,
                    Icon: ClockIcon
                });
            }
        } catch (error) {
            logger.error("Failed to start client diagnostics.", error);
        }
    },

    stop() {
        try {
            pluginStarted = false;
            syncProfiling();
            removeFromArray(SettingsPlugin.customEntries, entry => entry.key === ENTRY_KEY);
        } catch (error) {
            logger.error("Failed to stop client diagnostics.", error);
        }
    }
});
