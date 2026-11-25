// Manages user-selected color scheme preference across chat and management pages.
import { useCallback, useEffect, useState } from "react";

export type ThemeMode = "system" | "light" | "dark";

const storageKey = "assistant-theme";
const order: readonly ThemeMode[] = ["system", "light", "dark"];

export const themeLabels: Record<ThemeMode, string> = {
	system: "跟随系统",
	light: "浅色",
	dark: "深色",
};

export function readTheme(): ThemeMode {
	try {
		const raw = localStorage.getItem(storageKey);
		if (raw === "light" || raw === "dark" || raw === "system") return raw;
	} catch {
		// Ignore unavailable storage.
	}
	return "system";
}

export function applyTheme(mode: ThemeMode): void {
	const root = document.documentElement;
	if (mode === "system") root.removeAttribute("data-theme");
	else root.setAttribute("data-theme", mode);
}

export function initTheme(): void {
	applyTheme(readTheme());
}

export function useTheme() {
	const [mode, setMode] = useState<ThemeMode>(readTheme);

	useEffect(() => {
		applyTheme(mode);
		const onStorage = (event: StorageEvent) => {
			if (event.key !== storageKey) return;
			const next = readTheme();
			setMode(next);
			applyTheme(next);
		};
		window.addEventListener("storage", onStorage);
		return () => window.removeEventListener("storage", onStorage);
	}, [mode]);

	const cycleTheme = useCallback(() => {
		setMode((prev) => {
			const next = order[(order.indexOf(prev) + 1) % order.length];
			try {
				if (next === "system") localStorage.removeItem(storageKey);
				else localStorage.setItem(storageKey, next);
			} catch {
				// Ignore unavailable storage.
			}
			applyTheme(next);
			return next;
		});
	}, []);

	return { mode, label: themeLabels[mode], cycleTheme };
}
